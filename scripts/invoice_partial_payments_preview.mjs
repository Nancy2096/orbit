// Pagos parciales: vista previa, aplicación y reversión del SQL scripts/invoice_partial_payments.sql
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/invoice_partial_payments_preview.mjs
//   Aplicar:   ... --apply --by=correo@agencia.com
//   Revertir:  ... --revert --by=correo@agencia.com [--backup=/vercel/share/backups/<archivo>.json]
// Respaldo en fix_backup.invoice_partial_payments y en /vercel/share/backups/, registro en audit_logs.
import fs from "node:fs"
import path from "node:path"
import pg from "pg"

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1]
const APPLY = flag("apply")
const REVERT = flag("revert")
const BY = opt("by")
if ((APPLY || REVERT) && !BY) throw new Error("Falta --by=correo")
if (APPLY && REVERT) throw new Error("Usa --apply o --revert, no ambos")

// Facturas que la vista previa mostró que cambian; si el recálculo toca otras, no se aplica.
const EXPECTED_CHANGES = ["FAC-2026-00032", "FAC-2026-00068"]
const FUNCTIONS = [
  "public.invoice_recalc_payment_totals(uuid)",
  "public.trg_payment_validate_balance()",
  "public.trg_payment_recalc_invoice()",
]

const SQL = fs.readFileSync(new URL("./invoice_partial_payments.sql", import.meta.url), "utf8")
const BACKUP_DIR = "/vercel/share/backups"
const BACKUP_TABLE = "fix_backup.invoice_partial_payments"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
await client.connect()
const q = async (sql, params) => (await client.query(sql, params)).rows

const resolveUser = async () => {
  const rows = await q("select id, email from auth.users where lower(email) = lower($1)", [BY])
  if (!rows.length) throw new Error(`No existe el usuario ${BY}`)
  return rows[0]
}

const snapshot = async () =>
  q(`select i.id, i.agency_id, a.name agency, i.invoice_number, i.status, i.total_amount::text total,
            i.paid_amount::text paid, i.balance_due::text balance, i.payment_date
     from invoices i left join agencies a on a.id = i.agency_id order by i.invoice_number`)

const diffSnapshots = (before, after) => {
  const byId = new Map(after.map((r) => [r.id, r]))
  return before
    .map((b) => ({ b, a: byId.get(b.id) }))
    .filter(({ b, a }) => a && (["status", "paid", "balance"].some((k) => b[k] !== a[k]) ||
      String(b.payment_date) !== String(a.payment_date)))
}

const day = (d) => d?.toISOString?.().slice(0, 10) ?? "-"
const printDiff = (diff) => {
  console.log(`\nFacturas que cambian al recalcular: ${diff.length}`)
  console.table(diff.map(({ b, a }) => ({
    factura: b.invoice_number,
    agencia: b.agency,
    total: b.total,
    estado: `${b.status} -> ${a.status}`,
    pagado: `${b.paid} -> ${a.paid}`,
    saldo: `${b.balance} -> ${a.balance}`,
    fecha_pago: `${day(b.payment_date)} -> ${day(a.payment_date)}`,
  })))
}

const checkGrants = async () => {
  console.log("\nPermisos de ejecución directa (deben ser false):")
  let ok = true
  for (const fn of FUNCTIONS) {
    const [r] = await q(
      `select has_function_privilege('anon', $1, 'execute') anon,
              has_function_privilege('authenticated', $1, 'execute') authenticated`, [fn])
    const fnOk = !r.anon && !r.authenticated
    ok &&= fnOk
    console.log(`  ${fnOk ? "OK    " : "FALLA "} ${fn}: anon=${r.anon} authenticated=${r.authenticated}`)
  }
  return ok
}

const expectError = async (label, fn) => {
  await client.query("savepoint t")
  try {
    await fn()
    await client.query("release savepoint t")
    console.log(`  FALLA  ${label}: se permitió`)
    return false
  } catch (e) {
    await client.query("rollback to savepoint t")
    console.log(`  OK     ${label}: bloqueado ("${e.message}")`)
    return true
  }
}

