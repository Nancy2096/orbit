// Folio HIS asignado solo al guardar (scripts/historical_folio_on_save.sql).
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/historical_folio_on_save_preview.mjs
//   Aplicar:   ... --apply
//   Revertir:  ... --revert   (usa scripts/historical_folio_on_save_revert.sql)
import fs from "node:fs"
import pg from "pg"

const MODE = process.argv.includes("--apply") ? "apply" : process.argv.includes("--revert") ? "revert" : "preview"
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8")
const SQL = read("./historical_folio_on_save.sql")
const REVERT_SQL = read("./historical_folio_on_save_revert.sql")
const TABLES = ["invoices", "invoice_items", "payments", "commissions", "bank_movements", "finance_history", "invoice_folio_counters", "historical_folio_counters"]

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows
const one = async (sql, params = []) => (await q(sql, params))[0]

const fingerprint = async () => {
  const out = {}
  for (const t of TABLES) {
    const r = await one(
      `select count(*)::int n, coalesce(md5(string_agg(md5(j::text), '' order by j::text)), '') h
         from (select to_jsonb(x) j from public.${t} x) s`,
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
    check(label, shouldPass, shouldPass ? `pasa ${row?.invoice_number ?? ""}` : "PASÓ y debía bloquear")
    await q("release savepoint t")
  } catch (error) {
    check(label, !shouldPass, `bloquea: ${error.message}`)
    await q("rollback to savepoint t")
  }
  return row
}
const grantsOk = async (authenticatedNext) => {
  const rows = await q(
    `select f, r.rolname, has_function_privilege(r.rolname, f, 'execute') puede
       from unnest(array['public.next_historical_folio(uuid,date)','public.assign_historical_folio()']) f
       cross join pg_roles r where r.rolname in ('anon','authenticated')`,
  )
  for (const g of rows) {
    const shouldRun = authenticatedNext && g.rolname === "authenticated" && g.f.startsWith("public.next_historical_folio")
    check(`Permiso ${g.rolname} → ${g.f.replace("public.", "").replace(/\(.*/, "")}`, g.puede === shouldRun, g.puede ? "puede ejecutar" : "no puede")
  }
}

await client.connect()
try {
  if (MODE === "revert") {
    await q("begin")
    await client.query(REVERT_SQL)
    await q("commit")
    console.log("Revertido: la app vuelve a pedir el folio HIS con next_historical_folio.")
  } else {
    const before = await fingerprint()
    await q("begin")
    await client.query(SQL)
    const afterSql = await fingerprint()
    console.table(TABLES.map((t) => ({ tabla: t, antes: before[t], despues: afterSql[t], igual: before[t] === afterSql[t] })))
    if (TABLES.some((t) => before[t] !== afterSql[t])) throw new Error("El SQL cambió datos existentes")

    await grantsOk(false)

    const finance = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'finanzas' and coalesce(u.is_active, true) limit 1`)
    const sales = await one(`select u.id from users u join roles r on r.id = u.role_id where r.name = 'comercial' and coalesce(u.is_active, true) limit 1`)
    const base = await one(`select id, agency_id from invoices where not is_historical and issue_date >= '2026-01-01' order by created_at desc limit 1`)
    if (!finance || !sales || !base) throw new Error("Faltan datos para las pruebas")

    const insertInvoice = (number, historical, issue, due) =>
      `insert into invoices select (jsonb_populate_record(null::invoices, to_jsonb(i) || jsonb_build_object(
         'id', gen_random_uuid(), 'invoice_number', ${number === null ? "null" : `'${number}'`}, 'is_historical', ${historical},
         'issue_date', '${issue}', 'due_date', '${due}', 'sat_folio', ${historical ? "'A-2024-777'" : "null"}, 'status', 'draft',
         'payment_date', null, 'payment_reference', null, 'created_at', now(), 'updated_at', now()))).*
       from invoices i where i.id = '${base.id}' returning invoice_number`
    const counter = async (year) => (await one(`select last_folio from historical_folio_counters where agency_id = $1 and year = $2`, [base.agency_id, year]))?.last_folio ?? 0

    // Comercial no puede crear factura histórica ni mover el contador
    await actAs(sales.id)
    await attempt("Comercial guarda factura histórica", false, insertInvoice(null, true, "2024-05-10", "2024-06-10"))
    check("Contador HIS-2024 sin moverse tras intento de comercial", (await counter(2024)) === 0)

    // Finanzas: el folio se asigna al guardar
    await actAs(finance.id)
    const a = await attempt("Finanzas guarda factura histórica sin folio", true, insertInvoice(null, true, "2024-05-10", "2024-06-10"))
    check("Folio HIS asignado al guardar", /^HIS-2024-\d{4}$/.test(a?.invoice_number ?? ""), a?.invoice_number)

    // Guardado que falla (vencimiento 2031) no gasta folio
    const c0 = await counter(2024)
    await attempt("Guardado que falla (vencimiento 2031)", false, insertInvoice(null, true, "2024-05-10", "2031-01-01"))
    check("Guardado fallido no gasta folio", (await counter(2024)) === c0, `contador sigue en ${c0}`)

    // Folio enviado por la app se ignora; sigue el consecutivo
    const b = await attempt("Finanzas manda folio HIS-2024-9999", true, insertInvoice("HIS-2024-9999", true, "2024-08-01", "2024-09-01"))
    check("Folio enviado se ignora y sigue el consecutivo", Number(b?.invoice_number?.slice(-4)) === Number(a?.invoice_number?.slice(-4)) + 1, b?.invoice_number)

    // Facturas normales no cambian
    const facBefore = (await one(`select last_folio from invoice_folio_counters where agency_id = $1`, [base.agency_id]))?.last_folio
    const n = await attempt("Factura normal 2026 con folio FAC", true, insertInvoice("FAC-2026-99999", false, "2026-12-01", "2026-12-31"))
    check("Factura normal conserva su folio", n?.invoice_number === "FAC-2026-99999")
    check("Contador FAC sin moverse", (await one(`select last_folio from invoice_folio_counters where agency_id = $1`, [base.agency_id]))?.last_folio === facBefore)

    // Reversión restaura el permiso
    await actAs(null)
    await q("savepoint r")
    await client.query(REVERT_SQL)
    const trig = await one(`select count(*)::int n from pg_trigger where tgname = 'trg_00_historical_folio'`)
    check("Reversión quita el trigger", trig.n === 0)
    check("Reversión devuelve el permiso a authenticated", (await one(`select has_function_privilege('authenticated','public.next_historical_folio(uuid,date)','execute') p`)).p)
    await q("rollback to savepoint r")

    console.table(results)
    if (results.some((r) => !r.ok)) throw new Error("Alguna prueba no salió como se esperaba")

    await q("rollback")
    if (MODE === "preview") {
      console.log("\nVista previa: todo se revirtió, no se guardó nada.")
    } else {
      await q("begin")
      await client.query(SQL)
      await q("commit")
      const after = await fingerprint()
      if (TABLES.some((t) => before[t] !== after[t])) console.warn("Aviso: cambió algún dato entre la vista previa y la aplicación")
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
