// Miguel Sisco, 2da Quincena Noviembre 2026: mover su pago de MXN 7,000.00 (02/12) de Paypal a BANREGIO pesos,
// su banco de nómina actual y el que usaron todas sus nóminas desde julio. Monto, fecha y desglose no cambian.
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/miguel_sisco_banregio_fix.mjs
//   Aplicar:   ... --apply --by=correo@agencia.com
//   Revertir:  ... --revert --by=correo@agencia.com [--backup=/vercel/share/backups/<archivo>.json]
// Respaldo en fix_backup.miguel_sisco_banregio y en /vercel/share/backups/, registro en audit_logs.
import fs from "node:fs"
import path from "node:path"
import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"

const MOVEMENT_ID = "38bdb102-df48-4dd6-b55f-ba335737fa45"
const STAFF_PAYMENT_ID = "10c33541-e8e3-4c0a-bbff-2e091505d352"
const PERIOD_ID = "308dee8d-08e3-470e-b5a6-462ef97edd1f"
const STAFF_ID = "254e5c60-88ad-4ba4-bb7a-7ee591339930"
const AGENCY_ID = "aba32668-2ef8-4233-b89c-2f02f84659c2"
const PAYPAL_ACCOUNT = "f392bd25-0b99-44d3-9bb0-f3bcf11a9254"
const PESOS_ACCOUNT = "b4c594e8-e079-4439-bdcf-938a67da537c"
const AMOUNT = 7000
const BACKUP_DIR = "/vercel/share/backups"
const BACKUP_TABLE = "fix_backup.miguel_sisco_banregio"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows

const accountName = (id) => (id === PAYPAL_ACCOUNT ? "Paypal" : id === PESOS_ACCOUNT ? "BANREGIO pesos" : id)

const balances = () =>
  q(
    `select ba.bank_name, cu.code currency,
            (select count(*)::int from bank_movements bm where bm.bank_account_id = ba.id) movimientos,
            v.balance::numeric(14,2) saldo
       from bank_accounts ba
       join currencies cu on cu.id = ba.currency_id
       join bank_account_balances v on v.bank_account_id = ba.id
      where ba.id in ($1, $2)
      order by ba.bank_name`,
    [PAYPAL_ACCOUNT, PESOS_ACCOUNT],
  )

const periodSums = () =>
  q(
    `select ba.bank_name, count(*)::int movimientos, sum(bm.amount)::numeric(14,2) total
       from payroll_staff_payments ps
       join bank_movements bm on bm.id = ps.bank_movement_id
       join bank_accounts ba on ba.id = bm.bank_account_id
      where ps.period_id = $1
      group by ba.bank_name order by ba.bank_name`,
    [PERIOD_ID],
  )

const movement = async () => (await q(`select * from bank_movements where id = $1`, [MOVEMENT_ID]))[0]

const show = (title, rows) => {
  console.log(`\n${title}`)
  console.table(rows)
}

const summarize = (m) => ({
  banco: accountName(m.bank_account_id),
  monto: m.amount,
  fecha: m.movement_date.toISOString().slice(0, 10),
  referencia: m.reference,
  descripcion: m.description,
})

const ensureBackupTable = () =>
  client.query(`
    create schema if not exists fix_backup;
    create table if not exists ${BACKUP_TABLE} (
      id serial primary key,
      movement_before jsonb not null,
      movement_after jsonb not null,
      applied_by uuid not null,
      applied_at timestamptz not null default now(),
      reverted_by uuid,
      reverted_at timestamptz
    );
    revoke all on schema fix_backup from anon, authenticated;
    revoke all on all tables in schema fix_backup from anon, authenticated;`)

const findUser = async (email) => {
  if (!email || email === true) throw new Error("Falta --by=correo")
  const [user] = await q(`select id, email from auth.users where lower(email) = lower($1)`, [email])
  if (!user) throw new Error(`No existe el usuario ${email}`)
  return user
}

const audit = (user, mov, oldValues, newValues) =>
  q(
    `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
     values ($1, $2, $3, 'update', 'bank_movement', $4, $5, $6, $7)`,
    [mov.agency_id, user.id, user.email, mov.id, "Nómina 2da Quincena Noviembre 2026 · Miguel Sisco", oldValues, newValues],
  )