const invoiceState = async (id) =>
  (await q(`select status, paid_amount::text paid, balance_due::text balance from invoices where id = $1`, [id]))[0]

const check = (label, got, want) => {
  const ok = Object.entries(want).every(([k, v]) => got[k] === v)
  console.log(`  ${ok ? "OK    " : "FALLA "} ${label}: ${JSON.stringify(got)}${ok ? "" : ` (esperado ${JSON.stringify(want)})`}`)
  return ok
}

async function runTests() {
  console.log("\nPruebas (dentro de la transacción, se revierten):")
  const [inv] = await q(`
    select i.id, i.invoice_number, i.agency_id, i.client_id, i.currency_id, i.total_amount::numeric total
    from invoices i
    where i.status = 'pending' and i.total_amount > 100
      and not exists (select 1 from payments p where p.invoice_id = i.id)
    order by i.total_amount limit 1`)
  const [cancelled] = await q(`select id, agency_id, client_id, total_amount from invoices where status = 'cancelled' limit 1`)
  if (!inv) throw new Error("No hay factura pendiente sin abonos para probar")
  const total = Number(inv.total)
  const first = Math.round(total * 0.4 * 100) / 100
  const rest = Math.round((total - first) * 100) / 100
  const fmt = (n) => n.toFixed(2)
  console.log(`  Factura de prueba ${inv.invoice_number}, total ${fmt(total)}`)

  const insert = (amount, num, invoiceId = inv.id) =>
    q(`insert into payments (agency_id, invoice_id, client_id, payment_number, payment_date, amount, currency_id, payment_method, status)
       values ($1, $2, $3, $4, '2026-11-15', $5, $6, 'transfer', 'completed') returning id`,
      [inv.agency_id, invoiceId, inv.client_id, num, amount, inv.currency_id])

  let ok = true
  const [p1] = await insert(first, "PREVIEW-1")
  ok &= check("Abono 1 (40%) deja la factura parcial", await invoiceState(inv.id),
    { status: "partial", paid: fmt(first), balance: fmt(rest) })
  ok &= await expectError("Abono mayor al saldo", () => insert(rest + 1, "PREVIEW-X"))
  ok &= await expectError("Abono en 0", () => insert(0, "PREVIEW-0"))
  ok &= await expectError("Editar abono 1 para que exceda el total", () =>
    q(`update payments set amount = $1 where id = $2`, [total + 1, p1.id]))
  const [p2] = await insert(rest, "PREVIEW-2")
  ok &= check("Abono 2 (resto) cierra la factura", await invoiceState(inv.id),
    { status: "paid", paid: fmt(total), balance: "0.00" })
  await q(`update payments set amount = $1 where id = $2`, [rest - 10, p2.id])
  ok &= check("Editar abono 2 a 10 menos la reabre", await invoiceState(inv.id),
    { status: "partial", balance: "10.00" })
  await q(`delete from payments where id = $1`, [p2.id])
  ok &= check("Borrar abono 2 deja solo el abono 1", await invoiceState(inv.id),
    { status: "partial", paid: fmt(first), balance: fmt(rest) })
  await q(`delete from payments where id = $1`, [p1.id])
  ok &= check("Borrar abono 1 la regresa a pendiente", await invoiceState(inv.id),
    { status: "pending", paid: "0.00", balance: fmt(total) })
  if (cancelled) {
    ok &= await expectError("Abono en factura cancelada", () => insert(1, "PREVIEW-C", cancelled.id))
  }
  return Boolean(ok)
}

const ensureBackupTable = () =>
  client.query(`
    create schema if not exists fix_backup;
    create table if not exists ${BACKUP_TABLE} (
      id serial primary key,
      invoices_before jsonb not null,
      invoices_after jsonb not null,
      backup_file text,
      applied_by uuid not null,
      applied_at timestamptz not null default now(),
      reverted_by uuid,
      reverted_at timestamptz
    );
    revoke all on schema fix_backup from anon, authenticated;
    revoke all on all tables in schema fix_backup from anon, authenticated;`)

