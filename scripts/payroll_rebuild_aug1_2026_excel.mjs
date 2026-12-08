// Reconstrucción de la "1ra Quincena Agosto 2026" con el Excel de pago de finanzas.
//
// Qué hace al aplicar (una sola transacción):
// - Guarda las líneas de la nómina (entries_snapshot) con los montos del Excel y fija exchange_rate = 20.30.
// - Ajusta el movimiento de BANREGIO pesos (126,839.00 -> 116,626.26) y el de Payoneer 1 (373.10 -> 362.06),
//   conservando fecha y agencia, y les escribe el desglose por colaborador (breakdown.items).
// - Enrique Guzmán: neto 27,500.00, pagado 20,637.26; la diferencia de 6,862.74 queda marcada como
//   "pendiente por confirmar con finanzas". No crea adeudo, préstamo ni pago.
// - Esther Edith Garcia Muñoz no existe en Personal: va solo como línea del desglose del movimiento
//   (staff_id = null, external = true). No se da de alta en staff ni aparece en las líneas de la nómina.
// - Recalcula total_gross / total_deductions / total_net y verifica que cada desglose sume el movimiento.
// - Respaldo completo en fix_backup.payroll_aug1_2026_rebuild y registro en payroll_audit_log.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/payroll_rebuild_aug1_2026_excel.mjs
//       Vista previa (solo lectura, por defecto).
//   ... --apply --by=correo@dominio
//       Aplica. Requiere aprobación previa.
//   ... --revert --by=correo@dominio --reason="..."
//       Restaura nómina y movimientos tal como estaban (si nadie los cambió después).

import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"
const REASON = "Reconstrucción con el Excel de pago de finanzas"

const PERIOD_ID = "0e9c1167-ba26-4ff2-8c66-4ff33ba2a12c"
const PERIOD_NAME = "1ra Quincena Agosto 2026"
const EXCHANGE_RATE = 20.3

const MOV_BANREGIO = { id: "0a938037-f221-400d-809e-373a2139c726", bank: "BANREGIO pesos", code: "MXN", before: 126839.0, after: 116626.26 }
const MOV_PAYONEER = { id: "7e56a900-a00e-47f6-bc72-8125a052686b", bank: "Payoneer 1", code: "USD", before: 373.1, after: 362.06 }
const BANREGIO_PESOS_ROWS = ["b4c594e8-e079-4439-bdcf-938a67da537c", "5e9f29a6-7e1d-4347-96bb-5f2798ae758b"]

// Montos del Excel. base/commissions/loan solo cuando el Excel los desglosa; si no, base = neto.
const BANREGIO_LINES = [
  { id: "ab4169d7-2c7e-4f85-8a5b-83433054eb14", name: "Abzaneth Ricaño", net: 4500 },
  { id: "3a313850-72d4-479d-8466-592fbed0280f", name: "Adán Rosique", net: 3250 },
  { id: "9e1e1176-4856-4964-a3e4-ed0a27507351", name: "Antonio Lara", net: 5 },
  { id: "78893b4a-82e4-4dd7-9dd9-c76a87e4b499", name: "Aritza Salazar", net: 4500 },
  { id: "e43d265e-aeae-46f7-94b0-6b35f525263e", name: "Brenda Linares", net: 4452 },
  { id: "b81d1c6e-d31e-4a28-a8be-fe05814cb877", name: "Brenda Espinoza Vega", net: 4500 },
  { id: "54098c41-c410-42ec-bf35-abd1de083c97", name: "Diana Vázquez", net: 6250 },
  { id: "fc9b2db6-7389-4724-85e2-cfb8f94a2073", name: "Enrique Guzmán", net: 27500, paid: 20637.26 },
  { id: "338051a9-a2ce-4241-9d87-67ee1cc034b2", name: "Karina Rodriguez", net: 10200 },
  { id: "935af11c-d0bd-4f2c-856a-0ddb290dc3cd", name: "Keila Hernández", net: 20500 },
  { id: "d1e00ec2-c051-4f51-9699-45be37047661", name: "Luis David Martinez", net: 4500 },
  { id: "340fd5df-6706-4780-aa30-d3c909b56e50", name: "Lumi Martínez", net: 4452 },
  { id: "3a07cdbf-d43f-4c40-ad74-454cdcaaa04b", name: "María Jesús Torres Leyva", net: 3500 },
  { id: "5a54e3a9-a0c5-4dea-a04d-1b779cf6b8ee", name: "Mónica Mercedes López Alonso", net: 4500 },
  { id: "fd74de42-6a16-439f-900f-360f0820be60", name: "Nancy Lizbeth Hernandez Escamilla", net: 7490 },
  { id: "9eb76d7c-e9e4-4fde-b21a-7125d587f9b6", name: "Paulina Morales", net: 3900, base: 2250, commissions: 1650 },
  { id: "4fa94be5-3e5a-4c7e-9fb6-345ec0865825", name: "Sharon Carrasco", net: 6990, base: 7490, loan: 500 },
]
const EXTERNAL_BANREGIO = [{ name: "Esther Edith Garcia Muñoz", net: 2500 }]
const PAYONEER_LINES = [
  { id: "46241e83-18fd-4961-b335-89957d9d20c3", name: "Nicolas Basconcello", net: 3675, usd: 181.03 },
  { id: "3573f8cb-ca31-4f2c-a561-2845e4acd0b1", name: "Román Gonzalez", net: 3675, usd: 181.03 },
]
// No se pagaron: no deben aparecer en las líneas ni en los desgloses.
const NOT_PAID = [
  { id: "6b8e17ef-8a0e-4714-9386-5dc6a9cc3c71", name: "Nestor Torres" },
  { id: "ec8d6b22-baaf-41ff-8787-9001bb416203", name: "Bryan Alejandro" },
  { id: "f7cf4290-fef7-4a04-983f-65065d085dd2", name: "Valentina García" },
]