const assertExpectedBefore = async (mov) => {
  const problems = []
  if (!mov) problems.push("el movimiento no existe")
  else {
    if (mov.bank_account_id !== PAYPAL_ACCOUNT) problems.push(`banco actual ${accountName(mov.bank_account_id)}, se esperaba Paypal`)
    if (Number(mov.amount) !== AMOUNT) problems.push(`monto actual ${mov.amount}, se esperaba ${AMOUNT}`)
    if (mov.agency_id !== AGENCY_ID) problems.push("la agencia no coincide")
    if (mov.staff_id !== STAFF_ID) problems.push("no es de Miguel Sisco")
    if (mov.source_type !== "payroll_staff_payment" || mov.source_id !== STAFF_PAYMENT_ID) problems.push("no es su pago de la 2da Quincena Noviembre 2026")
  }
  const [payment] = await q(`select period_id, bank_movement_id, cancelled_at from payroll_staff_payments where id = $1`, [STAFF_PAYMENT_ID])
  if (!payment || payment.period_id !== PERIOD_ID || payment.bank_movement_id !== MOVEMENT_ID) problems.push("el pago de nómina no apunta a este movimiento")
  if (payment?.cancelled_at) problems.push("el pago de nómina está cancelado")
  const [staff] = await q(`select payroll_bank_name from staff where id = $1`, [STAFF_ID])
  if (staff?.payroll_bank_name?.trim() !== "BANREGIO pesos") problems.push(`su banco de nómina hoy es ${staff?.payroll_bank_name}, no BANREGIO pesos`)
  const [pesos] = await q(`select agency_id, is_active from bank_accounts where id = $1`, [PESOS_ACCOUNT])
  if (!pesos || pesos.agency_id !== AGENCY_ID || !pesos.is_active) problems.push("la cuenta BANREGIO pesos no está activa en la misma agencia")
  if (problems.length) throw new Error(`El movimiento no está como se esperaba: ${problems.join("; ")}`)
}

await client.connect()
try {
  if (MODE === "revert") {
    const user = await findUser(args.by)
    let before
    if (typeof args.backup === "string") before = JSON.parse(fs.readFileSync(args.backup, "utf8")).movement_before
    else {
      const [row] = await q(`select movement_before from ${BACKUP_TABLE} where reverted_at is null order by id desc limit 1`)
      if (!row) throw new Error("No hay respaldo pendiente de revertir")
      before = row.movement_before
    }
    await client.query("begin")
    const current = await movement()
    if (current.bank_account_id !== PESOS_ACCOUNT) throw new Error(`El movimiento está en ${accountName(current.bank_account_id)}, no en BANREGIO pesos; no se revierte`)
    await q(`update bank_movements set bank_account_id = $2 where id = $1`, [MOVEMENT_ID, before.bank_account_id])
    await q(`update ${BACKUP_TABLE} set reverted_by = $1, reverted_at = now() where reverted_at is null`, [user.id])
    await audit(user, current, current, await movement())
    await client.query("commit")
    show("Revertido. Movimiento ahora", [summarize(await movement())])
    show("Saldos", await balances())
  } else {
    const user = MODE === "apply" ? await findUser(args.by) : null
    const before = await movement()
    await assertExpectedBefore(before)

    const balancesBefore = await balances()
    const periodBefore = await periodSums()

    await client.query("begin")
    await q(`update bank_movements set bank_account_id = $2 where id = $1`, [MOVEMENT_ID, PESOS_ACCOUNT])
    const after = await movement()
    const balancesAfter = await balances()
    const periodAfter = await periodSums()

    show("Movimiento ANTES", [summarize(before)])
    show("Movimiento DESPUÉS", [summarize(after)])
    show("Saldos ANTES", balancesBefore)
    show("Saldos DESPUÉS", balancesAfter)
    show("2da Quincena Noviembre por banco ANTES", periodBefore)
    show("2da Quincena Noviembre por banco DESPUÉS", periodAfter)

    const delta = (rows, id) => Number(rows.find((r) => r.bank_name.trim() === accountName(id))?.saldo ?? 0)
    const paypalDelta = delta(balancesAfter, PAYPAL_ACCOUNT) - delta(balancesBefore, PAYPAL_ACCOUNT)
    const pesosDelta = delta(balancesAfter, PESOS_ACCOUNT) - delta(balancesBefore, PESOS_ACCOUNT)
    console.log(`\nCambio de saldo: Paypal ${paypalDelta >= 0 ? "+" : ""}${paypalDelta.toFixed(2)}, BANREGIO pesos ${pesosDelta >= 0 ? "+" : ""}${pesosDelta.toFixed(2)}`)
    if (Math.abs(paypalDelta - AMOUNT) > 0.001 || Math.abs(pesosDelta + AMOUNT) > 0.001) {
      throw new Error("Los saldos no se movieron exactamente 7,000; no se guardó nada")
    }

    if (MODE === "preview") {
      await client.query("rollback")
      console.log("\nVista previa: todo se revirtió, no se guardó nada.")
    } else {
      await ensureBackupTable()
      await q(`insert into ${BACKUP_TABLE} (movement_before, movement_after, applied_by) values ($1, $2, $3)`, [before, after, user.id])
      await audit(user, before, before, after)
      fs.mkdirSync(BACKUP_DIR, { recursive: true })
      const file = path.join(BACKUP_DIR, `miguel_sisco_banregio_${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
      fs.writeFileSync(file, JSON.stringify({ movement_before: before, movement_after: after }, null, 2))
      await client.query("commit")
      console.log(`\nAplicado. Respaldo: ${BACKUP_TABLE} y ${file}`)
    }
  }
} catch (error) {
  await client.query("rollback").catch(() => {})
  console.error("Error:", error.message)
  process.exitCode = 1
} finally {
  await client.end()
}