const audit = (user, invoice, action, oldValues, newValues) =>
  q(`insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
     values ($1, $2, $3, $4, 'invoice', $5, $6, $7, $8)`,
    [invoice.agency_id, user.id, user.email, action, invoice.id, invoice.invoice_number, oldValues, newValues])

try {
  await client.query("begin")

  if (REVERT) {
    const user = await resolveUser()
    const file = opt("backup")
    const [row] = await q(`select * from ${BACKUP_TABLE} where reverted_at is null order by id desc limit 1 for update`)
    const invoices = file ? JSON.parse(fs.readFileSync(file, "utf8")).invoices : row?.invoices_before
    if (!invoices) throw new Error("No hay respaldo sin revertir; pasa --backup=<archivo>")
    await client.query(`
      drop trigger if exists trg_payment_validate_balance on public.payments;
      drop trigger if exists trg_payment_recalc_invoice on public.payments;
      drop function if exists public.trg_payment_validate_balance();
      drop function if exists public.trg_payment_recalc_invoice();
      drop function if exists public.invoice_recalc_payment_totals(uuid);`)
    for (const r of invoices) {
      await q(`update invoices set status = $2, paid_amount = $3, balance_due = $4, payment_date = $5, updated_at = now() where id = $1`,
        [r.id, r.status, r.paid, r.balance, r.payment_date])
      await audit(user, r, "update", null, { reason: "Revertir recálculo de pagos parciales", restored: r })
    }
    if (row) await q(`update ${BACKUP_TABLE} set reverted_by = $2, reverted_at = now() where id = $1`, [row.id, user.id])
    await client.query("commit")
    console.log(`Revertido por ${user.email}: triggers eliminados y ${invoices.length} facturas restauradas.`)
    process.exit(0)
  }

  const user = APPLY ? await resolveUser() : null
  const before = await snapshot()
  await client.query(SQL)
  const after = await snapshot()
  const diff = diffSnapshots(before, after)
  printDiff(diff)
  const grantsOk = await checkGrants()

  if (!APPLY) {
    const ok = (await runTests()) && grantsOk
    await client.query("rollback")
    console.log(`\nVista previa terminada${ok ? "" : " CON FALLAS"}. No se guardó nada.`)
    process.exit(ok ? 0 : 1)
  }

  if (!grantsOk) throw new Error("anon o authenticated pueden ejecutar las funciones")
  const changed = diff.map(({ b }) => b.invoice_number).sort()
  if (changed.join(",") !== [...EXPECTED_CHANGES].sort().join(",")) {
    throw new Error(`Cambian facturas distintas a las esperadas: ${changed.join(", ") || "ninguna"}`)
  }

  const invoicesBefore = diff.map(({ b }) => b)
  const invoicesAfter = diff.map(({ a }) => a)
  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  const file = path.join(BACKUP_DIR, `invoice_partial_payments_${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  fs.writeFileSync(file, JSON.stringify({ by: user.email, at: new Date().toISOString(), invoices: invoicesBefore }, null, 2))

  await ensureBackupTable()
  const [open] = await q(`select id from ${BACKUP_TABLE} where reverted_at is null`)
  if (open) throw new Error(`Ya hay una aplicación sin revertir (respaldo ${open.id})`)
  const [bk] = await q(
    `insert into ${BACKUP_TABLE} (invoices_before, invoices_after, backup_file, applied_by) values ($1, $2, $3, $4) returning id`,
    [JSON.stringify(invoicesBefore), JSON.stringify(invoicesAfter), file, user.id])
  for (const { b, a } of diff) {
    await audit(user, b, "update", b, { ...a, reason: "Recálculo de saldo con sus abonos (pagos parciales)" })
  }
  await client.query("commit")
  console.log(`\nAplicado por ${user.email}. Respaldo: ${BACKUP_TABLE} id ${bk.id} y ${file}`)
} catch (e) {
  await client.query("rollback").catch(() => {})
  console.error("Error, no se guardó nada:", e.message)
  process.exitCode = 1
} finally {
  await client.end()
}
