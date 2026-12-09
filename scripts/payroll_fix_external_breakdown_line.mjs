// Corrige la pérdida de líneas externas (staff_id nulo) al separar a un colaborador.
//
// Causa: en payroll_correct_staff_date, el resto del desglose se filtraba con
// `x->>'staff_id' <> p_staff`. Para una línea sin colaborador eso da NULL y la
// línea se descarta, aunque su monto se queda en el movimiento agrupado.
// El 08/12 al separar a Enrique Guzmán en la 1ra Quincena Agosto 2026 se perdió
// la línea de Esther Edith Garcia Muñoz (2,500.00): el movimiento quedó en 95,989.00
// y su desglose en 93,489.00, lo que bloquea cualquier otra corrección de fecha.
//
// Qué hace al aplicar (una sola transacción):
// - Reemplaza la función con el filtro `is distinct from` (no toca nada más de la función).
// - Regresa la línea de Esther al desglose del movimiento agrupado de BANREGIO pesos, con los
//   mismos datos que tenía en el respaldo de la reconstrucción. No cambia monto, fecha ni agencia.
// - Verifica que el desglose sume exactamente el monto del movimiento.
// - Respaldo en fix_backup.payroll_external_line_fix y registro en payroll_audit_log.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/payroll_fix_external_breakdown_line.mjs
//       Vista previa (solo lectura, por defecto).
//   ... --apply --by=correo@dominio
//   ... --revert --by=correo@dominio --reason="..."
//       Restaura la función y el desglose anteriores (si nadie cambió el movimiento después).

import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"
const REASON = "Se perdió la línea externa de Esther al separar a Enrique (filtro con NULL)"

const PERIOD_ID = "0e9c1167-ba26-4ff2-8c66-4ff33ba2a12c"
const MOV_ID = "0a938037-f221-400d-809e-373a2139c726"
const EXPECTED_AMOUNT = 95989.0
const BUGGY = "where x->>'staff_id' <> p_staff::text;"
const FIXED = "where (x->>'staff_id') is distinct from p_staff::text;"

const round2 = (n) => Math.round(Number(n) * 100) / 100
const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const sum = (items) => round2(items.reduce((s, i) => s + Number(i.amount || 0), 0))

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
await c.connect()

async function userIdFor(email) {
  if (!email || email === true) throw new Error("Falta --by=correo")
  const { rows } = await c.query("select id from users where lower(email) = lower($1) and is_active", [email])
  if (!rows.length) throw new Error(`Usuario activo no encontrado: ${email}`)
  return rows[0].id
}

async function loadState(lock = false) {
  const { rows: fn } = await c.query(
    "select pg_get_functiondef(p.oid) def from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'payroll_correct_staff_date'",
  )
  if (fn.length !== 1) throw new Error(`Se esperaba 1 función payroll_correct_staff_date, hay ${fn.length}`)
  const { rows: mv } = await c.query(
    `select id, amount, movement_date, agency_id, staff_id, source_id, breakdown from bank_movements where id = $1${lock ? " for update" : ""}`,
    [MOV_ID],
  )
  const { rows: bk } = await c.query("select movements_after from fix_backup.payroll_aug1_2026_rebuild where id = 1")
  const original = (bk[0]?.movements_after || []).find((m) => m.id === MOV_ID)
  const external = (original?.breakdown?.items || []).filter((i) => i.staff_id == null)
  return { fnDef: fn[0].def, mov: mv[0], external }
}

function plan({ fnDef, mov, external }) {
  const problems = []
  const hasBug = fnDef.includes(BUGGY)
  const alreadyFixed = fnDef.includes(FIXED)
  if (!hasBug && !alreadyFixed) problems.push("La función no tiene el filtro esperado: revisar a mano")
  if (!mov) problems.push("No se encontró el movimiento")
  else {
    if (mov.source_id !== PERIOD_ID || mov.staff_id) problems.push("El movimiento ya no es el agrupado de la 1ra de agosto")
    if (round2(mov.amount) !== EXPECTED_AMOUNT) problems.push(`El monto cambió: ${fmt(mov.amount)} (se esperaba ${fmt(EXPECTED_AMOUNT)})`)
  }
  if (external.length !== 1) problems.push(`Se esperaba 1 línea externa en el respaldo, hay ${external.length}`)
  const items = mov?.breakdown?.items || []
  if (items.some((i) => i.staff_id == null)) problems.push("El desglose ya tiene una línea externa")
  const newItems = [...items, ...external].sort((a, b) => String(a.name).localeCompare(String(b.name), "es"))
  if (mov && sum(newItems) !== round2(mov.amount)) problems.push(`Con la línea, el desglose suma ${fmt(sum(newItems))} y no ${fmt(mov.amount)}`)
  return { problems, hasBug, items, newItems }
}