const round2 = (n) => Math.round(n * 100) / 100
const cents = (n) => Math.round(Number(n) * 100)
const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const ENRIQUE_PENDING = round2(27500 - 20637.26)

function buildEntries(staffById) {
  const entry = (l, extra = {}) => {
    const base = l.base ?? l.net + (l.loan ?? 0) - (l.commissions ?? 0)
    const commissions = l.commissions ?? 0
    const loan = l.loan ?? 0
    const gross = round2(base + commissions)
    return {
      staff_id: l.id,
      staff: staffById.get(l.id),
      base_salary: base,
      commissions,
      bonuses: 0,
      finiquito: 0,
      gross_pay: gross,
      taxes: 0,
      deductions: 0,
      loanDeductions: loan,
      net_pay: l.net,
      loanItems: [],
      bonusItems: [],
      commissionItems: [],
      rebuilt_from: "excel_finanzas",
      ...extra,
    }
  }
  const banregio = BANREGIO_LINES.map((l) =>
    l.paid != null
      ? entry(l, {
          paid_mxn: l.paid,
          pending_difference: {
            amount: ENRIQUE_PENDING,
            currency: "MXN",
            status: "por_confirmar_finanzas",
            note: "Neto 27,500.00, pagado 20,637.26. Pendiente por confirmar con finanzas; no es adeudo ni pago.",
          },
        })
      : entry(l),
  )
  const payoneer = PAYONEER_LINES.map((l) => entry(l, { paid_amount: l.usd, paid_currency_code: "USD" }))
  return [...banregio, ...payoneer].sort((a, b) =>
    `${a.staff?.first_name ?? ""} ${a.staff?.last_name ?? ""}`.localeCompare(`${b.staff?.first_name ?? ""} ${b.staff?.last_name ?? ""}`, "es"),
  )
}

function buildBreakdowns() {
  const banregio = [
    ...BANREGIO_LINES.map((l) => ({
      staff_id: l.id,
      name: l.name,
      net_pay: l.net,
      pay_code: "MXN",
      rate: 0,
      amount: l.paid ?? l.net,
      ...(l.paid != null ? { pending_difference: ENRIQUE_PENDING } : {}),
    })),
    ...EXTERNAL_BANREGIO.map((l) => ({
      staff_id: null,
      external: true,
      name: l.name,
      net_pay: l.net,
      pay_code: "MXN",
      rate: 0,
      amount: l.net,
      note: "No registrada en Personal; pagada según el Excel de finanzas",
    })),
  ].sort((a, b) => a.name.localeCompare(b.name, "es"))
  const payoneer = PAYONEER_LINES.map((l) => ({
    staff_id: l.id,
    name: l.name,
    net_pay: l.net,
    pay_code: "USD",
    rate: EXCHANGE_RATE,
    amount: l.usd,
  }))
  const meta = { source: "reconstruido", rebuilt_from: "excel_finanzas", exchange_rate: EXCHANGE_RATE }
  return {
    [MOV_BANREGIO.id]: { ...meta, bank_code: "MXN", items: banregio },
    [MOV_PAYONEER.id]: { ...meta, bank_code: "USD", items: payoneer },
  }
}

