// Desglose por colaborador de los movimientos USD de la "2nda Quincena Septiembre 2026".
//
// Hoy los movimientos de Payoneer 1 (1,272.73) y Lead Bank DolarApp (871.66) no tienen desglose,
// así que no se puede separar a nadie para corregir su fecha.
// Cada línea es net_pay / tipo de cambio de la nómina (18.70) redondeado a centavos. El redondeo deja
// 1 centavo de diferencia por cuenta; por instrucción de finanzas se asigna al pago más alto:
// Agata Pedrosa (Payoneer 1) y Heidy Bernal (DolarApp).
//
// Qué hace al aplicar (una sola transacción):
// - Escribe el desglose de los dos movimientos. No cambia monto, fecha, cuenta ni agencia.
// - Verifica que cada desglose sume exactamente su movimiento.
// - Respaldo en fix_backup.payroll_sep2_2026_usd_breakdowns y registro en payroll_audit_log.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/payroll_rebuild_sep2_2026_usd_breakdowns.mjs
//       Vista previa (solo lectura, por defecto).
//   ... --apply --by=correo@dominio
//   ... --revert --by=correo@dominio --reason="..."
//       Quita los desgloses (si nadie cambió los movimientos después).

import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"
const REASON = "Desglose USD de la 2nda de septiembre; centavo de redondeo al pago más alto (finanzas)"

const PERIOD_ID = "c3ca731c-c245-488d-b39a-72ab63e29691"
const PERIOD_NAME = "2nda Quincena Septiembre 2026"
const EXCHANGE_RATE = 18.7

const TARGETS = [
  {
    movId: "3b026359-48fe-48ca-9bf8-33ac257915b7",
    bankId: "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e",
    bank: "Payoneer 1",
    amount: 1272.73,
    centTo: "8e68d28e-798b-4669-8d66-cec6d5254b04",
    staff: [
      "8e68d28e-798b-4669-8d66-cec6d5254b04",
      "11bea4a8-0735-4c4e-86a7-5a95581cf95d",
      "46241e83-18fd-4961-b335-89957d9d20c3",
      "3573f8cb-ca31-4f2c-a561-2845e4acd0b1",
    ],
  },
  {
    movId: "9e38b6c8-1db3-46d2-9372-8a628a54adea",
    bankId: "b163b899-93cd-499d-b073-d6d904a183b5",
    bank: "Lead Bank DolarApp",
    amount: 871.66,
    centTo: "0196feab-ea27-4577-97e9-65777425fb2f",
    staff: [
      "0196feab-ea27-4577-97e9-65777425fb2f",
      "a3bf8c40-dc5e-4704-9df7-19e6c5b09826",
      "ed147ef1-4910-4eb8-8688-7f895297bfc2",
    ],
  },
]
const MOV_IDS = TARGETS.map((t) => t.movId)