try {
  if (MODE === "preview") {
    const st = await loadState()
    const p = plan(st)
    console.log("VISTA PREVIA (no cambia nada)\n")
    console.log(`Función payroll_correct_staff_date: ${p.hasBug ? "tiene el filtro con NULL -> se corrige" : "ya corregida"}`)
    console.log(`  antes:   ${BUGGY}\n  después: ${FIXED}\n`)
    console.log(`Movimiento BANREGIO pesos · 1ra Quincena Agosto 2026 · fecha ${new Date(st.mov.movement_date).toISOString().slice(0, 10)}`)
    console.log(`  monto: ${fmt(st.mov.amount)} (no cambia)`)
    console.log(`  desglose hoy: ${p.items.length} líneas, suma ${fmt(sum(p.items))}`)
    for (const e of st.external) console.log(`  + ${e.name}: ${fmt(e.amount)} [externa, no está en Personal]`)
    console.log(`  desglose después: ${p.newItems.length} líneas, suma ${fmt(sum(p.newItems))}`)
    console.log(p.problems.length ? `\nNO SE PUEDE APLICAR:\n - ${p.problems.join("\n - ")}` : "\nListo para aplicar.")
  } else if (MODE === "apply") {
    const userId = await userIdFor(args.by)
    await c.query("begin")
    await c.query(`create schema if not exists fix_backup;
      create table if not exists fix_backup.payroll_external_line_fix (
        id serial primary key, function_before text not null, movement_before jsonb not null,
        movement_after jsonb not null, applied_by uuid not null, applied_at timestamptz not null default now(),
        reverted_at timestamptz, reverted_by uuid)`)
    const { rows: open } = await c.query("select 1 from fix_backup.payroll_external_line_fix where reverted_at is null")
    if (open.length) throw new Error("Ya hay una corrección aplicada sin revertir")
    const st = await loadState(true)
    const p = plan(st)
    if (p.problems.length) throw new Error(p.problems.join("; "))

    if (p.hasBug) await c.query(st.fnDef.replace(BUGGY, FIXED))
    const { rows: chk } = await c.query("select pg_get_functiondef(p.oid) def from pg_proc p where proname = 'payroll_correct_staff_date'")
    if (!chk[0].def.includes(FIXED)) throw new Error("La función no quedó corregida")

    const newBreakdown = { ...st.mov.breakdown, items: p.newItems, external_line_restored_at: new Date().toISOString() }
    await c.query("update bank_movements set breakdown = $2 where id = $1", [MOV_ID, newBreakdown])
    const { rows: after } = await c.query("select * from bank_movements where id = $1", [MOV_ID])
    if (sum(after[0].breakdown.items) !== round2(after[0].amount)) throw new Error("El desglose no cuadra después de aplicar")

    const { rows: b } = await c.query(
      `insert into fix_backup.payroll_external_line_fix (function_before, movement_before, movement_after, applied_by)
       values ($1, $2, $3, $4) returning id`,
      [st.fnDef, st.mov, after[0], userId],
    )
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
      [
        PERIOD_ID,
        REASON,
        { kind: "external_breakdown_line_restored", movement_id: MOV_ID, breakdown_sum: sum(p.items) },
        { kind: "external_breakdown_line_restored", movement_id: MOV_ID, breakdown_sum: sum(p.newItems), backup_id: b[0].id, restored: st.external.map((e) => ({ name: e.name, amount: e.amount })) },
        userId,
      ],
    )
    await c.query("commit")
    console.log(`Aplicado (respaldo ${b[0].id}). Desglose: ${fmt(sum(p.newItems))} = movimiento ${fmt(after[0].amount)}`)
  } else {
    const userId = await userIdFor(args.by)
    const reason = String(args.reason || "").trim()
    if (!reason) throw new Error('Falta --reason="..."')
    await c.query("begin")
    const { rows } = await c.query(
      "select * from fix_backup.payroll_external_line_fix where reverted_at is null order by id desc limit 1 for update",
    )
    if (!rows.length) throw new Error("No hay corrección por revertir")
    const r = rows[0]
    const { rows: cur } = await c.query("select * from bank_movements where id = $1 for update", [MOV_ID])
    if (!cur.length || round2(cur[0].amount) !== round2(r.movement_after.amount) ||
        JSON.stringify(cur[0].breakdown) !== JSON.stringify(r.movement_after.breakdown)) {
      throw new Error("El movimiento cambió después de aplicar (p. ej. otra separación): no se revierte a ciegas")
    }
    await c.query(r.function_before)
    await c.query("update bank_movements set breakdown = $2 where id = $1", [MOV_ID, r.movement_before.breakdown])
    await c.query("update fix_backup.payroll_external_line_fix set reverted_at = now(), reverted_by = $2 where id = $1", [r.id, userId])
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
      [PERIOD_ID, reason, { kind: "external_breakdown_line_restored", backup_id: r.id }, { kind: "external_breakdown_line_restored", reverted: true }, userId],
    )
    await c.query("commit")
    console.log(`Revertido (respaldo ${r.id}).`)
  }
} catch (e) {
  await c.query("rollback").catch(() => {})
  console.error("ERROR:", e.message)
  process.exitCode = 1
} finally {
  await c.end()
}
