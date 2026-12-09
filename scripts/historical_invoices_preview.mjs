// Facturas históricas + pagos previos a Orbit + regla de fechas 2026-2030 (con excepción de históricos).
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
const CHANGED_FUNCTIONS = ["payment_commission_lines", "next_invoice_folio", "log_finance_payment"]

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
         from (select to_jsonb(x) - 'is_historical' - 'sat_folio' - 'is_pre_orbit' j from public.${t} x) s`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  return out
}
const functionHashes = async () =>
  Object.fromEntries(
    (
      await q(
        `select p.proname, md5(pg_get_functiondef(p.oid)) h from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = any($1)`,
        [CHANGED_FUNCTIONS],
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
    console.log("Revertido: columnas, folios HIS, candados y regla de fechas eliminados; funciones originales restauradas.")
  } else {
    const before = await fingerprint()
    const fnBefore = await functionHashes()
    await q("begin")
    await client.query(SETUP_SQL)
    await client.query(GUARD_SQL)
    const afterSql = await fingerprint()
    console.table(TABLES.map((t) => ({ tabla: t, antes: before[t], despues: afterSql[t], igual: before[t] === afterSql[t] })))
    if (TABLES.some((t) => before[t] !== afterSql[t])) throw new Error("El SQL cambió datos existentes")

    const grants = await q(
      `select f, r.rolname, has_function_privilege(r.rolname, f, 'execute') puede
         from unnest(array['public.next_historical_folio(uuid,text,date)','public.historical_actor_allowed()',
                           'public.enforce_invoice_historical()','public.enforce_payment_pre_orbit()',
                           'public.enforce_record_date_range()']) f
         cross join pg_roles r where r.rolname in ('anon','authenticated')`,
    )
    for (const g of grants) {
      const shouldRun = g.f.startsWith("public.next_historical_folio") && g.rolname === "authenticated"
      check(`Permiso ${g.rolname} → ${g.f.replace("public.", "").replace(/\(.*/, "")}`, g.puede === shouldRun, g.puede ? "puede ejecutar" : "no puede")
    }

    const finance = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'finanzas' and coalesce(u.is_active, true) limit 1`)
    const sales = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'comercial' and coalesce(u.is_active, true) limit 1`)
    // Factura base: una con abono que ya generó comisión automática (misma cuenta y servicios).
    const base = await one(
      `select p.id payment_id, p.invoice_id, p.bank_account_id, i.agency_id
         from commissions c join payments p on p.id = c.payment_id join invoices i on i.id = p.invoice_id
        where c.auto_generated and p.bank_account_id is not null order by p.payment_date desc limit 1`,
    )
    if (!finance || !sales || !base) throw new Error("Faltan datos para las pruebas (usuario finanzas, comercial o abono con comisión)")
    const openStatus = (await one(`select status from invoices where status not in ('paid', 'cancelled') limit 1`))?.status ?? "pending"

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
    await expect("Comercial pide folio HIS", false, `select public.next_historical_folio($1, 'invoice', '2024-05-10')`, [base.agency_id])
    await expect("Comercial crea factura histórica", false, insertInvoice("HIS-2024-9999", true, "2024-05-10", "2024-06-10"))

    // 2) Factura histórica por finanzas
    await actAs(finance.id)
    await expect("Factura normal con fecha 2024", false, insertInvoice("FAC-2024-0001", false, "2024-05-10", "2024-06-10"))
    await expect("Factura normal con folio HIS-", false, insertInvoice("HIS-2026-0001", false, "2026-05-10", "2026-06-10"))
    await expect("Factura histórica con fecha 2026", false, insertInvoice("HIS-2026-0002", true, "2026-05-10", "2026-06-10"))
    await expect("Factura histórica con fecha 2014", false, insertInvoice("HIS-2014-0001", true, "2014-05-10", "2014-06-10"))
    const folio = (await one(`select public.next_historical_folio($1, 'invoice', '2024-05-10') f`, [base.agency_id])).f
    check("Folio histórico asignado", /^HIS-2024-\d{4}$/.test(folio), folio)
    const inv = await one(insertInvoice(folio, true, "2024-05-10", "2024-06-10"))
    await q(`insert into invoice_items select (jsonb_populate_record(null::invoice_items, to_jsonb(ii) || jsonb_build_object('id', gen_random_uuid(), 'invoice_id', $1::uuid))).* from invoice_items ii where ii.invoice_id = $2`, [inv.id, base.invoice_id])
    const total = Number((await one(`select total_amount from invoices where id = $1`, [inv.id])).total_amount)
    check("Factura histórica creada (folio real SAT guardado)", !!(await one(`select 1 from invoices where id = $1 and is_historical and sat_folio = 'A-2024-777'`, [inv.id])), `${folio} total ${total}`)
    check("Contador FAC no se movió", (await facFolioPeek()) === facBefore, `siguiente FAC sigue en ${facBefore}`)

    // 3) Pago previo a Orbit
    const balances = async () => Object.fromEntries((await q(`select bank_account_id, balance from bank_account_balances`)).map((r) => [r.bank_account_id, Number(r.balance)]))
    const balBefore = await balances()
    const first = Math.round(total * 0.6 * 100) / 100
    const insertPayment = (number, date, amount, bank, preOrbit) =>
      `insert into payments (agency_id, invoice_id, client_id, payment_number, payment_date, amount, currency_id, exchange_rate, payment_method, bank_account_id, status, is_pre_orbit)
       select agency_id, id, client_id, '${number}', '${date}', ${amount}, currency_id, exchange_rate, '${preOrbit ? "other" : "transfer"}', ${bank ? `'${bank}'` : "null"}, 'completed', ${preOrbit}
         from invoices where id = '${inv.id}' returning id`

    await expect("Previo a Orbit con banco", false, insertPayment("PAG-HIS-2024-9998", "2024-06-01", first, base.bank_account_id, true))
    await expect("Previo a Orbit con fecha 2026", false, insertPayment("PAG-HIS-2024-9997", "2026-03-01", first, null, true))
    await expect("Previo a Orbit antes de la emisión", false, insertPayment("PAG-HIS-2024-9996", "2024-04-01", first, null, true))
    await expect("Abono normal con fecha 2024", false, insertPayment("PAG-2026-99999", "2024-06-01", first, base.bank_account_id, false))
    await actAs(sales.id)
    await expect("Comercial registra pago previo a Orbit", false, insertPayment("PAG-HIS-2024-9995", "2024-06-01", first, null, true))
    await actAs(finance.id)
    const payFolio = (await one(`select public.next_historical_folio($1, 'payment', '2024-06-01') f`, [base.agency_id])).f
    check("Folio de pago histórico asignado", /^PAG-HIS-2024-\d{4}$/.test(payFolio), payFolio)
    const pre = await one(insertPayment(payFolio, "2024-06-01", first, null, true))
    const invAfterPre = await one(`select status, to_jsonb(i) j from invoices i where id = $1`, [inv.id])
    check("Pago previo reduce saldo (factura parcial)", invAfterPre.status !== "paid", `estado ${invAfterPre.status}`)
    const balAfterPre = await balances()
    check("Pago previo NO cambia ningún saldo de Bancos", Object.keys(balBefore).every((k) => balBefore[k] === balAfterPre[k]))
    const hist = await one(`select description from finance_history where entity_id = $1 and details->>'payment_id' = $2`, [inv.id, pre.id])
    check("Historial dice 'Pago previo a Orbit'", hist?.description?.startsWith("Pago previo a Orbit registrado"), hist?.description)
    const in2024 = await one(`select count(*)::int n from payments where id = $1 and payment_date between '2024-01-01' and '2024-12-31' and status = 'completed'`, [pre.id])
    check("Aparece en reportes de 2024 (por fecha)", in2024.n === 1)
    await expect("Excedente: abono mayor al saldo", false, insertPayment("PAG-2026-99998", "2026-11-15", total, base.bank_account_id, false))

    // 4) Abono de noviembre con banco
    const rest = Math.round((total - first) * 100) / 100
    const nov = await one(insertPayment("PAG-2026-99997", "2026-11-15", rest, base.bank_account_id, false))
    const balAfterNov = await balances()
    check("Abono de noviembre suma en su banco", Math.abs(balAfterNov[base.bank_account_id] - balBefore[base.bank_account_id] - rest) < 0.01, `+${rest}`)
    check("Factura queda pagada", (await one(`select status from invoices where id = $1`, [inv.id])).status === "paid")

    // 5) Comisiones
    const commCount = async () => (await one(`select count(*)::int n from commissions c join payments p on p.id = c.payment_id where p.invoice_id = $1`, [inv.id])).n
    const lines = async (id) => (await one(`select count(*)::int n from public.payment_commission_lines($1)`, [id])).n
    check("Sin comisiones para ninguno de los dos abonos", (await commCount()) === 0 && (await lines(pre.id)) === 0 && (await lines(nov.id)) === 0)
    await q(`update payments set payment_date = '2026-12-10' where id = $1`, [nov.id])
    check("Cambiar el abono de noviembre a dic-2026 tampoco genera comisión", (await commCount()) === 0)
    check("Abonos normales siguen generando comisión (regresión)", (await lines(base.payment_id)) > 0, `${await lines(base.payment_id)} líneas`)

    // 6) Candados de edición
    await expect("Mover pago previo a dic-2026", false, `update payments set payment_date = '2026-12-05' where id = $1`, [pre.id])
    await expect("Quitar marca 'previo a Orbit'", false, `update payments set is_pre_orbit = false where id = $1`, [pre.id])
    await expect("Quitar marca 'histórica' a la factura", false, `update invoices set is_historical = false where id = $1`, [inv.id])
    await expect("Finanzas corrige folio SAT", true, `update invoices set sat_folio = 'B-2024-001' where id = $1`, [inv.id])
    await actAs(sales.id)
    await expect("Comercial cambia folio SAT", false, `update invoices set sat_folio = 'X' where id = $1`, [inv.id])
    await expect("Comercial cambia monto del pago previo", false, `update payments set amount = 1 where id = $1`, [pre.id])
    await expect("Comercial edita notas de la factura histórica", true, `update invoices set notes = coalesce(notes, '') where id = $1`, [inv.id])

    // 7) Regla de fechas para el resto (sin excepción)
    await actAs(null)
    const [expense] = await q(`select id from expenses where expense_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [period] = await q(`select id from payroll_periods where payment_date between '2026-01-01' and '2030-12-31' limit 1`)
    const [movement] = await q(`select id from bank_movements limit 1`)
    await expect("Gasto: fecha 0002-11-05", false, `update expenses set expense_date = '0002-11-05' where id = $1`, [expense.id])
    await expect("Gasto: fecha 15/05/2026", true, `update expenses set expense_date = '2026-05-15' where id = $1`, [expense.id])
    await expect("Nómina: pago 2025-10-30", false, `update payroll_periods set payment_date = '2025-10-30' where id = $1`, [period.id])
    await expect("Banco: movimiento 2025-12-31", false, `update bank_movements set movement_date = '2025-12-31' where id = $1`, [movement.id])
    await expect("Factura histórica: vencimiento 2031", false, `update invoices set due_date = '2031-01-01' where id = $1`, [inv.id])

    // 8) Reversión (dentro de la transacción) restaura las funciones originales
    await q("savepoint r")
    try {
      await q(`delete from payments where invoice_id = $1`, [inv.id])
      await q(`delete from invoice_items where invoice_id = $1`, [inv.id])
      await q(`delete from invoices where id = $1`, [inv.id])
      await client.query(REVERT_SQL)
      const fnAfterRevert = await functionHashes()
      check("Reversión restaura funciones originales", CHANGED_FUNCTIONS.every((f) => fnBefore[f] === fnAfterRevert[f]))
      const cols = await one(`select count(*)::int n from information_schema.columns where table_schema = 'public' and column_name in ('is_historical', 'sat_folio', 'is_pre_orbit')`)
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
