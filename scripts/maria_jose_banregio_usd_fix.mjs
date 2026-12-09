// María José Debourg, 2nda Quincena Octubre 2026: mover su pago de BANREGIO pesos (MXN 8,652.00, 05/11)
// a BANREGIO USD (USD 452.98, 03/11, TC 19.10).
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/maria_jose_banregio_usd_fix.mjs
//   Aplicar:   ... --apply --by=correo@agencia.com
//   Revertir:  ... --revert --by=correo@agencia.com [--backup=/vercel/share/backups/<archivo>.json]
// Respaldo en fix_backup.maria_jose_banregio_usd y en /vercel/share/backups/, registro en audit_logs.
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

const MOVEMENT_ID = "6f67863c-0c58-4ddd-acd9-f197639e78b0"
const PERIOD_ID = "a2227b44-3c92-40d3-a81d-b575ba594c07"
const STAFF_ID = "fe37ea17-ee2b-4d1a-bedf-23bd3d627c5f"
const PESOS_ACCOUNT = "b4c594e8-e079-4439-bdcf-938a67da537c"
const USD_ACCOUNT = "95322181-0628-4621-9d5e-41d670782a79"
const USD_AMOUNT = 452.98
const RATE = 19.1
const NET_MXN = 8652
const NEW_DATE = "2026-11-03"
const NEW_REFERENCE = "Orden de Pago _UKubSwLlW3-01"
const BACKUP_DIR = "/vercel/share/backups"
const BACKUP_TABLE = "fix_backup.maria_jose_banregio_usd"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows

const balances = () =>
  q(
    `select ba.bank_name, cu.code currency,
            (select count(*)::int from bank_movements bm where bm.bank_account_id = ba.id) movimientos,
            v.balance::numeric(14,2) saldo_a4r,
            (select sum(v2.balance)::numeric(14,2)
               from bank_account_balances v2 join bank_accounts b2 on b2.id = v2.bank_account_id
              where b2.account_number = ba.account_number and b2.currency_id = ba.currency_id) saldo_todas_las_agencias
       from bank_accounts ba
       join currencies cu on cu.id = ba.currency_id
       join bank_account_balances v on v.bank_account_id = ba.id
      where ba.id in ($1, $2)
      order by ba.bank_name`,
    [PESOS_ACCOUNT, USD_ACCOUNT],
  )

const payrollCheck = () =>
  q(
    `select pp.total_net::numeric(14,2) total_neto_nomina,
            (select sum((it->>'net_pay')::numeric)::numeric(14,2)
               from bank_movements bm, jsonb_array_elements(bm.breakdown->'items') it
              where bm.source_type = 'payroll_period' and bm.source_id = pp.id) suma_desglose_neto,
            (select sum((it->>'net_pay')::numeric)::numeric(14,2)
               from bank_movements bm, jsonb_array_elements(bm.breakdown->'items') it
              where bm.source_type = 'payroll_period' and bm.source_id = pp.id and it->>'staff_id' = $2) neto_maria_jose,
            (select count(*)::int
               from bank_movements bm, jsonb_array_elements(bm.breakdown->'items') it
              where bm.source_type = 'payroll_period' and bm.source_id = pp.id and it->>'staff_id' = $2) veces_maria_jose
       from payroll_periods pp where pp.id = $1`,
    [PERIOD_ID, STAFF_ID],
  )

const periodSums = () =>
  q(
    `select ba.bank_name, count(*)::int movimientos, sum(bm.amount)::numeric(14,2) total
       from bank_movements bm join bank_accounts ba on ba.id = bm.bank_account_id
      where bm.source_type = 'payroll_period' and bm.source_id = $1
      group by ba.bank_name order by ba.bank_name`,
    [PERIOD_ID],
  )

const movement = async () => (await q(`select * from bank_movements where id = $1`, [MOVEMENT_ID]))[0]

const show = (title, rows) => {
  console.log(`\n${title}`)
  console.table(rows)
}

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

const audit = (user, mov, action, oldValues, newValues) =>
  q(
    `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
     values ($1, $2, $3, $4, 'bank_movement', $5, $6, $7, $8)`,
    [mov.agency_id, user.id, user.email, action, mov.id, "Nómina 2nda Quincena Octubre 2026 · María José Debourg", oldValues, newValues],
  )