function totals(entries) {
  const gross = round2(entries.reduce((s, e) => s + e.gross_pay, 0))
  const net = round2(entries.reduce((s, e) => s + e.net_pay, 0))
  return { total_gross: gross, total_deductions: round2(gross - net), total_net: net }
}

async function balances(c) {
  const { rows } = await c.query(
    `select b.id, b.bank_name, a.name as agency, v.initial_balance, v.payments_total,
            v.capital_total, v.movements_total, v.balance
       from bank_account_balances v
       join bank_accounts b on b.id = v.bank_account_id
       left join agencies a on a.id = b.agency_id
      where b.id = any($1::uuid[])
      order by b.bank_name, a.name`,
    [[...BANREGIO_PESOS_ROWS, "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e"]],
  )
  return rows.map((r) => ({ ...r, balance: round2(Number(r.balance)) }))
}

async function buildPlan(c) {
  const problems = []
  const { rows: pr } = await c.query(
    `select id, period_name, status, exchange_rate, total_gross, total_deductions, total_net,
            coalesce(jsonb_array_length(entries_snapshot), 0) as lines
       from payroll_periods where id = $1`,
    [PERIOD_ID],
  )
  const period = pr[0]
  if (!period) throw new Error("No existe la nómina")
  if (period.period_name !== PERIOD_NAME) problems.push(`La nómina se llama "${period.period_name}"`)
  if (period.status !== "paid") problems.push(`La nómina está en estado ${period.status}`)
  if (Number(period.lines) > 0) problems.push("La nómina ya tiene líneas guardadas")

  const { rows: movs } = await c.query(
    `select m.id, m.amount, m.movement_date, m.agency_id, a.name as agency, b.bank_name, m.breakdown, m.staff_id
       from bank_movements m join bank_accounts b on b.id = m.bank_account_id
       left join agencies a on a.id = m.agency_id
      where m.source_type = 'payroll_period' and m.source_id = $1 order by b.bank_name`,
    [PERIOD_ID],
  )
  if (movs.length !== 2) problems.push(`Se esperaban 2 movimientos de la nómina y hay ${movs.length}`)
  for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
    const m = movs.find((x) => x.id === target.id)
    if (!m) problems.push(`No existe el movimiento de ${target.bank}`)
    else {
      if (cents(m.amount) !== cents(target.before)) problems.push(`${target.bank}: el monto es ${m.amount}, no ${target.before}`)
      if (Array.isArray(m.breakdown?.items) && m.breakdown.items.length) problems.push(`${target.bank}: ya tiene desglose`)
      if (m.staff_id) problems.push(`${target.bank}: es un movimiento separado por colaborador`)
    }
  }

  const ids = [...BANREGIO_LINES, ...PAYONEER_LINES].map((l) => l.id)
  const { rows: staff } = await c.query("select to_jsonb(s) as row from staff s where id = any($1::uuid[])", [ids])
  const staffById = new Map(staff.map((r) => [r.row.id, r.row]))
  for (const id of ids) if (!staffById.has(id)) problems.push(`No existe el colaborador ${id}`)

  const { rows: esther } = await c.query(
    "select id, first_name, last_name from staff where first_name ilike 'esther%' or last_name ilike '%garc%a mu%oz%'",
  )
  if (esther.length) problems.push(`Esther ya existe en Personal (${esther.map((e) => e.id).join(", ")}): revisar antes de aplicar`)

  const entries = buildEntries(staffById)
  const breakdowns = buildBreakdowns()
  for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
    const sum = breakdowns[target.id].items.reduce((s, i) => s + cents(i.amount), 0)
    if (sum !== cents(target.after)) problems.push(`${target.bank}: el desglose suma ${sum / 100}, no ${target.after}`)
  }
  const notPaidIn = NOT_PAID.filter((n) => entries.some((e) => e.staff_id === n.id))
  if (notPaidIn.length) problems.push(`Aparecen no pagados: ${notPaidIn.map((n) => n.name).join(", ")}`)

  return { period, movs, entries, breakdowns, totals: totals(entries), problems }
}

