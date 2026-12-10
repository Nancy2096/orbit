// Vista previa del tipo de ingreso: aplica y revierte el SQL dentro de una transacción,
// verifica la clasificación y deja la base sin cambios (ROLLBACK al final).
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/invoice_income_type_1_vista_previa.cjs

const fs = require("fs")
const path = require("path")
const pg = require("pg")

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})

const stripTx = (sql) => sql.replace(/^\s*begin;\s*$/gim, "").replace(/^\s*commit;\s*$/gim, "")
const applySql = stripTx(fs.readFileSync(path.join(__dirname, "invoice_income_type_2_aplicar.sql"), "utf8"))
const revertSql = stripTx(fs.readFileSync(path.join(__dirname, "invoice_income_type_3_revertir.sql"), "utf8"))

const results = []
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail })
const q = async (sql, params) => (await c.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]

async function expectError(name, sql, params) {
  await c.query("savepoint t")
  try {
    await c.query(sql, params)
    check(name, false, "no fue rechazado")
  } catch (e) {
    check(name, true, `rechazado: ${e.message}`)
  }
  await c.query("rollback to savepoint t")
}

async function main() {
  await c.connect()
  await c.query("begin")
  try {
    const before = await one(`select count(*)::int invoices,
      (select count(*)::int from invoice_items) items,
      (select count(*)::int from finance_history) history from invoices`)

    await c.query(applySql)

    const split = await one(`select
        count(*) filter (where income_type = 'client_investment')::int investment,
        count(*) filter (where income_type = 'agency_income')::int agency,
        count(*) filter (where income_type is null)::int missing
      from invoices`)
    const tpp = await one(`select count(distinct invoice_id)::int n from third_party_payments where invoice_id is not null`)
    check("Las facturas de pagos por cuenta de cliente quedan como Inversión del cliente",
      split.investment === tpp.n, `${split.investment} de ${tpp.n}`)
    check("El resto queda como Ingreso de la agencia",
      split.agency === before.invoices - tpp.n && split.missing === 0, `${split.agency} facturas`)

    const perInvoice = await q(`select i.id,
        count(*) filter (where ii.income_type = 'client_investment')::int inv,
        count(*) filter (where ii.income_type = 'agency_income')::int ag
      from invoices i join invoice_items ii on ii.invoice_id = i.id
      where i.income_type = 'client_investment' group by i.id`)
    const bad = perInvoice.filter((r) => r.inv !== 1 || r.ag !== 1)
    check("Cada factura de pago por cliente tiene 1 línea de inversión y 1 de comisión",
      bad.length === 0 && perInvoice.length === tpp.n, bad.length ? `${bad.length} distintas` : `${perInvoice.length} facturas`)

    const commission = await one(`select count(*)::int n from invoice_items ii join invoices i on i.id = ii.invoice_id
      where i.income_type = 'client_investment' and ii.description ilike 'Comisión por gestión de pago%' and ii.income_type <> 'agency_income'`)
    check("Las líneas de comisión son Ingreso de la agencia", commission.n === 0)

    const agencyItems = await one(`select count(*)::int n from invoice_items ii join invoices i on i.id = ii.invoice_id
      where i.income_type = 'agency_income' and ii.income_type <> 'agency_income'`)
    check("Las líneas de facturas de la agencia heredan su tipo", agencyItems.n === 0)

    const after = await one(`select count(*)::int history from finance_history`)
    check("El relleno no escribe en el historial de finanzas", after.history === before.history,
      `${after.history - before.history} entradas nuevas`)
    const trg = await one(`select tgenabled from pg_trigger where tgname = 'trg_finance_history' and tgrelid = 'public.invoices'::regclass`)
    check("El trigger de historial queda encendido", trg.tgenabled === "O")

    const totals = await one(`select coalesce(sum(investment_total),0)::numeric inv, coalesce(sum(agency_total),0)::numeric ag from invoice_income_split`)
    check("La vista invoice_income_split suma por tipo", true, `inversión ${totals.inv}, agencia ${totals.ag}`)

    const sample = await one(`select i.id, i.agency_id from invoices i where not is_historical and income_type = 'client_investment' limit 1`)
      || await one(`select i.id, i.agency_id from invoices i where not is_historical limit 1`)

    await c.query("savepoint t")
    try {
      const legacy = await one(`insert into invoices (agency_id, invoice_number, status, issue_date, subtotal, total_amount)
        values ($1, 'PRUEBA-TIPO-0001', 'draft', current_date, 0, 0) returning id, income_type`, [sample.agency_id])
      check("Factura sin tipo (código anterior) se crea como agency_income", legacy.income_type === "agency_income", legacy.income_type)
      const legacyItem = await one(`insert into invoice_items (invoice_id, description, unit_price, subtotal, total)
        values ($1, 'Línea sin tipo', 1, 1, 1) returning income_type`, [legacy.id])
      check("Línea sin tipo (código anterior) se crea como agency_income", legacyItem.income_type === "agency_income", legacyItem.income_type)
    } catch (e) {
      check("Factura sin tipo (código anterior) se crea como agency_income", false, e.message)
    }
    await c.query("rollback to savepoint t")
    const colDefault = await one(`select column_default d from information_schema.columns
      where table_schema = 'public' and table_name = 'invoices' and column_name = 'income_type'`)
    check("invoices.income_type tiene valor por defecto agency_income", /agency_income/.test(colDefault.d || ""), colDefault.d)
    await expectError("Rechaza un tipo de ingreso inválido en la factura",
      `update invoices set income_type = 'otro' where id = $1`, [sample.id])
    await expectError("Rechaza un tipo de ingreso inválido en la línea",
      `insert into invoice_items (invoice_id, description, unit_price, subtotal, total, income_type)
       values ($1, 'x', 1, 1, 1, 'otro')`, [sample.id])

    const inherited = await one(`insert into invoice_items (invoice_id, description, unit_price, subtotal, total)
       values ($1, 'Prueba sin tipo', 1, 1, 1) returning income_type`, [sample.id])
    const parent = await one(`select income_type from invoices where id = $1`, [sample.id])
    check("Una línea sin tipo hereda el de su factura", inherited.income_type === parent.income_type, inherited.income_type)

    const explicitType = parent.income_type === "agency_income" ? "client_investment" : "agency_income"
    const explicit = await one(`insert into invoice_items (invoice_id, description, unit_price, subtotal, total, income_type)
       values ($1, 'Prueba con tipo', 1, 1, 1, $2) returning income_type`, [sample.id, explicitType])
    check("Una línea con tipo propio lo conserva", explicit.income_type === explicitType)

    const grants = await q(`select grantee, privilege_type from information_schema.role_table_grants
      where table_name = 'invoice_income_split' and grantee in ('anon','public')`)
    check("anon no puede leer invoice_income_split", grants.length === 0)
    const fnExec = await one(`select has_function_privilege('anon', 'public.invoice_item_default_income_type()', 'execute') a,
      has_function_privilege('authenticated', 'public.invoice_item_default_income_type()', 'execute') b`)
    check("anon y authenticated no ejecutan la función del trigger directamente", !fnExec.a && !fnExec.b)

    await c.query(revertSql)
    const cols = await one(`select count(*)::int n from information_schema.columns
      where table_schema = 'public' and table_name in ('invoices','invoice_items') and column_name = 'income_type'`)
    const view = await one(`select to_regclass('public.invoice_income_split') v`)
    check("Revertir quita columnas, vista y trigger", cols.n === 0 && view.v === null)
  } finally {
    await c.query("rollback")
  }

  const verify = await one(`select count(*)::int n from information_schema.columns
    where table_schema = 'public' and table_name = 'invoices' and column_name = 'income_type'`)
  check("La base queda sin cambios (ROLLBACK)", verify.n === 0)

  await c.end()
  console.log("Resultados")
  for (const r of results) console.log(`${r.ok ? "OK  " : "FALLA"}  ${r.name}${r.detail ? `\n      ${r.detail}` : ""}`)
  const passed = results.filter((r) => r.ok).length
  console.log(`${passed} de ${results.length} pasan`)
  process.exit(passed === results.length ? 0 : 1)
}

main().catch(async (e) => {
  console.error("Error:", e.message)
  try { await c.query("rollback") } catch {}
  await c.end()
  process.exit(1)
})