const assertExpectedBefore = (mov) => {
  const items = mov?.breakdown?.items ?? []
  const problems = []
  if (!mov) problems.push("el movimiento no existe")
  else {
    if (mov.bank_account_id !== PESOS_ACCOUNT) problems.push(`banco actual ${mov.bank_account_id}, se esperaba BANREGIO pesos`)
    if (Number(mov.amount) !== NET_MXN) problems.push(`monto actual ${mov.amount}, se esperaba ${NET_MXN}`)
    if (mov.source_id !== PERIOD_ID) problems.push("no pertenece a la 2nda Quincena Octubre 2026")
    if (items.length !== 1 || items[0].staff_id !== STAFF_ID) problems.push("el desglose no es solo de María José")
  }
  if (problems.length) throw new Error(`El movimiento no está como se esperaba: ${problems.join("; ")}`)
}

const applyChange = async (mov) => {
  const item = mov.breakdown.items[0]
  const breakdown = {
    ...mov.breakdown,
    bank_code: "USD",
    items: [{ name: item.name, rate: RATE, amount: USD_AMOUNT, net_pay: NET_MXN, pay_code: "USD", staff_id: STAFF_ID }],
  }
  await q(
    `update bank_movements
        set bank_account_id = $2, amount = $3, movement_date = $4, description = $5, breakdown = $6, reference = $7
      where id = $1`,
    [MOVEMENT_ID, USD_ACCOUNT, USD_AMOUNT, NEW_DATE, "Pago de nómina 2nda Quincena Octubre 2026 · BANREGIO USD", breakdown, NEW_REFERENCE],
  )
  return movement()
}

const summarize = (m) => ({
  banco: m.bank_account_id === USD_ACCOUNT ? "BANREGIO USD" : m.bank_account_id === PESOS_ACCOUNT ? "BANREGIO pesos" : m.bank_account_id,
  monto: m.amount,
  fecha: m.movement_date.toISOString().slice(0, 10),
  referencia: m.reference,
  descripcion: m.description,
  desglose: JSON.stringify(m.breakdown.items),
})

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
    await q(
      `update bank_movements set bank_account_id = $2, amount = $3, movement_date = $4, description = $5, breakdown = $6, reference = $7 where id = $1`,
      [MOVEMENT_ID, before.bank_account_id, before.amount, before.movement_date.slice(0, 10), before.description, before.breakdown, before.reference],
    )
    await q(`update ${BACKUP_TABLE} set reverted_by = $1, reverted_at = now() where reverted_at is null`, [user.id])
    await audit(user, current, "update", current, before)
    await client.query("commit")
    show("Revertido. Movimiento ahora", [summarize(await movement())])
    show("Saldos", await balances())
  } else {
    const user = MODE === "apply" ? await findUser(args.by) : null
    const before = await movement()
    assertExpectedBefore(before)

    const exchanged = Math.round(USD_AMOUNT * RATE * 100) / 100
    console.log(`Cuadre: USD ${USD_AMOUNT} × ${RATE} = MXN ${exchanged.toFixed(2)} (nómina neta MXN ${NET_MXN.toFixed(2)}, diferencia ${(exchanged - NET_MXN).toFixed(2)})`)

    const balancesBefore = await balances()
    const periodBefore = await periodSums()

    await client.query("begin")
    const after = await applyChange(before)
    const balancesAfter = await balances()
    const periodAfter = await periodSums()

    show("Movimiento ANTES", [summarize(before)])
    show("Movimiento DESPUÉS", [summarize(after)])
    show("Saldos ANTES", balancesBefore)
    show("Saldos DESPUÉS", balancesAfter)
    show("Nómina 2nda Quincena Octubre por banco ANTES", periodBefore)
    show("Nómina 2nda Quincena Octubre por banco DESPUÉS", periodAfter)

    const [check] = await payrollCheck()
    show("Cuadre del desglose de nómina (DESPUÉS)", [check])
    if (
      Number(check.suma_desglose_neto) !== Number(check.total_neto_nomina) ||
      Number(check.neto_maria_jose) !== NET_MXN ||
      check.veces_maria_jose !== 1
    ) {
      throw new Error("El desglose de la nómina no cuadra después del cambio; no se guardó nada")
    }

    if (MODE === "preview") {
      await client.query("rollback")
      console.log("\nVista previa: todo se revirtió, no se guardó nada.")
    } else {
      await ensureBackupTable()
      await q(`insert into ${BACKUP_TABLE} (movement_before, movement_after, applied_by) values ($1, $2, $3)`, [before, after, user.id])
      await audit(user, before, "update", before, after)
      fs.mkdirSync(BACKUP_DIR, { recursive: true })
      const file = path.join(BACKUP_DIR, `maria_jose_banregio_usd_${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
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