function printPlan(plan, before, after) {
  const { period, movs, entries, breakdowns } = plan
  console.log(`\n${PERIOD_NAME} (${PERIOD_ID})`)
  console.log(`Estado ${period.status} · líneas guardadas hoy: ${period.lines} · tipo de cambio hoy: ${period.exchange_rate ?? "(vacío)"} -> ${EXCHANGE_RATE}`)
  console.log(
    `Totales: bruto ${fmt(period.total_gross)} -> ${fmt(plan.totals.total_gross)} · deducciones ${fmt(period.total_deductions)} -> ${fmt(plan.totals.total_deductions)} · neto ${fmt(period.total_net)} -> ${fmt(plan.totals.total_net)}`,
  )

  console.log("\nMovimientos (fecha y agencia se conservan):")
  for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
    const m = movs.find((x) => x.id === target.id)
    const date = m ? new Date(m.movement_date).toISOString().slice(0, 10) : "?"
    console.log(`  ${target.bank}: ${fmt(target.before)} -> ${fmt(target.after)} ${target.code} · fecha ${date} · agencia ${m?.agency ?? "(sin agencia)"}`)
    for (const i of breakdowns[target.id].items) {
      const extra = i.external
        ? " [no está en Personal]"
        : i.pending_difference
          ? ` [neto ${fmt(i.net_pay)} · pendiente por confirmar ${fmt(i.pending_difference)}]`
          : i.pay_code === "USD"
            ? ` (neto ${fmt(i.net_pay)} MXN / ${EXCHANGE_RATE})`
            : ""
      console.log(`     - ${i.name}: ${fmt(i.amount)} ${i.pay_code}${extra}`)
    }
    const sum = breakdowns[target.id].items.reduce((s, i) => s + cents(i.amount), 0) / 100
    console.log(`     Suma del desglose ${fmt(sum)} = movimiento ${fmt(target.after)}: ${cents(sum) === cents(target.after) ? "cuadra" : "NO CUADRA"}`)
  }

  console.log(`\nLíneas de la nómina: ${entries.length} colaboradores (Esther no, porque no está en Personal)`)
  console.log(`No pagados, fuera de las líneas: ${NOT_PAID.map((n) => n.name).join(", ")}`)

  console.log("\nSaldos (vista bank_account_balances, la misma de la pantalla de Bancos):")
  for (const b of before) {
    const a = after.find((x) => x.id === b.id)
    console.log(`  ${b.bank_name} · ${b.agency ?? "(sin agencia)"}: ${fmt(b.balance)} -> ${fmt(a.balance)}`)
  }
  const shared = (list) => round2(list.filter((x) => BANREGIO_PESOS_ROWS.includes(x.id)).reduce((s, x) => s + x.balance, 0))
  console.log(`  BANREGIO pesos ***0044 (total de la cuenta compartida): ${fmt(shared(before))} -> ${fmt(shared(after))}`)

  if (plan.problems.length) {
    console.log("\nNO SE PUEDE APLICAR:")
    for (const p of plan.problems) console.log(`  - ${p}`)
  } else console.log("\nValidaciones: todo cuadra.")
}

function projectBalances(before) {
  const delta = {
    "b4c594e8-e079-4439-bdcf-938a67da537c": round2(MOV_BANREGIO.before - MOV_BANREGIO.after),
    "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e": round2(MOV_PAYONEER.before - MOV_PAYONEER.after),
  }
  return before.map((b) => ({ ...b, balance: round2(b.balance + (delta[b.id] ?? 0)) }))
}

async function userIdByEmail(c, email) {
  if (!email || email === true) throw new Error("Falta --by=correo de quien autoriza")
  const { rows } = await c.query("select id from users where lower(email) = lower($1)", [email])
  if (!rows[0]) throw new Error(`No existe el usuario ${email}`)
  return rows[0].id
}

