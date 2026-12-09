// Quita el movimiento bancario huérfano de GAS-2026-00062 (BANREGIO pesos, A4R,
// salida 2,202.78 al 05/08/2026). El gasto se borró al regenerar PCT-2026-00025
// (IngeSaenz, Meta Ads) y su salida real quedó registrada con GAS-2026-00169
// (07/09/2026). Este movimiento duplica esa salida.
//
// Respaldo en fix_backup.bank_movement_orphan_gas62 y registro en audit_logs.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/bank_movement_orphan_gas62_remove.mjs
//     (vista previa: borra dentro de una transacción y la revierte)
//   ... --apply --by=correo@dominio
//   ... --revert --by=correo@dominio --reason="..."
import pg from "pg"

const MOVEMENT_ID = "8643c5f0-9f78-4698-baaa-e68cc66c8370"
const DELETED_EXPENSE_ID = "1c0539ec-704e-4ab9-9408-fecea0b3aa91"
const EXPECTED = { reference: "GAS-2026-00062", amount: "2202.78", movement_type: "salida", source_type: "expense" }
const REPLACEMENT_EXPENSE = "GAS-2026-00169"
const PCT = "PCT-2026-00025"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const mode = args.apply ? "apply" : args.revert ? "revert" : "preview"

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})

const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

async function resolveUser() {
  const email = args.by
  if (!email || email === true) throw new Error("Falta --by=correo de quien autoriza")
  const { rows } = await c.query("select id, email from auth.users where lower(email) = lower($1)", [email])
  if (!rows.length) throw new Error(`No existe el usuario ${email}`)
  return rows[0]
}

async function accountSnapshot(accountId) {
  const { rows } = await c.query(
    `select ba.bank_name, ba.current_balance,
       (select count(*) from bank_movements where bank_account_id = ba.id) movements,
       (select coalesce(sum(case when movement_type = 'entrada' then amount else -amount end), 0) from bank_movements where bank_account_id = ba.id) net
     from bank_accounts ba where ba.id = $1`,
    [accountId],
  )
  return rows[0]
}

async function checkPreconditions() {
  const { rows: mv } = await c.query("select * from bank_movements where id = $1 for update", [MOVEMENT_ID])
  if (!mv.length) throw new Error("El movimiento ya no existe (¿ya se aplicó?)")
  const m = mv[0]
  for (const [k, v] of Object.entries(EXPECTED)) {
    if (String(m[k]) !== v) throw new Error(`El movimiento cambió: ${k} = ${m[k]}, se esperaba ${v}`)
  }
  if (m.source_id !== DELETED_EXPENSE_ID) throw new Error("El movimiento apunta a otro gasto")
  const { rows: exp } = await c.query("select 1 from expenses where id = $1", [DELETED_EXPENSE_ID])
  if (exp.length) throw new Error("El gasto origen existe; el movimiento ya no es huérfano")

  const { rows: rep } = await c.query(
    `select e.id, e.expense_number, e.total_amount, e.status, e.payment_date::date::text pd, tp.payment_number,
       (select count(*) from bank_movements bm where bm.source_type = 'expense' and bm.source_id = e.id) moves
     from expenses e join third_party_payments tp on tp.id = e.third_party_payment_id
     where e.expense_number = $1 and e.agency_id = $2`,
    [REPLACEMENT_EXPENSE, m.agency_id],
  )
  const r = rep[0]
  if (!r || r.payment_number !== PCT || Number(r.total_amount) !== Number(m.amount) || r.status !== "paid" || Number(r.moves) !== 1) {
    throw new Error(`${REPLACEMENT_EXPENSE} ya no cubre la salida de ${PCT}: ${JSON.stringify(r)}`)
  }
  return { m, r }
}

async function ensureBackupTable() {
  await c.query(`
    create schema if not exists fix_backup;
    create table if not exists fix_backup.bank_movement_orphan_gas62 (
      id serial primary key,
      movement jsonb not null,
      applied_by uuid not null,
      applied_at timestamptz not null default now(),
      reverted_by uuid,
      reverted_at timestamptz,
      revert_reason text
    );
    revoke all on schema fix_backup from anon, authenticated;
    revoke all on all tables in schema fix_backup from anon, authenticated;
  `)
}

