// Facturas históricas + regla de fechas 2026-2030 (con excepción solo para la fecha de facturas históricas).
// Aplica en orden scripts/historical_invoices_setup.sql y scripts/record_date_range_guard.sql.
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/historical_invoices_preview.mjs
//   Aplicar:   ... --apply
//   Revertir:  ... --revert   (usa scripts/historical_invoices_revert.sql)
import fs from "node:fs"
import pg from "pg"

const MODE = process.argv.includes("--apply") ? "apply" : process.argv.includes("--revert") ? "revert" : "preview"
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8")
const SETUP_SQL = read("./historical_invoices_setup.sql")
const GUARD_SQL = read("./record_date_range_guard.sql")
const REVERT_SQL = read("./historical_invoices_revert.sql")
const TABLES = ["invoices", "invoice_items", "payments", "commissions", "bank_movements", "bank_accounts", "finance_history", "invoice_folio_counters"]
const CHANGED_FUNCTIONS = ["next_invoice_folio"]
const UNCHANGED_FUNCTIONS = ["payment_commission_lines", "log_finance_payment", "sync_payment_commissions"]

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows
const one = async (sql, params = []) => (await q(sql, params))[0]

const fingerprint = async () => {
  const out = {}
  for (const t of TABLES) {
    // Las columnas nuevas (con su valor por defecto) no cuentan como cambio de datos.
    const r = await one(
      `select count(*)::int n, coalesce(md5(string_agg(md5(j::text), '' order by j::text)), '') h
         from (select to_jsonb(x) - 'is_historical' - 'sat_folio' j from public.${t} x) s`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  return out
}
const functionHashes = async (names) =>
  Object.fromEntries(
    (
      await q(
        `select p.proname, md5(pg_get_functiondef(p.oid)) h from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = any($1)`,
        [names],
      )
    ).map((r) => [r.proname, r.h]),
  )

const actAs = (userId) =>
  q(
    `select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.role', $2, true), set_config('request.jwt.claim.sub', $3, true)`,
    userId
      ? [JSON.stringify({ sub: userId, role: "authenticated" }), "authenticated", userId]
      : ["", "", ""],
  )

const results = []
const check = (label, ok, detail = "") => results.push({ prueba: label, ok, detalle: String(detail).slice(0, 110) })
const expect = async (label, shouldPass, sql, params = []) => {
  await q("savepoint t")
  try {
    await q(sql, params)
    check(label, shouldPass, shouldPass ? "pasa" : "PASÓ y debía bloquear")
  } catch (error) {
    check(label, !shouldPass, `bloquea: ${error.message}`)
  }
  await q("rollback to savepoint t")
}

await client.connect()
try {
  if (MODE === "revert") {
    await q("begin")
    await client.query(REVERT_SQL)
    await q("commit")
    console.log("Revertido: columnas, folios HIS, candados y regla de fechas eliminados; next_invoice_folio original restaurado.")
  } else {
    const before = await fingerprint()
    const fnBefore = await functionHashes([...CHANGED_FUNCTIONS, ...UNCHANGED_FUNCTIONS])
    await q("begin")
    await client.query(SETUP_SQL)
    await client.query(GUARD_SQL)
    const afterSql = await fingerprint()
    console.table(TABLES.map((t) => ({ tabla: t, antes: before[t], despues: afterSql[t], igual: before[t] === afterSql[t] })))
    if (TABLES.some((t) => before[t] !== afterSql[t])) throw new Error("El SQL cambió datos existentes")
    const fnAfterSql = await functionHashes(UNCHANGED_FUNCTIONS)
    check("Comisiones e historial de abonos sin cambios", UNCHANGED_FUNCTIONS.every((f) => fnBefore[f] === fnAfterSql[f]), UNCHANGED_FUNCTIONS.join(", "))

    const grants = await q(
      `select f, r.rolname, has_function_privilege(r.rolname, f, 'execute') puede
         from unnest(array['public.next_historical_folio(uuid,date)','public.historical_actor_allowed()',
                           'public.enforce_invoice_historical()','public.enforce_record_date_range()']) f
         cross join pg_roles r where r.rolname in ('anon','authenticated')`,
    )
    for (const g of grants) {
      const shouldRun = g.f.startsWith("public.next_historical_folio") && g.rolname === "authenticated"
      check(`Permiso ${g.rolname} → ${g.f.replace("public.", "").replace(/\(.*/, "")}`, g.puede === shouldRun, g.puede ? "puede ejecutar" : "no puede")
    }

    const finance = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'finanzas' and coalesce(u.is_active, true) limit 1`)
    const sales = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'comercial' and coalesce(u.is_active, true) limit 1`)
    // Factura base: una con abono que ya generó comisión automática (misma cuenta y servicios con comisión).
    const base = await one(
      `select p.id payment_id, p.invoice_id, p.bank_account_id, i.agency_id
         from commissions c join payments p on p.id = c.payment_id join invoices i on i.id = p.invoice_id
        where c.auto_generated and p.bank_account_id is not null order by p.payment_date desc limit 1`,
    )
    if (!finance || !sales || !base) throw new Error("Faltan datos para las pruebas (usuario finanzas, comercial o abono con comisión)")
    const openStatus = (await one(`select status from invoices where status not in ('paid', 'cancelled') limit 1`))?.status ?? "pending"
    const autoStart = (await one(`select auto_start_date from payment_commission_settings where id`))?.auto_start_date

    const facFolioPeek = async () => {
      await q("savepoint f")
      const r = await one(`select public.next_invoice_folio($1) n`, [base.agency_id])
      await q("rollback to savepoint f")
      return r.n
    }
    const facBefore = await facFolioPeek()

    const insertInvoice = (number, historical, issue, due) =>
      `insert into invoices select (jsonb_populate_record(null::invoices, to_jsonb(i) || jsonb_build_object(
         'id', gen_random_uuid(), 'invoice_number', '${number}', 'is_historical', ${historical},
         'issue_date', '${issue}', 'due_date', '${due}', 'sat_folio', 'A-2024-777', 'status', '${openStatus}',
         'payment_date', null, 'payment_reference', null, 'created_at', now(), 'updated_at', now()))).*
       from invoices i where i.id = '${base.invoice_id}' returning id`

    // 1) Permisos
    await actAs(sales.id)
    await expect("Comercial pide folio HIS", false, `select public.next_historical_folio($1, '2024-05-10')`, [base.agency_id])
    await expect("Comercial crea factura histórica", false, insertInvoice("HIS-2024-9999", true, "2024-05-10", "2024-06-10"))

    // 2) Factura histórica por finanzas
    await actAs(finance.id)
    await expect("Factura normal con fecha 2024", false, insertInvoice("FAC-2024-0001", false, "2024-05-10", "2024-06-10"))
    await expect("Factura normal con folio HIS-", false, insertInvoice("HIS-2026-0001", false, "2026-05-10", "2026-06-10"))
    await expect("Factura histórica con fecha 2026", false, insertInvoice("HIS-2026-0002", true, "2026-05-10", "2026-06-10"))
    await expect("Factura histórica con fecha 2014", false, insertInvoice("HIS-2014-0001", true, "2014-05-10", "2014-06-10"))
    await expect("Folio HIS con fecha 2026", false, `select public.next_historical_folio($1, '2026-02-01')`, [base.agency_id])
    const folio = (await one(`select public.next_historical_folio($1, '2024-05-10') f`, [base.agency_id])).f
    check("Folio histórico asignado", /^HIS-2024-\d{4}$/.test(folio), folio)
    const inv = await one(insertInvoice(folio, true, "2024-05-10", "2024-06-10"))
    await q(`insert into invoice_items select (jsonb_populate_record(null::invoice_items, to_jsonb(ii) || jsonb_build_object('id', gen_random_uuid(), 'invoice_id', $1::uuid))).* from invoice_items ii where ii.invoice_id = $2`, [inv.id, base.invoice_id])
    const total = Number((await one(`select total_amount from invoices where id = $1`, [inv.id])).total_amount)
    check("Factura histórica creada (folio SAT guardado)", !!(await one(`select 1 from invoices where id = $1 and is_historical and sat_folio = 'A-2024-777'`, [inv.id])), `${folio} total ${total}`)
    check("Contador FAC no se movió", (await facFolioPeek()) === facBefore, `siguiente FAC sigue en ${facBefore}`)
    const folio2 = (await one(`select public.next_historical_folio($1, '2024-08-01') f`, [base.agency_id])).f
    check("Siguiente folio HIS-2024 es consecutivo", Number(folio2.slice(-4)) === Number(folio.slice(-4)) + 1, folio2)

    // 3) Abonos normales de julio y noviembre 2026, con banco
    const balances = async () => Object.fromEntries((await q(`select bank_account_id, balance from bank_account_balances`)).map((r) => [r.bank_account_id, Number(r.balance)]))
    const balBefore = await balances()
    const commCount = async () => (await one(`select count(*)::int n from commissions c join payments p on p.id = c.payment_id where p.invoice_id = $1`, [inv.id])).n
    const insertPayment = (number, date, amount, bank) =>
      `insert into payments (agency_id, invoice_id, client_id, payment_number, payment_date, amount, currency_id, exchange_rate, payment_method, bank_account_id, status)
       select agency_id, id, client_id, '${number}', '${date}', ${amount}, currency_id, exchange_rate, 'transfer', ${bank ? `'${bank}'` : "null"}, 'completed'
         from invoices where id = '${inv.id}' returning id`

    const first = Math.round(total * 0.6 * 100) / 100
    const rest = Math.round((total - first) * 100) / 100
    await expect("Abono con fecha 2024 (sin excepción)", false, insertPayment("PAG-2026-99999", "2024-06-01", first, base.bank_account_id))
    await expect("Abono con fecha 2025-12-31", false, insertPayment("PAG-2026-99998", "2025-12-31", first, base.bank_account_id))

    await q(insertPayment("PAG-2026-99997", "2026-07-15", first, base.bank_account_id))
    const balAfterJul = await balances()
    check("Abono de julio suma en su banco", Math.abs(balAfterJul[base.bank_account_id] - balBefore[base.bank_account_id] - first) < 0.01, `+${first}`)
    check("Factura queda parcial tras julio", (await one(`select status from invoices where id = $1`, [inv.id])).status !== "paid")
    check("Abono de julio no genera comisión", (await commCount()) === 0, `inicio automático ${autoStart}`)

    await expect("Excedente: abono mayor al saldo", false, insertPayment("PAG-2026-99996", "2026-11-15", total, base.bank_account_id))
    await q(insertPayment("PAG-2026-99995", "2026-11-15", rest, base.bank_account_id))
    const balAfterNov = await balances()
    check("Abono de noviembre suma en su banco", Math.abs(balAfterNov[base.bank_account_id] - balBefore[base.bank_account_id] - total) < 0.01, `+${rest} (total +${total})`)
    check("Factura queda pagada", (await one(`select status from invoices where id = $1`, [inv.id])).status === "paid")
    check("Abono de noviembre no genera comisión", (await commCount()) === 0, `inicio automático ${autoStart}`)
    const hist = await one(`select count(*)::int n from finance_history where entity_id = $1 and action = 'payment_registered'`, [inv.id])
    check("Los dos abonos quedan en el historial de la factura", hist.n === 2, `${hist.n} registros`)

    // 4) Candados de edición
    await expect("Quitar marca 'histórica' a la factura", false, `update invoices set is_historical = false where id = $1`, [inv.id])
    await expect("Finanzas corrige folio SAT", true, `update invoices set sat_folio = 'B-2024-001' where id = $1`, [inv.id])
    await expect("Factura histórica: vencimiento 2031", false, `update invoices set due_date = '2031-01-01' where id = $1`, [inv.id])
    await actAs(sales.id)
    await expect("Comercial cambia folio SAT", false, `update invoices set sat_folio = 'X' where id = $1`, [inv.id])
    await expect("Comercial cambia fecha de emisión", false, `update invoices set issue_date = '2024-05-11' where id = $1`, [inv.id])
    await expect("Comercial edita notas de la factura histórica", true, `update invoices set notes = coalesce(notes, '') where id = $1`, [inv.id])

    // 5) Regla de fechas para el resto (sin excepción)
    await actAs(null)
    const [expense] = await q(`select id from expenses where expense_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [period] = await q(`select id from payroll_periods where payment_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [movement] = await q(`select id from bank_movements limit 1`)
    const [normalInv] = await q(`select id from invoices where not is_historical and issue_date >= '2026-01-01' limit 1`)
    await expect("Gasto: fecha 0002-11-05", false, `update expenses set expense_date = '0002-11-05' where id = $1`, [expense.id])
    await expect("Gasto: fecha 15/05/2026", true, `update expenses set expense_date = '2026-05-15' where id = $1`, [expense.id])
    await expect("Nómina: pago 2025-10-30", false, `update payroll_periods set payment_date = '2025-10-30' where id = $1`, [period.id])
    await expect("Banco: movimiento 2025-12-31", false, `update bank_movements set movement_date = '2025-12-31' where id = $1`, [movement.id])
    await expect("Factura normal: emisión 2025-12-31", false, `update invoices set issue_date = '2025-12-31' where id = $1`, [normalInv.id])
    check("Abonos normales siguen calculando comisión (regresión)", (await one(`select count(*)::int n from public.payment_commission_lines($1)`, [base.payment_id])).n > 0)

    // 6) Reversión (dentro de la transacción) restaura las funciones originales
    await q("savepoint r")
    try {
      await q(`delete from payments where invoice_id = $1`, [inv.id])
      await q(`delete from invoice_items where invoice_id = $1`, [inv.id])
      await q(`delete from invoices where id = $1`, [inv.id])
      await client.query(REVERT_SQL)
      const fnAfterRevert = await functionHashes(CHANGED_FUNCTIONS)
      check("Reversión restaura next_invoice_folio original", CHANGED_FUNCTIONS.every((f) => fnBefore[f] === fnAfterRevert[f]))
      const cols = await one(`select count(*)::int n from information_schema.columns where table_schema = 'public' and column_name in ('is_historical', 'sat_folio')`)
      check("Reversión quita columnas nuevas", cols.n === 0)
    } catch (error) {
      check("Reversión", false, error.message)
    }
    await q("rollback to savepoint r")

    console.table(results)
    if (results.some((r) => !r.ok)) throw new Error("Alguna prueba no salió como se esperaba")

    if (MODE === "preview") {
      await q("rollback")
      console.log("\nVista previa: todo se revirtió, no se guardó nada.")
    } else {
      // El escenario de pruebas se deshace; solo queda el esquema.
      await q("rollback")
      await q("begin")
      await client.query(SETUP_SQL)
      await client.query(GUARD_SQL)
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