const BACKUP_DDL = `
  create schema if not exists fix_backup;
  create table if not exists fix_backup.payroll_aug1_2026_rebuild (
    id bigserial primary key,
    period_before jsonb not null,
    period_after jsonb not null,
    movements_before jsonb not null,
    movements_after jsonb not null,
    applied_by uuid not null,
    applied_at timestamptz not null default now(),
    reverted_by uuid,
    reverted_at timestamptz
  )`

const PERIOD_COLS = "entries_snapshot, exchange_rate, total_gross, total_deductions, total_net"

async function apply(c, plan) {
  if (plan.problems.length) throw new Error("Hay validaciones pendientes; no se aplicó nada")
  const userId = await userIdByEmail(c, args.by)

  await c.query("begin")
  try {
    await c.query(BACKUP_DDL)
    const { rows: open } = await c.query("select 1 from fix_backup.payroll_aug1_2026_rebuild where reverted_at is null")
    if (open.length) throw new Error("Ya hay una reconstrucción aplicada sin revertir")

    const { rows: pRows } = await c.query(`select ${PERIOD_COLS} from payroll_periods where id = $1 for update`, [PERIOD_ID])
    const periodBefore = pRows[0]
    if (Array.isArray(periodBefore.entries_snapshot) && periodBefore.entries_snapshot.length)
      throw new Error("La nómina ya tiene líneas guardadas")

    const { rows: mRows } = await c.query(
      "select id, amount, movement_date, agency_id, breakdown from bank_movements where id = any($1::uuid[]) for update",
      [[MOV_BANREGIO.id, MOV_PAYONEER.id]],
    )
    for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
      const m = mRows.find((x) => x.id === target.id)
      if (!m || cents(m.amount) !== cents(target.before)) throw new Error(`${target.bank} cambió desde la vista previa`)
    }

    const periodAfter = { entries_snapshot: plan.entries, exchange_rate: EXCHANGE_RATE, ...plan.totals }
    await c.query(
      `update payroll_periods set entries_snapshot = $2, exchange_rate = $3,
              total_gross = $4, total_deductions = $5, total_net = $6, updated_at = now()
        where id = $1`,
      [PERIOD_ID, JSON.stringify(plan.entries), EXCHANGE_RATE, plan.totals.total_gross, plan.totals.total_deductions, plan.totals.total_net],
    )

    const movementsAfter = []
    for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
      const bd = { ...plan.breakdowns[target.id], rebuilt_at: new Date().toISOString() }
      await c.query("update bank_movements set amount = $2, breakdown = $3 where id = $1", [target.id, target.after, bd])
      movementsAfter.push({ id: target.id, amount: target.after, breakdown: bd })
    }

    const { rows: check } = await c.query(
      `select id, amount, movement_date, agency_id,
              (select coalesce(sum((i->>'amount')::numeric), 0) from jsonb_array_elements(breakdown->'items') i) as items_sum
         from bank_movements where id = any($1::uuid[])`,
      [[MOV_BANREGIO.id, MOV_PAYONEER.id]],
    )
    for (const r of check) {
      const b = mRows.find((x) => x.id === r.id)
      if (cents(r.amount) !== cents(r.items_sum)) throw new Error(`El desglose de ${r.id} no suma el movimiento`)
      if (String(r.movement_date) !== String(b.movement_date) || r.agency_id !== b.agency_id)
        throw new Error(`Cambió la fecha o la agencia de ${r.id}`)
    }

    await c.query(
      `insert into fix_backup.payroll_aug1_2026_rebuild (period_before, period_after, movements_before, movements_after, applied_by)
       values ($1, $2, $3, $4, $5)`,
      [periodBefore, periodAfter, JSON.stringify(mRows), JSON.stringify(movementsAfter), userId],
    )

    // payroll_audit_log_action_check solo admite acciones conocidas; el tipo concreto va en "kind".
    const audit = (staffId, kind, before, after) =>
      c.query(
        `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
         values ($1, $2, 'breakdown_lines_rebuilt', $3, $4, $5, $6)`,
        [PERIOD_ID, staffId, REASON, before && { kind, ...before }, { kind, ...after }, userId],
      )
    await audit(
      null,
      "payroll_rebuilt_from_finance_excel",
      { lines: 0, exchange_rate: periodBefore.exchange_rate, total_gross: periodBefore.total_gross, total_net: periodBefore.total_net },
      { lines: plan.entries.length, exchange_rate: EXCHANGE_RATE, ...plan.totals, not_paid: NOT_PAID.map((n) => n.name) },
    )
    for (const target of [MOV_BANREGIO, MOV_PAYONEER]) {
      await audit(
        null,
        "bank_movement_amount_adjusted",
        { movement_id: target.id, bank: target.bank, amount: target.before },
        { movement_id: target.id, bank: target.bank, amount: target.after, items: plan.breakdowns[target.id].items.length },
      )
    }
    await audit(
      "fc9b2db6-7389-4724-85e2-cfb8f94a2073",
      "payment_difference_pending",
      { net_pay: 27500 },
      { net_pay: 27500, paid: 20637.26, pending: ENRIQUE_PENDING, status: "por_confirmar_finanzas" },
    )
    await audit(
      null,
      "external_payee_recorded",
      null,
      { name: EXTERNAL_BANREGIO[0].name, amount: EXTERNAL_BANREGIO[0].net, bank: MOV_BANREGIO.bank, in_staff: false },
    )

    await c.query("commit")
    console.log("Aplicado.")
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