const cents = (n) => Math.round(Number(n) * 100)
const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const sumCents = (items) => items.reduce((s, i) => s + cents(i.amount), 0)
const cleanName = (e) => `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.replace(/\s+/g, " ").trim()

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
  const { rows: pr } = await c.query(
    `select id, period_name, status, exchange_rate, entries_snapshot from payroll_periods where id = $1${lock ? " for update" : ""}`,
    [PERIOD_ID],
  )
  const { rows: movs } = await c.query(
    `select * from bank_movements where id = any($1::uuid[])${lock ? " for update" : ""}`,
    [MOV_IDS],
  )
  return { period: pr[0], movs }
}

function plan({ period, movs }) {
  const problems = []
  if (!period) return { problems: ["No existe la nómina"], result: [] }
  if (period.period_name !== PERIOD_NAME) problems.push(`La nómina se llama "${period.period_name}"`)
  if (period.status !== "paid") problems.push(`La nómina está en estado ${period.status}`)
  if (Number(period.exchange_rate) !== EXCHANGE_RATE) problems.push(`El tipo de cambio es ${period.exchange_rate}, no ${EXCHANGE_RATE}`)
  const entries = new Map((period.entries_snapshot || []).map((e) => [e.staff_id, e]))

  const result = TARGETS.map((t) => {
    const mov = movs.find((m) => m.id === t.movId)
    if (!mov) {
      problems.push(`No existe el movimiento de ${t.bank}`)
      return { t, mov, items: [] }
    }
    if (mov.source_type !== "payroll_period" || mov.source_id !== PERIOD_ID) problems.push(`${t.bank}: el movimiento no es de esta nómina`)
    if (mov.bank_account_id !== t.bankId) problems.push(`${t.bank}: cambió la cuenta`)
    if (mov.staff_id) problems.push(`${t.bank}: el movimiento está separado por colaborador`)
    if (cents(mov.amount) !== cents(t.amount)) problems.push(`${t.bank}: el monto es ${fmt(mov.amount)}, no ${fmt(t.amount)}`)
    if (Array.isArray(mov.breakdown?.items) && mov.breakdown.items.length) problems.push(`${t.bank}: ya tiene desglose`)

    const items = t.staff.map((id) => {
      const e = entries.get(id)
      if (!e) {
        problems.push(`${t.bank}: el colaborador ${id} no está en la nómina`)
        return null
      }
      if (e.staff?.payroll_bank_name !== t.bank) problems.push(`${cleanName(e)}: su banco en la nómina es "${e.staff?.payroll_bank_name}", no ${t.bank}`)
      const net = Number(e.net_pay)
      const exact = Math.round((net / EXCHANGE_RATE) * 100) / 100
      return { staff_id: id, name: cleanName(e), net_pay: net, pay_code: "USD", rate: EXCHANGE_RATE, amount: exact, exact }
    }).filter(Boolean)

    const others = [...entries.values()].filter((e) => e.staff?.payroll_bank_name === t.bank && !t.staff.includes(e.staff_id))
    if (others.length) problems.push(`${t.bank}: hay más colaboradores en la nómina con ese banco: ${others.map(cleanName).join(", ")}`)

    const diff = cents(t.amount) - sumCents(items)
    const receiver = items.find((i) => i.staff_id === t.centTo)
    const highest = [...items].sort((a, b) => b.net_pay - a.net_pay)[0]
    if (receiver && highest && receiver.staff_id !== highest.staff_id) problems.push(`${t.bank}: ${receiver.name} ya no es el pago más alto`)
    if (Math.abs(diff) > 1) problems.push(`${t.bank}: la diferencia de redondeo es ${diff} centavos, no 1`)
    else if (receiver) receiver.amount = (cents(receiver.amount) + diff) / 100
    if (sumCents(items) !== cents(t.amount)) problems.push(`${t.bank}: el desglose suma ${fmt(sumCents(items) / 100)}, no ${fmt(t.amount)}`)
    return { t, mov, items: items.sort((a, b) => a.name.localeCompare(b.name, "es")), diff }
  })
  return { problems, result }
}

const breakdownFor = (items) => ({
  source: "reconstruido",
  rebuilt_from: "entries_snapshot",
  bank_code: "USD",
  exchange_rate: EXCHANGE_RATE,
  rounding_note: "Centavo de redondeo asignado al pago más alto (finanzas)",
  items: items.map(({ exact, ...i }) => i),
})

try {
  if (MODE === "preview") {
    const st = await loadState()
    const p = plan(st)
    console.log(`VISTA PREVIA (no cambia nada)\n${PERIOD_NAME} · tipo de cambio ${EXCHANGE_RATE}\n`)
    for (const r of p.result) {
      console.log(`${r.t.bank} · ${fmt(r.mov?.amount ?? 0)} USD · fecha ${r.mov ? new Date(r.mov.movement_date).toISOString().slice(0, 10) : "-"} (monto y fecha no cambian)`)
      console.log(`  desglose hoy: ${r.mov?.breakdown?.items?.length ?? 0} líneas`)
      for (const i of r.items) {
        const adj = cents(i.amount) !== cents(i.exact) ? `  <- ${fmt(i.exact)} + ${fmt((cents(i.amount) - cents(i.exact)) / 100)} de redondeo` : ""
        console.log(`  - ${i.name}: ${fmt(i.net_pay)} MXN / ${EXCHANGE_RATE} = ${fmt(i.amount)} USD${adj}`)
      }
      console.log(`  desglose después: ${r.items.length} líneas, suma ${fmt(sumCents(r.items) / 100)} USD\n`)
    }
    console.log(p.problems.length ? `NO SE PUEDE APLICAR:\n - ${p.problems.join("\n - ")}` : "Validaciones: todo cuadra. Listo para aplicar.")
  } else if (MODE === "apply") {
    const userId = await userIdFor(args.by)
    await c.query("begin")
    await c.query(`create schema if not exists fix_backup;
      create table if not exists fix_backup.payroll_sep2_2026_usd_breakdowns (
        id serial primary key, movements_before jsonb not null, movements_after jsonb not null,
        applied_by uuid not null, applied_at timestamptz not null default now(),
        reverted_at timestamptz, reverted_by uuid, revert_reason text)`)
    const { rows: open } = await c.query("select 1 from fix_backup.payroll_sep2_2026_usd_breakdowns where reverted_at is null")
    if (open.length) throw new Error("Ya hay una reconstrucción aplicada sin revertir")
    const st = await loadState(true)
    const p = plan(st)
    if (p.problems.length) throw new Error(p.problems.join("; "))

    for (const r of p.result) await c.query("update bank_movements set breakdown = $2 where id = $1", [r.t.movId, breakdownFor(r.items)])
    const { rows: after } = await c.query("select * from bank_movements where id = any($1::uuid[])", [MOV_IDS])
    for (const m of after) if (sumCents(m.breakdown.items) !== cents(m.amount)) throw new Error(`El desglose de ${m.id} no cuadra después de aplicar`)

    const { rows: b } = await c.query(
      `insert into fix_backup.payroll_sep2_2026_usd_breakdowns (movements_before, movements_after, applied_by)
       values ($1, $2, $3) returning id`,
      [JSON.stringify(st.movs), JSON.stringify(after), userId],
    )
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
      [
        PERIOD_ID,
        REASON,
        { kind: "usd_breakdowns_rebuilt", movements: p.result.map((r) => ({ id: r.t.movId, bank: r.t.bank, lines: 0 })) },
        {
          kind: "usd_breakdowns_rebuilt",
          backup_id: b[0].id,
          movements: p.result.map((r) => ({
            id: r.t.movId,
            bank: r.t.bank,
            amount: r.t.amount,
            lines: r.items.length,
            rounding_cent_to: r.items.find((i) => i.staff_id === r.t.centTo)?.name,
          })),
        },
        userId,
      ],
    )
    await c.query("commit")
    console.log(`Aplicado (respaldo ${b[0].id}).`)
    for (const m of after) console.log(`  ${m.id}: desglose ${m.breakdown.items.length} líneas = ${fmt(sumCents(m.breakdown.items) / 100)} = movimiento ${fmt(m.amount)}`)
  } else {
    const userId = await userIdFor(args.by)
    const reason = String(args.reason || "").trim()
    if (!reason) throw new Error('Falta --reason="..."')
    await c.query("begin")
    const { rows } = await c.query(
      "select * from fix_backup.payroll_sep2_2026_usd_breakdowns where reverted_at is null order by id desc limit 1 for update",
    )
    if (!rows.length) throw new Error("No hay reconstrucción por revertir")
    const r = rows[0]
    const { rows: cur } = await c.query("select * from bank_movements where id = any($1::uuid[]) for update", [MOV_IDS])
    for (const a of r.movements_after) {
      const m = cur.find((x) => x.id === a.id)
      if (!m || cents(m.amount) !== cents(a.amount) || JSON.stringify(m.breakdown) !== JSON.stringify(a.breakdown) || m.staff_id !== a.staff_id)
        throw new Error(`El movimiento ${a.id} cambió después de aplicar (p. ej. una separación): no se revierte a ciegas`)
    }
    for (const bm of r.movements_before) await c.query("update bank_movements set breakdown = $2 where id = $1", [bm.id, bm.breakdown])
    await c.query(
      "update fix_backup.payroll_sep2_2026_usd_breakdowns set reverted_at = now(), reverted_by = $2, revert_reason = $3 where id = $1",
      [r.id, userId, reason],
    )
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
      [PERIOD_ID, reason, { kind: "usd_breakdowns_rebuilt", backup_id: r.id }, { kind: "usd_breakdowns_rebuilt", reverted: true }, userId],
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
