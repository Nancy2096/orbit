// Rango de fechas 2026-2030: vista previa, aplicación y reversión de scripts/record_date_range_guard.sql
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/record_date_range_guard_preview.mjs
//   Aplicar:   ... --apply
//   Revertir:  ... --revert
import fs from "node:fs"
import crypto from "node:crypto"
import pg from "pg"

const MODE = process.argv.includes("--apply") ? "apply" : process.argv.includes("--revert") ? "revert" : "preview"
const SQL = fs.readFileSync(new URL("./record_date_range_guard.sql", import.meta.url), "utf8")
const TABLES = [
  "payroll_periods",
  "payroll_staff_payments",
  "expenses",
  "payments",
  "invoices",
  "bank_movements",
  "bank_accounts",
  "equity_transactions",
]
const REVERT_SQL =
  TABLES.map((t) => `drop trigger if exists trg_00_date_range on public.${t};`).join("\n") +
  "\ndrop function if exists public.enforce_record_date_range();"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows

const fingerprint = async () => {
  const out = {}
  for (const t of TABLES) {
    const [r] = await q(`select count(*)::int n, coalesce(md5(string_agg(md5(x::text), '' order by x.id)), '') h from public.${t} x`)
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  return out
}

const results = []
const expect = async (label, shouldPass, sql, params = []) => {
  await q("savepoint t")
  try {
    await q(sql, params)
    results.push({ prueba: label, esperado: shouldPass ? "pasa" : "bloquea", resultado: "pasa", ok: shouldPass })
  } catch (error) {
    results.push({ prueba: label, esperado: shouldPass ? "pasa" : "bloquea", resultado: `bloquea: ${error.message.slice(0, 90)}`, ok: !shouldPass })
  }
  await q("rollback to savepoint t")
}

await client.connect()
try {
  if (MODE === "revert") {
    await client.query(REVERT_SQL)
    console.log("Revertido: triggers trg_00_date_range y función enforce_record_date_range eliminados.")
  } else {
    const before = await fingerprint()
    await q("begin")
    await client.query(SQL)
    const afterSql = await fingerprint()

    const unchanged = TABLES.every((t) => before[t] === afterSql[t])
    console.table(TABLES.map((t) => ({ tabla: t, antes: before[t], despues: afterSql[t], igual: before[t] === afterSql[t] })))
    if (!unchanged) throw new Error("El SQL cambió datos")

    const grants = await q(
      `select r.rolname, has_function_privilege(r.rolname, 'public.enforce_record_date_range()', 'execute') puede_ejecutar
         from pg_roles r where r.rolname in ('anon', 'authenticated')`,
    )
    console.table(grants)
    if (grants.some((g) => g.puede_ejecutar)) throw new Error("anon o authenticated pueden ejecutar la función")

    const triggers = await q(
      `select tgrelid::regclass::text tabla from pg_trigger where tgname = 'trg_00_date_range' order by 1`,
    )
    console.log("Triggers creados:", triggers.map((t) => t.tabla).join(", "))

    const [goodExpense] = await q(`select id from expenses where expense_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [badExpense] = await q(`select id from expenses where expense_number = 'GAS-2026-00195'`)
    const [period] = await q(`select id from payroll_periods where payment_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [invoice] = await q(`select id from invoices where issue_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [oldInvoice] = await q(`select id from invoices where issue_date < '2026-01-01' limit 1`)
    const [movement] = await q(`select id from bank_movements limit 1`)
    const [staffPay] = await q(`select id from payroll_staff_payments where actual_payment_date is not null limit 1`)

    await expect("Gasto: fecha 0002-11-05", false, `update expenses set expense_date = '0002-11-05' where id = $1`, [goodExpense.id])
    await expect("Gasto: fecha 20226-10-01", false, `update expenses set start_date = '20226-10-01' where id = $1`, [goodExpense.id])
    await expect("Gasto: fecha 15/05/2026", true, `update expenses set expense_date = '2026-05-15' where id = $1`, [goodExpense.id])
    await expect("Gasto: fecha 31/12/2030 (límite)", true, `update expenses set payment_date = '2030-12-31' where id = $1`, [goodExpense.id])
    await expect("Gasto GAS-2026-00195 (año 0026): editar descripción sin tocar fecha", true, `update expenses set description = description where id = $1`, [badExpense.id])
    await expect("Nómina: pago 0002-10-30", false, `update payroll_periods set payment_date = '0002-10-30' where id = $1`, [period.id])
    await expect("Nómina: pago 01/01/2026 (límite)", true, `update payroll_periods set payment_date = '2026-01-01' where id = $1`, [period.id])
    if (staffPay) await expect("Pago de nómina por persona: 2031-01-01", false, `update payroll_staff_payments set actual_payment_date = '2031-01-01' where id = $1`, [staffPay.id])
    await expect("Factura: vencimiento 2031-01-01", false, `update invoices set due_date = '2031-01-01' where id = $1`, [invoice.id])
    if (oldInvoice) await expect("Factura de 2025: editar notas sin tocar fechas", true, `update invoices set notes = notes where id = $1`, [oldInvoice.id])
    await expect("Banco: movimiento 2025-12-31", false, `update bank_movements set movement_date = '2025-12-31' where id = $1`, [movement.id])
    await expect("Banco: saldo inicial 0026-01-01", false, `update bank_accounts set initial_balance_date = '0026-01-01' where id = (select id from bank_accounts limit 1)`)

    console.table(results)
    if (results.some((r) => !r.ok)) throw new Error("Alguna prueba no salió como se esperaba")

    if (MODE === "preview") {
      await q("rollback")
      console.log("\nVista previa: todo se revirtió, no se guardó nada.")
    } else {
      await q("commit")
      console.log("\nAplicado.")
    }
  }
} catch (error) {
  await q("rollback").catch(() => {})
  console.error("Error:", error.message)
  process.exitCode = 1
} finally {
  await client.end()
}