async function revert(c) {
  const reason = typeof args.reason === "string" ? args.reason.trim() : ""
  if (reason.length < 5) throw new Error('Falta --reason="..." (mínimo 5 caracteres)')
  const userId = await userIdByEmail(c, args.by)
  await c.query("begin")
  try {
    const { rows } = await c.query(
      "select * from fix_backup.payroll_aug1_2026_rebuild where reverted_at is null order by id desc limit 1 for update",
    )
    const r = rows[0]
    if (!r) {
      await c.query("rollback")
      return console.log("Nada que revertir.")
    }
    const { rows: cur } = await c.query(`select ${PERIOD_COLS} from payroll_periods where id = $1 for update`, [PERIOD_ID])
    if (JSON.stringify(cur[0].entries_snapshot) !== JSON.stringify(r.period_after.entries_snapshot))
      throw new Error("Las líneas de la nómina cambiaron después de aplicar; revisar a mano")
    for (const m of r.movements_after) {
      const { rows: mc } = await c.query("select amount, breakdown from bank_movements where id = $1 for update", [m.id])
      if (!mc[0] || cents(mc[0].amount) !== cents(m.amount) || JSON.stringify(mc[0].breakdown) !== JSON.stringify(m.breakdown))
        throw new Error(`El movimiento ${m.id} cambió después de aplicar; revisar a mano`)
    }

    const pb = r.period_before
    await c.query(
      `update payroll_periods set entries_snapshot = $2, exchange_rate = $3,
              total_gross = $4, total_deductions = $5, total_net = $6, updated_at = now()
        where id = $1`,
      [PERIOD_ID, pb.entries_snapshot == null ? null : JSON.stringify(pb.entries_snapshot), pb.exchange_rate, pb.total_gross, pb.total_deductions, pb.total_net],
    )
    for (const m of r.movements_before) {
      await c.query("update bank_movements set amount = $2, breakdown = $3 where id = $1", [m.id, m.amount, m.breakdown])
    }
    await c.query("update fix_backup.payroll_aug1_2026_rebuild set reverted_at = now(), reverted_by = $2 where id = $1", [r.id, userId])
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuild_reverted', $2, $3, $4, $5)`,
      [PERIOD_ID, reason, { kind: "payroll_rebuilt_from_finance_excel", backup_id: r.id }, { kind: "payroll_rebuilt_from_finance_excel", restored: true }, userId],
    )
    await c.query("commit")
    console.log("Revertido.")
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/[?&]sslmode=[^&]*/, ""),
  ssl: { rejectUnauthorized: false },
})

try {
  await c.connect()
  if (MODE === "revert") {
    await revert(c)
  } else {
    await c.query("begin read only")
    const plan = await buildPlan(c)
    const before = await balances(c)
    await c.query("rollback")
    printPlan(plan, before, projectBalances(before))
    if (MODE === "apply") {
      await apply(c, plan)
      printPlan({ ...plan, problems: [] }, before, await balances(c))
    } else console.log("\nVista previa: no se cambió nada.")
  }
} catch (e) {
  console.error(`Error: ${e.message}`)
  process.exitCode = 1
} finally {
  await c.end()
}