async function preview() {
  await c.query("begin")
  try {
    const { m, r } = await checkPreconditions()
    const before = await accountSnapshot(m.bank_account_id)
    console.log("MOVIMIENTO A QUITAR")
    console.log(`  ${m.reference} · ${m.description}`)
    console.log(`  ${before.bank_name} · ${m.movement_type} ${fmt(m.amount)} · ${m.movement_date.toISOString().slice(0, 10)} · creado ${m.created_at.toISOString()}`)
    console.log(`  Gasto origen ${DELETED_EXPENSE_ID}: no existe`)
    console.log("SALIDA QUE SE CONSERVA")
    console.log(`  ${r.expense_number} · ${r.payment_number} · ${fmt(r.total_amount)} · pagado ${r.pd} · 1 movimiento`)
    await c.query("delete from bank_movements where id = $1", [MOVEMENT_ID])
    const after = await accountSnapshot(m.bank_account_id)
    console.log("CUENTA (antes → después)")
    console.log(`  Movimientos: ${before.movements} → ${after.movements}`)
    console.log(`  Neto de movimientos: ${fmt(before.net)} → ${fmt(after.net)}`)
    console.log(`  current_balance guardado: ${fmt(before.current_balance)} → ${fmt(after.current_balance)}`)
  } finally {
    await c.query("rollback")
  }
  console.log("Vista previa: no se cambió nada.")
}

async function apply() {
  const user = await resolveUser()
  await c.query("begin")
  try {
    await ensureBackupTable()
    const { rows: open } = await c.query("select 1 from fix_backup.bank_movement_orphan_gas62 where reverted_at is null")
    if (open.length) throw new Error("Ya hay una aplicación sin revertir")
    const { m } = await checkPreconditions()
    const before = await accountSnapshot(m.bank_account_id)
    await c.query("insert into fix_backup.bank_movement_orphan_gas62 (movement, applied_by) values ($1, $2)", [m, user.id])
    await c.query("delete from bank_movements where id = $1", [MOVEMENT_ID])
    await c.query(
      `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
       values ($1, $2, $3, 'delete', 'bank_movement', $4, $5, $6, $7)`,
      [m.agency_id, user.id, user.email, MOVEMENT_ID, `${m.reference} · ${before.bank_name} (huérfano)`, m,
        { reason: `Gasto borrado al regenerar ${PCT}; la salida real es ${REPLACEMENT_EXPENSE}` }],
    )
    const after = await accountSnapshot(m.bank_account_id)
    await c.query("commit")
    console.log(`Aplicado. ${before.bank_name}: movimientos ${before.movements} → ${after.movements}, neto ${fmt(before.net)} → ${fmt(after.net)}, current_balance ${fmt(before.current_balance)} → ${fmt(after.current_balance)}`)
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

async function revert() {
  const user = await resolveUser()
  const reason = args.reason
  if (!reason || reason === true) throw new Error('Falta --reason="..."')
  await c.query("begin")
  try {
    const { rows } = await c.query(
      "select * from fix_backup.bank_movement_orphan_gas62 where reverted_at is null order by id desc limit 1 for update",
    )
    if (!rows.length) throw new Error("No hay aplicación pendiente de revertir")
    const b = rows[0]
    const { rows: exists } = await c.query("select 1 from bank_movements where id = $1", [MOVEMENT_ID])
    if (exists.length) throw new Error("El movimiento ya existe; no se reinserta")
    await c.query(
      `insert into bank_movements select * from jsonb_populate_record(null::bank_movements, $1::jsonb)`,
      [b.movement],
    )
    await c.query(
      "update fix_backup.bank_movement_orphan_gas62 set reverted_by = $2, reverted_at = now(), revert_reason = $3 where id = $1",
      [b.id, user.id, reason],
    )
    await c.query(
      `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
       values ($1, $2, $3, 'restore', 'bank_movement', $4, $5, null, $6)`,
      [b.movement.agency_id, user.id, user.email, MOVEMENT_ID, `${b.movement.reference} (reversión)`, { ...b.movement, revert_reason: reason }],
    )
    await c.query("commit")
    console.log("Revertido: el movimiento se restauró con su id original.")
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

await c.connect()
try {
  if (mode === "apply") await apply()
  else if (mode === "revert") await revert()
  else await preview()
} finally {
  await c.end()
}
