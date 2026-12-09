// Pagos parciales: vista previa, aplicación y reversión del SQL scripts/invoice_partial_payments.sql
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/invoice_partial_payments_preview.mjs
//   Aplicar:   ... --apply --by=correo@agencia.com
//   Revertir:  ... --revert --backup=/vercel/share/backups/<archivo>.json --by=correo@agencia.com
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

const SQL = fs.readFileSync(new URL("./invoice_partial_payments.sql", import.meta.url), "utf8")
const BACKUP_DIR = "/vercel/share/backups"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
await client.connect()
const q = async (sql, params) => (await client.query(sql, params)).rows

const snapshot = async () =>
  q(`select id, invoice_number, status, total_amount::text total, paid_amount::text paid,
            balance_due::text balance, payment_date from invoices order by invoice_number`)

const diffSnapshots = (before, after) => {
  const byId = new Map(after.map((r) => [r.id, r]))
  return before
    .map((b) => ({ b, a: byId.get(b.id) }))
    .filter(({ b, a }) => a && ["status", "paid", "balance"].some((k) => b[k] !== a[k]) ||
      String(b.payment_date) !== String(a.payment_date))
}

const printDiff = (diff) => {
  console.log(`\nFacturas que cambian al recalcular: ${diff.length}`)
  console.table(diff.map(({ b, a }) => ({
    factura: b.invoice_number,
    total: b.total,
    estado: `${b.status} -> ${a.status}`,
    pagado: `${b.paid} -> ${a.paid}`,
    saldo: `${b.balance} -> ${a.balance}`,
    fecha_pago: `${b.payment_date?.toISOString?.().slice(0, 10) ?? "-"} -> ${a.payment_date?.toISOString?.().slice(0, 10) ?? "-"}`,
  })))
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

try {
  await client.query("begin")

  if (REVERT) {
    const file = opt("backup")
    if (!file) throw new Error("Falta --backup=<archivo>")
    const backup = JSON.parse(fs.readFileSync(file, "utf8"))
    await client.query(`
      drop trigger if exists trg_payment_validate_balance on public.payments;
      drop trigger if exists trg_payment_recalc_invoice on public.payments;
      drop function if exists public.trg_payment_validate_balance();
      drop function if exists public.trg_payment_recalc_invoice();
      drop function if exists public.invoice_recalc_payment_totals(uuid);`)
    for (const r of backup.invoices) {
      await q(`update invoices set status = $2, paid_amount = $3, balance_due = $4, payment_date = $5, updated_at = now() where id = $1`,
        [r.id, r.status, r.paid, r.balance, r.payment_date])
    }
    await client.query("commit")
    console.log(`Revertido por ${BY}: triggers eliminados y ${backup.invoices.length} facturas restauradas.`)
    process.exit(0)
  }

  const before = await snapshot()
  await client.query(SQL)
  const after = await snapshot()
  const diff = diffSnapshots(before, after)
  printDiff(diff)

  if (!APPLY) {
    const ok = await runTests()
    await client.query("rollback")
    console.log(`\nVista previa terminada${ok ? "" : " CON FALLAS"}. No se guardó nada.`)
    process.exit(ok ? 0 : 1)
  }

  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  const file = path.join(BACKUP_DIR, `invoice_partial_payments_${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  fs.writeFileSync(file, JSON.stringify({ by: BY, at: new Date().toISOString(), invoices: diff.map(({ b }) => b) }, null, 2))
  await client.query("commit")
  console.log(`\nAplicado por ${BY}. Respaldo de las facturas cambiadas: ${file}`)
} catch (e) {
  await client.query("rollback").catch(() => {})
  console.error("Error, no se guardó nada:", e.message)
  process.exitCode = 1
} finally {
  await client.end()
}
