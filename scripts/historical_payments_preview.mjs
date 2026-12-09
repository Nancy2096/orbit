// Pagos previos a Orbit (scripts/historical_payments_setup.sql).
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/historical_payments_preview.mjs
//   Aplicar:   ... --apply
//   Revertir:  ... --revert   (usa scripts/historical_payments_revert.sql)
import fs from "node:fs"
import pg from "pg"

const MODE = process.argv.includes("--apply") ? "apply" : process.argv.includes("--revert") ? "revert" : "preview"
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8")
const SQL = read("./historical_payments_setup.sql")
const REVERT_SQL = read("./historical_payments_revert.sql")
const TABLES = ["invoices", "invoice_items", "payments", "commissions", "bank_movements", "bank_accounts", "finance_history", "invoice_folio_counters", "historical_folio_counters"]
const NEW_FUNCTIONS = [
  "public.enforce_payment_historical()",
  "public.payments_historical_delete_guard()",
  "public.commissions_block_historical_payment()",
  "public.trg_payment_commissions()",
  "public.log_finance_payment()",
]

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows
const one = async (sql, params = []) => (await q(sql, params))[0]

// La columna nueva payments.is_historical se excluye para comparar solo los datos existentes.
const fingerprint = async () => {
  const out = {}
  for (const t of TABLES) {
    const r = await one(
      `select count(*)::int n, coalesce(md5(string_agg(md5(j::text), '' order by j::text)), '') h
         from (select to_jsonb(x) - 'is_historical' j from public.${t} x) s`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  return out
}

const actAs = (userId) =>
  q(
    `select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.role', $2, true), set_config('request.jwt.claim.sub', $3, true)`,
    userId ? [JSON.stringify({ sub: userId, role: "authenticated" }), "authenticated", userId] : ["", "", ""],
  )

const results = []
const check = (label, ok, detail = "") => results.push({ prueba: label, ok, detalle: String(detail).slice(0, 110) })
const attempt = async (label, shouldPass, sql, params = []) => {
  await q("savepoint t")
  let row = null
  try {
    row = (await q(sql, params))[0] ?? null
    check(label, shouldPass, shouldPass ? "pasa" : "PASÓ y debía bloquear")
    await q("release savepoint t")
  } catch (error) {
    check(label, !shouldPass, `bloquea: ${error.message}`)
    await q("rollback to savepoint t")
  }
  return row
}

await client.connect()
try {
  if (MODE === "revert") {
    await q("begin")
    await client.query(REVERT_SQL)
    await q("commit")
    console.log("Revertido: payments vuelve a como estaba antes de los pagos previos a Orbit.")
  } else {
    const before = await fingerprint()
    await q("begin")
    await client.query(SQL)
    const afterSql = await fingerprint()
    console.table(TABLES.map((t) => ({ tabla: t, antes: before[t], despues: afterSql[t], igual: before[t] === afterSql[t] })))
    if (TABLES.some((t) => before[t] !== afterSql[t])) throw new Error("El SQL cambió datos existentes")
    check("Ningún abono existente quedó marcado como histórico", (await one(`select count(*)::int n from payments where is_historical`)).n === 0)

    for (const f of NEW_FUNCTIONS) {
      for (const role of ["anon", "authenticated"]) {
        const r = await one(`select has_function_privilege($1, $2, 'execute') puede`, [role, f])
        check(`Permiso ${role} → ${f.replace("public.", "").replace("()", "")}`, !r.puede, r.puede ? "PUEDE ejecutar" : "no puede")
      }
    }

    const finance = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'finanzas' and coalesce(u.is_active, true) limit 1`)
    const sales = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'comercial' and coalesce(u.is_active, true) limit 1`)
    const base = await one(`select id, agency_id, total_amount from invoices where not is_historical and issue_date >= '2026-01-01' and total_amount > 100 order by created_at desc limit 1`)
    const bank = await one(`select id from bank_accounts where agency_id = $1 limit 1`, [base?.agency_id])
    const normalOpen = await one(
      `select id, balance_due from invoices where not is_historical and status in ('pending','partial','overdue') and balance_due > 10 limit 1`,
    )
    if (!finance || !sales || !base || !bank) throw new Error("Faltan datos para las pruebas")

    await actAs(finance.id)
    const inv = await attempt(
      "Finanzas crea factura histórica de prueba (emisión 10/05/2024)",
      true,
      `insert into invoices select (jsonb_populate_record(null::invoices, to_jsonb(i) || jsonb_build_object(
         'id', gen_random_uuid(), 'invoice_number', null, 'is_historical', true,
         'issue_date', '2024-05-10', 'due_date', '2024-06-10', 'sat_folio', 'A-2024-777', 'status', 'pending',
         'paid_amount', 0, 'balance_due', i.total_amount,
         'payment_date', null, 'payment_reference', null, 'created_at', now(), 'updated_at', now()))).*
       from invoices i where i.id = $1 returning id, invoice_number, total_amount`,
      [base.id],
    )
    if (!inv) throw new Error("No se pudo crear la factura histórica de prueba")
    const part = Math.round(Number(inv.total_amount) * 0.3 * 100) / 100

    const pay = (opts) => {
      const o = { invoice: inv.id, date: "2024-07-01", amount: part, bank: null, historical: true, ...opts }
      return [
        `insert into payments (agency_id, invoice_id, client_id, payment_date, amount, currency_id, exchange_rate,
           payment_method, bank_account_id, status, notes, is_historical)
         select i.agency_id, i.id, i.client_id, $2::date, $3::numeric, i.currency_id, coalesce(i.exchange_rate, 1),
           'other', $4::uuid, 'completed', 'Prueba vista previa', $5::boolean
           from invoices i where i.id = $1 returning id`,
        [o.invoice, o.date, o.amount, o.bank, o.historical],
      ]
    }

    // Quién puede
    await actAs(sales.id)
    await attempt("Comercial registra pago previo a Orbit", false, ...pay())
    await actAs(null)
    await q("select set_config('request.jwt.claim.role', 'anon', true)")
    await attempt("Anon registra pago previo a Orbit", false, ...pay())

    // Reglas
    await actAs(finance.id)
    await attempt("Pago previo a Orbit con cuenta bancaria", false, ...pay({ bank: bank.id }))
    await attempt("Pago previo a Orbit con fecha 2026", false, ...pay({ date: "2026-01-15" }))
    await attempt("Pago previo a Orbit anterior a la emisión (01/01/2024)", false, ...pay({ date: "2024-01-01" }))
    await attempt("Pago previo a Orbit con fecha 2014", false, ...pay({ date: "2014-12-31" }))
    if (normalOpen) await attempt("Pago previo a Orbit en factura normal", false, ...pay({ invoice: normalOpen.id, amount: 1 }))
    await attempt("Pago previo a Orbit mayor al saldo", false, ...pay({ amount: Number(inv.total_amount) + 1 }))
    await attempt("Abono normal con fecha 2025 sigue bloqueado", false, ...pay({ date: "2025-06-01", bank: bank.id, historical: false }))

    // Camino correcto
    const balancesBefore = await q(`select bank_account_id, balance from bank_account_balances order by 1`)
    const ok = await attempt("Finanzas registra pago previo a Orbit (01/07/2024, 30%, sin banco)", true, ...pay())
    const invAfter = await one(`select paid_amount, balance_due, status from invoices where id = $1`, [inv.id])
    check(
      "Saldo de la factura baja por el pago previo",
      Math.abs(Number(invAfter.paid_amount) - part) < 0.01 && Math.abs(Number(invAfter.balance_due) - (Number(inv.total_amount) - part)) < 0.01,
      `pagado ${invAfter.paid_amount}, saldo ${invAfter.balance_due}, estado ${invAfter.status}`,
    )
    const balancesAfter = await q(`select bank_account_id, balance from bank_account_balances order by 1`)
    check("Saldos de Bancos sin cambio", JSON.stringify(balancesBefore) === JSON.stringify(balancesAfter), `${balancesAfter.length} cuentas`)
    check("No generó comisión", (await one(`select count(*)::int n from commissions where payment_id = $1`, [ok?.id])).n === 0)
    const hist = await one(
      `select description, details->>'is_historical' h from finance_history where entity_id = $1 and action = 'payment_registered' order by created_at desc limit 1`,
      [inv.id],
    )
    check("Historial: 'Pago previo a Orbit registrado'", hist?.description?.startsWith("Pago previo a Orbit registrado") && hist?.h === "true", hist?.description)

    await attempt(
      "Comisión manual ligada al pago previo",
      false,
      `insert into commissions select (jsonb_populate_record(null::commissions, to_jsonb(c) || jsonb_build_object(
         'id', gen_random_uuid(), 'payment_id', $1::uuid, 'auto_generated', false, 'status', 'pending', 'payroll_detail_id', null))).*
       from commissions c limit 1 returning id`,
      [ok?.id],
    )
    await attempt("Quitar la marca de histórico a un pago previo", false, `update payments set is_historical = false where id = $1 returning id`, [ok?.id])

    await actAs(sales.id)
    await attempt("Comercial modifica el monto del pago previo", false, `update payments set amount = amount - 1 where id = $1 returning id`, [ok?.id])
    await attempt("Comercial borra el pago previo", false, `delete from payments where id = $1 returning id`, [ok?.id])

    // Abono normal 2026 en la misma factura histórica sigue funcionando
    await actAs(finance.id)
    await attempt("Abono normal 2026 con banco en factura histórica", true, ...pay({ date: "2026-12-05", bank: bank.id, historical: false, amount: 1 }))
    await attempt("Finanzas borra el pago previo", true, `delete from payments where id = $1 returning id`, [ok?.id])
    const invFinal = await one(`select paid_amount from invoices where id = $1`, [inv.id])
    check("Al borrarlo, el saldo se recalcula", Math.abs(Number(invFinal.paid_amount) - 1) < 0.01, `pagado ${invFinal.paid_amount}`)

    // Abonos normales existentes siguen editables
    const existing = await one(`select id from payments where not is_historical order by created_at desc limit 1`)
    if (existing) await attempt("Editar notas de un abono existente", true, `update payments set notes = coalesce(notes, '') where id = $1 returning id`, [existing.id])

    console.table(results)
    const failed = results.filter((r) => !r.ok)
    if (failed.length) {
      await q("rollback")
      throw new Error(`${failed.length} prueba(s) fallaron; no se aplicó nada`)
    }

    if (MODE === "apply") {
      await q("rollback")
      await q("begin")
      await client.query(SQL)
      const afterApply = await fingerprint()
      if (TABLES.some((t) => before[t] !== afterApply[t])) {
        await q("rollback")
        throw new Error("Los datos cambiaron al aplicar; no se guardó")
      }
      await q("commit")
      console.log(`Aplicado. ${results.length} pruebas en verde y datos sin cambio.`)
    } else {
      await q("rollback")
      const after = await fingerprint()
      console.log(TABLES.every((t) => before[t] === after[t]) ? `Vista previa: ${results.length} pruebas en verde. No se guardó nada.` : "ATENCIÓN: datos distintos tras rollback")
    }
  }
} catch (error) {
  try {
    await q("rollback")
  } catch {}
  console.error("Error:", error.message)
  process.exitCode = 1
} finally {
  await client.end()
}
