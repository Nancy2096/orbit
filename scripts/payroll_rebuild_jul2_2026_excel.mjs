// Reconstrucción de la "2nda Quincena Julio 2026" con el Excel de pago de finanzas.
//
// Qué hace al aplicar (una sola transacción):
// - Guarda las 26 líneas de la nómina (entries_snapshot) y fija exchange_rate = 17.90.
// - BANREGIO pesos A4R: el movimiento agrupado pasa de 142,889.36 a 112,825.44 (19 colaboradores, 31/07)
//   con desglose por colaborador.
// - Enrique Guzmán: movimiento nuevo y separado de 27,500.00 en BANREGIO pesos A4R con fecha 03/08.
// - Miguel Sisco: su movimiento separado (BANREGIO pesos MKTnDigital, 7,000.00) cambia de 31/07 a 03/08.
// - Payoneer 1: 852.79 -> 938.53 USD (Agata, Nicolás, Román). Lead Bank DolarApp: 355.33 -> 802.11 USD (Heidy, Gina).
// - Recalcula totales, verifica que cada desglose sume su movimiento y deja respaldo en
//   fix_backup.payroll_jul2_2026_rebuild y registro en payroll_audit_log.
// - No crea bonos, comisiones ni abonos de préstamo.
//
// Bloqueo: BANREGIO del Excel (147,325.44) no cuadra con Orbit (149,889.36). --apply se niega
// hasta que finanzas confirme la diferencia y se pase --banregio-confirmado.
// Bloqueo: los bonos de Nancy y Sharon (2,455.74 c/u) ya están en la 2nda Agosto. --apply se niega
// hasta que finanzas confirme en qué nómina se pagaron y se pase --bonos-confirmados.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/payroll_rebuild_jul2_2026_excel.mjs
//       Vista previa (solo lectura, por defecto).
//   ... --apply --by=correo@dominio --banregio-confirmado --bonos-confirmados
//   ... --revert --by=correo@dominio --reason="..."

import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"
const REASON = "Reconstrucción con el Excel de pago de finanzas"

const PERIOD_ID = "12080950-cc19-4074-8ce6-6970a58648d4"
const PERIOD_NAME = "2nda Quincena Julio 2026"
const EXCHANGE_RATE = 17.9
const PAY_DATE = "2026-07-31"
const LATE_DATE = "2026-08-03"

const BANK = {
  banregioA4R: "b4c594e8-e079-4439-bdcf-938a67da537c",
  banregioMKT: "5e9f29a6-7e1d-4347-96bb-5f2798ae758b",
  payoneer: "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e",
  dolarapp: "b163b899-93cd-499d-b073-d6d904a183b5",
}
const BANREGIO_ROWS = [BANK.banregioA4R, BANK.banregioMKT]

const ENRIQUE = { id: "fc9b2db6-7389-4724-85e2-cfb8f94a2073", name: "Enrique Guzmán", net: 27500 }
const MIGUEL = { id: "254e5c60-88ad-4ba4-bb7a-7ee591339930", name: "Miguel Sisco", net: 7000 }

// Montos del Excel (MXN). base/bonuses/commissions/loan solo cuando el Excel los desglosa.
const BANREGIO_GROUPED = [
  { id: "ab4169d7-2c7e-4f85-8a5b-83433054eb14", name: "Abzaneth Ricaño", net: 4500 },
  { id: "3a313850-72d4-479d-8466-592fbed0280f", name: "Adán Rosique", net: 3250 },
  { id: "5c5b8466-6f22-4b8b-92f5-b189e7996141", name: "Andrea Pliego", net: 4000 },
  { id: "9e1e1176-4856-4964-a3e4-ed0a27507351", name: "Antonio Lara", net: 5 },
  { id: "78893b4a-82e4-4dd7-9dd9-c76a87e4b499", name: "Aritza Salazar", net: 4500 },
  { id: "e43d265e-aeae-46f7-94b0-6b35f525263e", name: "Brenda Linares", net: 4452 },
  { id: "b81d1c6e-d31e-4a28-a8be-fe05814cb877", name: "Brenda Espinoza Vega", net: 4500 },
  { id: "54098c41-c410-42ec-bf35-abd1de083c97", name: "Diana Vázquez", net: 6250 },
  { id: "227c83db-5f3c-4ba5-8eab-4bf79a9e5255", name: "Gabriela Mora Guevara", net: 1622.95 },
  { id: "338051a9-a2ce-4241-9d87-67ee1cc034b2", name: "Karina Rodriguez", net: 10200 },
  { id: "935af11c-d0bd-4f2c-856a-0ddb290dc3cd", name: "Keila Hernández", net: 20500 },
  { id: "d1e00ec2-c051-4f51-9699-45be37047661", name: "Luis David Martinez", net: 4500 },
  { id: "340fd5df-6706-4780-aa30-d3c909b56e50", name: "Lumi Martínez", net: 4452 },
  { id: "3a07cdbf-d43f-4c40-ad74-454cdcaaa04b", name: "María Jesús Torres Leyva", net: 3500 },
  { id: "fe37ea17-ee2b-4d1a-bedf-23bd3d627c5f", name: "María José Debourg", net: 8652 },
  { id: "5a54e3a9-a0c5-4dea-a04d-1b779cf6b8ee", name: "Mónica Mercedes López Alonso", net: 4500 },
  { id: "fd74de42-6a16-439f-900f-360f0820be60", name: "Nancy Lizbeth Hernandez Escamilla", net: 9945.74, base: 7490, bonuses: 2455.74 },
  { id: "9eb76d7c-e9e4-4fde-b21a-7125d587f9b6", name: "Paulina Morales", net: 4050.01, base: 2250, commissions: 1800.01 },
  { id: "4fa94be5-3e5a-4c7e-9fb6-345ec0865825", name: "Sharon Carrasco", net: 9445.74, base: 7490, bonuses: 2455.74, loan: 500 },
]
const PAYONEER_LINES = [
  { id: "8e68d28e-798b-4669-8d66-cec6d5254b04", name: "Agata Pedrosa", net: 9450, usd: 527.93 },
  { id: "46241e83-18fd-4961-b335-89957d9d20c3", name: "Nicolas Basconcello", net: 3675, usd: 205.3 },
  { id: "3573f8cb-ca31-4f2c-a561-2845e4acd0b1", name: "Román Gonzalez", net: 3675, usd: 205.3 },
]
const DOLARAPP_LINES = [
  { id: "0196feab-ea27-4577-97e9-65777425fb2f", name: "Heidy Bernal", net: 9352.93, usd: 522.51, base: 7000, commissions: 2352.93 },
  { id: "c5f989f0-9611-441d-9abf-2b9156501ca4", name: "Gina Marcela Arias Martínez", net: 5004.84, usd: 279.6, note: "Proporcional a lo trabajado" },
]
const NOT_PAID = [
  { id: "f7cf4290-fef7-4a04-983f-65065d085dd2", name: "Valentina García" },
  { id: "ec8d6b22-baaf-41ff-8787-9001bb416203", name: "Bryan Alejandro" },
  { id: "6b8e17ef-8a0e-4714-9386-5dc6a9cc3c71", name: "Nestor Torres" },
]

const round2 = (n) => Math.round(n * 100) / 100
const cents = (n) => Math.round(Number(n) * 100)
const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const sum = (list, f) => round2(list.reduce((s, x) => s + Number(f(x)), 0))

const EXCEL_BANREGIO_TOTAL = 147325.44
const GROUPED_TOTAL = sum(BANREGIO_GROUPED, (l) => l.net)

// Movimientos objetivo. before se valida contra la base antes de aplicar.
const MOV = {
  banregioA4R: { id: "b59dad2a-9cd2-4280-8f23-c8a44ae2a17d", bank: "BANREGIO pesos", agency: "A4R", code: "MXN", before: 142889.36, after: GROUPED_TOTAL, date: PAY_DATE },
  miguel: { id: "aee5bce1-9beb-4c63-9562-6e960c8b81cf", bank: "BANREGIO pesos", agency: "MKTnDigital", code: "MXN", before: 7000, after: 7000, date: LATE_DATE, staff: MIGUEL },
  payoneer: { id: "3eeb0420-f8e2-4be4-a874-5a708388feea", bank: "Payoneer 1", agency: "A4R", code: "USD", before: 852.79, after: sum(PAYONEER_LINES, (l) => l.usd), date: PAY_DATE },
  dolarapp: { id: "4ff22d3a-e81b-44c5-8851-d445af839801", bank: "Lead Bank DolarApp", agency: "A4R", code: "USD", before: 355.33, after: sum(DOLARAPP_LINES, (l) => l.usd), date: PAY_DATE },
}
const NEW_ENRIQUE = { bank: "BANREGIO pesos", agency: "A4R", bankAccountId: BANK.banregioA4R, code: "MXN", amount: ENRIQUE.net, date: LATE_DATE, staff: ENRIQUE }
const EXISTING_IDS = Object.values(MOV).map((m) => m.id)

function entry(l, staffById, extra = {}) {
  const commissions = l.commissions ?? 0
  const bonuses = l.bonuses ?? 0
  const loan = l.loan ?? 0
  const base = l.base ?? round2(l.net + loan - commissions - bonuses)
  return {
    staff_id: l.id,
    staff: staffById.get(l.id),
    base_salary: base,
    commissions,
    bonuses,
    finiquito: 0,
    gross_pay: round2(base + commissions + bonuses),
    taxes: 0,
    deductions: 0,
    loanDeductions: loan,
    net_pay: l.net,
    loanItems: [],
    bonusItems: [],
    commissionItems: [],
    rebuilt_from: "excel_finanzas",
    ...(l.note ? { note: l.note } : {}),
    ...extra,
  }
}

function buildEntries(staffById) {
  const mxn = [...BANREGIO_GROUPED, ENRIQUE, MIGUEL].map((l) => entry(l, staffById))
  const usd = [...PAYONEER_LINES, ...DOLARAPP_LINES].map((l) => entry(l, staffById, { paid_amount: l.usd, paid_currency_code: "USD" }))
  const name = (e) => `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`
  return [...mxn, ...usd].sort((a, b) => name(a).localeCompare(name(b), "es"))
}

function buildBreakdowns() {
  const meta = { source: "reconstruido", rebuilt_from: "excel_finanzas", exchange_rate: EXCHANGE_RATE }
  const usdItems = (lines) =>
    lines.map((l) => ({ staff_id: l.id, name: l.name, net_pay: l.net, pay_code: "USD", rate: EXCHANGE_RATE, amount: l.usd }))
  return {
    [MOV.banregioA4R.id]: {
      ...meta,
      bank_code: "MXN",
      items: BANREGIO_GROUPED.map((l) => ({ staff_id: l.id, name: l.name, net_pay: l.net, pay_code: "MXN", rate: 0, amount: l.net })).sort((a, b) =>
        a.name.localeCompare(b.name, "es"),
      ),
    },
    [MOV.payoneer.id]: { ...meta, bank_code: "USD", items: usdItems(PAYONEER_LINES) },
    [MOV.dolarapp.id]: { ...meta, bank_code: "USD", items: usdItems(DOLARAPP_LINES) },
  }
}

function totals(entries) {
  const gross = sum(entries, (e) => e.gross_pay)
  const net = sum(entries, (e) => e.net_pay)
  return { total_gross: gross, total_deductions: round2(gross - net), total_net: net }
}

async function balances(c) {
  const { rows } = await c.query(
    `select b.id, b.bank_name, a.name as agency, v.balance
       from bank_account_balances v
       join bank_accounts b on b.id = v.bank_account_id
       left join agencies a on a.id = b.agency_id
      where b.id = any($1::uuid[])
      order by b.bank_name, a.name`,
    [Object.values(BANK)],
  )
  return rows.map((r) => ({ ...r, balance: round2(Number(r.balance)) }))
}

function projectBalances(before) {
  const delta = {
    [BANK.banregioA4R]: round2(MOV.banregioA4R.before - MOV.banregioA4R.after - NEW_ENRIQUE.amount),
    [BANK.payoneer]: round2(MOV.payoneer.before - MOV.payoneer.after),
    [BANK.dolarapp]: round2(MOV.dolarapp.before - MOV.dolarapp.after),
  }
  return before.map((b) => ({ ...b, balance: round2(b.balance + (delta[b.id] ?? 0)) }))
}

async function linkedRecords(c) {
  const { rows: bonuses } = await c.query(
    `select s.first_name || ' ' || s.last_name as name, b.amount, b.status, to_char(b.effective_date, 'YYYY-MM-DD') as effective_date, to_char(b.paid_at, 'YYYY-MM-DD') as paid_at
       from bonuses b join staff s on s.id = b.staff_id
      where b.staff_id = any($1::uuid[]) and b.amount = 2455.74 order by 1`,
    [["fd74de42-6a16-439f-900f-360f0820be60", "4fa94be5-3e5a-4c7e-9fb6-345ec0865825"]],
  )
  const { rows: heidy } = await c.query(
    `select commission_amount, status, period_date, paid_at::date as paid_at, created_at::date as created
       from commissions where staff_id = '0196feab-ea27-4577-97e9-65777425fb2f'
        and created_at::date between '2026-06-15' and '2026-08-31' order by created_at`,
  )
  const { rows: loan } = await c.query(
    `select p.payment_number, p.amount, p.status, to_char(p.payment_date, 'YYYY-MM-DD') as payment_date
       from loan_payments p join loans l on l.id = p.loan_id
      where l.staff_id = '4fa94be5-3e5a-4c7e-9fb6-345ec0865825' and p.payroll_period_id = $1`,
    [PERIOD_ID],
  )
  return { bonuses, heidy, loan }
}

async function buildPlan(c) {
  const problems = []
  const warnings = []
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
    `select m.id, m.amount, to_char(m.movement_date, 'YYYY-MM-DD') as date, a.name as agency, b.bank_name,
            m.staff_id, m.breakdown, m.bank_account_id, m.agency_id
       from bank_movements m join bank_accounts b on b.id = m.bank_account_id
       left join agencies a on a.id = m.agency_id
      where m.source_type = 'payroll_period' and m.source_id = $1
      order by b.bank_name, a.name, m.movement_date`,
    [PERIOD_ID],
  )
  if (movs.length !== 4) problems.push(`Se esperaban 4 movimientos de la nómina y hay ${movs.length}`)
  for (const [key, t] of Object.entries(MOV)) {
    const m = movs.find((x) => x.id === t.id)
    if (!m) {
      problems.push(`No existe el movimiento de ${t.bank} ${t.agency}`)
      continue
    }
    if (cents(m.amount) !== cents(t.before)) problems.push(`${t.bank} ${t.agency}: el monto es ${m.amount}, no ${t.before}`)
    if (m.date !== PAY_DATE) problems.push(`${t.bank} ${t.agency}: la fecha es ${m.date}, no ${PAY_DATE}`)
    if (Array.isArray(m.breakdown?.items) && m.breakdown.items.length) problems.push(`${t.bank} ${t.agency}: ya tiene desglose`)
    if (key === "miguel" ? m.staff_id !== MIGUEL.id : m.staff_id) problems.push(`${t.bank} ${t.agency}: staff_id inesperado`)
  }
  const a4r = movs.find((x) => x.id === MOV.banregioA4R.id)

  const ids = [...BANREGIO_GROUPED, ENRIQUE, MIGUEL, ...PAYONEER_LINES, ...DOLARAPP_LINES].map((l) => l.id)
  const { rows: staff } = await c.query(
    `select to_jsonb(s) as row, coalesce(pa.name, a.name) as payroll_agency
       from staff s left join agencies a on a.id = s.agency_id left join agencies pa on pa.id = s.payroll_agency_id
      where s.id = any($1::uuid[])`,
    [ids],
  )
  const staffById = new Map(staff.map((r) => [r.row.id, r.row]))
  for (const id of ids) if (!staffById.has(id)) problems.push(`No existe el colaborador ${id}`)

  const banregioExcel = round2(GROUPED_TOTAL + ENRIQUE.net + MIGUEL.net)
  if (cents(banregioExcel) !== cents(EXCEL_BANREGIO_TOTAL)) problems.push(`BANREGIO del Excel suma ${fmt(banregioExcel)}, no ${fmt(EXCEL_BANREGIO_TOTAL)}`)
  const banregioOrbit = round2(MOV.banregioA4R.before + MOV.miguel.before)
  const banregioDiff = round2(banregioOrbit - EXCEL_BANREGIO_TOTAL)
  if (cents(banregioDiff) !== 0 && !args["banregio-confirmado"])
    problems.push(`Diferencia BANREGIO de ${fmt(banregioDiff)} pendiente por confirmar con finanzas (usar --banregio-confirmado cuando se resuelva)`)
  if (!args["bonos-confirmados"])
    problems.push("Bonos de Nancy y Sharon (2,455.74 c/u) pendientes: ya están en la 2nda Agosto; confirmar con finanzas y pasar --bonos-confirmados")

  const byId = new Map(staff.map((r) => [r.row.id, r]))
  for (const l of BANREGIO_GROUPED)
    if (byId.get(l.id)?.payroll_agency && byId.get(l.id).payroll_agency !== "A4R")
      warnings.push(`${l.name} tiene agencia de nómina ${byId.get(l.id).payroll_agency}, pero va en el movimiento agrupado de BANREGIO A4R (como hoy)`)
  for (const l of [...PAYONEER_LINES, ...DOLARAPP_LINES]) {
    const s = byId.get(l.id)
    if (s?.payroll_agency && s.payroll_agency !== "A4R")
      warnings.push(`${l.name} tiene agencia de nómina ${s.payroll_agency}, pero va en el movimiento de ${PAYONEER_LINES.includes(l) ? "Payoneer 1" : "DolarApp"} A4R (como hoy)`)
    const bank = s?.row.payroll_bank_name
    const expected = PAYONEER_LINES.includes(l) ? "Payoneer 1" : "Lead Bank DolarApp"
    if (bank && bank !== expected) warnings.push(`${l.name}: en Personal su banco de nómina es "${bank}"; el Excel lo pagó por ${expected}`)
  }

  const entries = buildEntries(staffById)
  const breakdowns = buildBreakdowns()
  for (const t of [MOV.banregioA4R, MOV.payoneer, MOV.dolarapp]) {
    const s = breakdowns[t.id].items.reduce((acc, i) => acc + cents(i.amount), 0)
    if (s !== cents(t.after)) problems.push(`${t.bank}: el desglose suma ${s / 100}, no ${t.after}`)
  }
  for (const l of [...PAYONEER_LINES, ...DOLARAPP_LINES]) {
    const mxn = round2(l.usd * EXCHANGE_RATE)
    if (Math.abs(mxn - l.net) > 1) problems.push(`${l.name}: ${l.usd} USD x ${EXCHANGE_RATE} = ${fmt(mxn)}, no ${fmt(l.net)}`)
  }
  const notPaidIn = NOT_PAID.filter((n) => entries.some((e) => e.staff_id === n.id))
  if (notPaidIn.length) problems.push(`Aparecen no pagados: ${notPaidIn.map((n) => n.name).join(", ")}`)

  return { period, movs, a4r, entries, breakdowns, totals: totals(entries), banregioOrbit, banregioDiff, problems, warnings }
}

function printPlan(plan, before, after, linked) {
  const { period, movs, entries, breakdowns } = plan
  console.log(`\n${PERIOD_NAME} (${PERIOD_ID})`)
  console.log(`Estado ${period.status} · líneas guardadas hoy: ${period.lines} -> ${entries.length} · tipo de cambio: ${period.exchange_rate ?? "(vacío)"} -> ${EXCHANGE_RATE}`)

  console.log("\nMOVIMIENTOS HOY:")
  for (const m of movs) console.log(`  ${m.bank_name} · ${m.agency} · ${fmt(m.amount)} · ${m.date}${m.staff_id ? " · separado por colaborador" : ""}`)

  console.log("\nMOVIMIENTOS DESPUÉS:")
  const line = (t, amount, date, tag = "") => console.log(`  ${t.bank} · ${t.agency} · ${fmt(amount)} ${t.code} · ${date}${tag}`)
  line(MOV.banregioA4R, MOV.banregioA4R.after, MOV.banregioA4R.date, ` (antes ${fmt(MOV.banregioA4R.before)}; ${BANREGIO_GROUPED.length} colaboradores)`)
  for (const i of breakdowns[MOV.banregioA4R.id].items) console.log(`     - ${i.name}: ${fmt(i.amount)}`)
  line(NEW_ENRIQUE, NEW_ENRIQUE.amount, NEW_ENRIQUE.date, " · NUEVO, separado: Enrique Guzmán")
  line(MOV.miguel, MOV.miguel.after, MOV.miguel.date, ` · separado: Miguel Sisco (fecha ${PAY_DATE} -> ${LATE_DATE}, monto igual)`)
  for (const t of [MOV.payoneer, MOV.dolarapp]) {
    line(t, t.after, t.date, ` (antes ${fmt(t.before)})`)
    for (const i of breakdowns[t.id].items) console.log(`     - ${i.name}: ${fmt(i.amount)} USD (= ${fmt(i.net_pay)} MXN / ${EXCHANGE_RATE})`)
  }

  console.log("\nBANREGIO pesos ***0044:")
  console.log(`  Orbit hoy: ${fmt(MOV.banregioA4R.before)} A4R + ${fmt(MOV.miguel.before)} MKTnDigital = ${fmt(plan.banregioOrbit)}`)
  console.log(`  Excel:     ${fmt(MOV.banregioA4R.after)} + ${fmt(ENRIQUE.net)} Enrique (A4R) + ${fmt(MIGUEL.net)} Miguel (MKTnDigital) = ${fmt(EXCEL_BANREGIO_TOTAL)}`)
  console.log(`  >>> DIFERENCIA ${fmt(plan.banregioDiff)}: PENDIENTE POR CONFIRMAR CON FINANZAS <<<`)

  console.log("\nTotales de la nómina:")
  console.log(`  bruto ${fmt(period.total_gross)} -> ${fmt(plan.totals.total_gross)}`)
  console.log(`  deducciones ${fmt(period.total_deductions)} -> ${fmt(plan.totals.total_deductions)}`)
  console.log(`  neto ${fmt(period.total_net)} -> ${fmt(plan.totals.total_net)}`)
  console.log(`  No pagados, fuera de las líneas: ${NOT_PAID.map((n) => n.name).join(", ")}`)

  console.log("\nSaldos (bank_account_balances):")
  for (const b of before) {
    const a = after.find((x) => x.id === b.id)
    console.log(`  ${b.bank_name} · ${b.agency}: ${fmt(b.balance)} -> ${fmt(a.balance)}`)
  }
  const shared = (list) => sum(list.filter((x) => BANREGIO_ROWS.includes(x.id)), (x) => x.balance)
  console.log(`  BANREGIO pesos ***0044 (total de la cuenta compartida): ${fmt(shared(before))} -> ${fmt(shared(after))}`)

  console.log("\nRegistros relacionados (no se crean ni cambian):")
  for (const b of linked.bonuses) console.log(`  Bono ${b.name}: ${fmt(b.amount)} · ${b.status} · fecha efectiva ${b.effective_date ?? "(vacía)"} · pagado ${b.paid_at ?? "-"}`)
  if (!linked.bonuses.length) console.log("  Bonos de Nancy y Sharon por 2,455.74: no existen")
  const heidyMatch = linked.heidy.filter((h) => cents(h.commission_amount) === cents(2352.93))
  console.log(
    `  Comisión de Heidy por 2,352.93: ${heidyMatch.length ? "existe" : "NO existe"}` +
      (linked.heidy.length ? ` (en la tabla de jun-ago: ${linked.heidy.map((h) => `${fmt(h.commission_amount)} ${h.status}`).join(", ")})` : ""),
  )
  for (const l of linked.loan) console.log(`  Abono de préstamo de Sharon: #${l.payment_number} ${fmt(l.amount)} · ${l.status} · ${l.payment_date} · ligado a esta nómina`)

  if (plan.warnings.length) {
    console.log("\nAvisos (no bloquean):")
    for (const w of plan.warnings) console.log(`  - ${w}`)
  }
  if (plan.problems.length) {
    console.log("\nNO SE PUEDE APLICAR:")
    for (const p of plan.problems) console.log(`  - ${p}`)
  } else console.log("\nValidaciones: todo cuadra.")
}

async function userIdByEmail(c, email) {
  if (!email || email === true) throw new Error("Falta --by=correo de quien autoriza")
  const { rows } = await c.query("select id from users where lower(email) = lower($1)", [email])
  if (!rows[0]) throw new Error(`No existe el usuario ${email}`)
  return rows[0].id
}

const BACKUP_DDL = `
  create schema if not exists fix_backup;
  create table if not exists fix_backup.payroll_jul2_2026_rebuild (
    id bigserial primary key,
    period_before jsonb not null,
    period_after jsonb not null,
    movements_before jsonb not null,
    movements_after jsonb not null,
    created_movement_id uuid not null,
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
    const { rows: open } = await c.query("select 1 from fix_backup.payroll_jul2_2026_rebuild where reverted_at is null")
    if (open.length) throw new Error("Ya hay una reconstrucción aplicada sin revertir")

    const { rows: pRows } = await c.query(`select ${PERIOD_COLS} from payroll_periods where id = $1 for update`, [PERIOD_ID])
    const periodBefore = pRows[0]
    if (Array.isArray(periodBefore.entries_snapshot) && periodBefore.entries_snapshot.length) throw new Error("La nómina ya tiene líneas guardadas")

    const { rows: mRows } = await c.query(
      `select id, amount, to_char(movement_date, 'YYYY-MM-DD') as movement_date, agency_id, bank_account_id, staff_id, breakdown
         from bank_movements where id = any($1::uuid[]) for update`,
      [EXISTING_IDS],
    )
    for (const t of Object.values(MOV)) {
      const m = mRows.find((x) => x.id === t.id)
      if (!m || cents(m.amount) !== cents(t.before) || m.movement_date !== PAY_DATE) throw new Error(`${t.bank} ${t.agency} cambió desde la vista previa`)
    }

    const periodAfter = { entries_snapshot: plan.entries, exchange_rate: EXCHANGE_RATE, ...plan.totals }
    await c.query(
      `update payroll_periods set entries_snapshot = $2, exchange_rate = $3,
              total_gross = $4, total_deductions = $5, total_net = $6, updated_at = now()
        where id = $1`,
      [PERIOD_ID, JSON.stringify(plan.entries), EXCHANGE_RATE, plan.totals.total_gross, plan.totals.total_deductions, plan.totals.total_net],
    )

    const now = new Date().toISOString()
    const movementsAfter = []
    for (const t of [MOV.banregioA4R, MOV.payoneer, MOV.dolarapp]) {
      const bd = { ...plan.breakdowns[t.id], rebuilt_at: now }
      await c.query("update bank_movements set amount = $2, breakdown = $3 where id = $1", [t.id, t.after, bd])
      movementsAfter.push({ id: t.id, amount: t.after, breakdown: bd })
    }
    await c.query("update bank_movements set movement_date = $2 where id = $1", [MOV.miguel.id, LATE_DATE])
    movementsAfter.push({ id: MOV.miguel.id, movement_date: LATE_DATE })

    const { rows: created } = await c.query(
      `insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description, reference,
                                   movement_date, source_type, source_id, created_by, staff_id)
       values ($1, $2, 'salida', 'nomina', $3, $4, $5, $6, 'payroll_period', $7, $8, $9)
       returning id`,
      [NEW_ENRIQUE.bankAccountId, plan.a4r.agency_id, NEW_ENRIQUE.amount, `Pago de nómina ${PERIOD_NAME} · ${ENRIQUE.name}`, PERIOD_NAME, LATE_DATE, PERIOD_ID, userId, ENRIQUE.id],
    )
    const createdId = created[0].id
    movementsAfter.push({ id: createdId, created: true, amount: NEW_ENRIQUE.amount, movement_date: LATE_DATE, staff_id: ENRIQUE.id })

    const { rows: check } = await c.query(
      `select id, amount, to_char(movement_date, 'YYYY-MM-DD') as d, agency_id,
              (select coalesce(sum((i->>'amount')::numeric), 0) from jsonb_array_elements(coalesce(breakdown->'items', '[]'::jsonb)) i) as items_sum
         from bank_movements where id = any($1::uuid[])`,
      [[MOV.banregioA4R.id, MOV.payoneer.id, MOV.dolarapp.id]],
    )
    for (const r of check) {
      const b = mRows.find((x) => x.id === r.id)
      if (cents(r.amount) !== cents(r.items_sum)) throw new Error(`El desglose de ${r.id} no suma el movimiento`)
      if (r.d !== b.movement_date || r.agency_id !== b.agency_id) throw new Error(`Cambió la fecha o la agencia de ${r.id}`)
    }
    const { rows: banregio } = await c.query(
      "select coalesce(sum(amount), 0) as total from bank_movements where source_type = 'payroll_period' and source_id = $1 and bank_account_id = any($2::uuid[])",
      [PERIOD_ID, BANREGIO_ROWS],
    )
    if (cents(banregio[0].total) !== cents(EXCEL_BANREGIO_TOTAL)) throw new Error(`BANREGIO quedó en ${banregio[0].total}, no ${EXCEL_BANREGIO_TOTAL}`)

    await c.query(
      `insert into fix_backup.payroll_jul2_2026_rebuild (period_before, period_after, movements_before, movements_after, created_movement_id, applied_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [periodBefore, periodAfter, JSON.stringify(mRows), JSON.stringify(movementsAfter), createdId, userId],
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
      { lines: plan.entries.length, exchange_rate: EXCHANGE_RATE, ...plan.totals, not_paid: NOT_PAID.map((n) => n.name), banregio_difference: plan.banregioDiff },
    )
    for (const t of [MOV.banregioA4R, MOV.payoneer, MOV.dolarapp])
      await audit(
        null,
        "bank_movement_amount_adjusted",
        { movement_id: t.id, bank: t.bank, agency: t.agency, amount: t.before },
        { movement_id: t.id, bank: t.bank, agency: t.agency, amount: t.after, items: plan.breakdowns[t.id].items.length },
      )
    await audit(MIGUEL.id, "bank_movement_date_changed", { movement_id: MOV.miguel.id, movement_date: PAY_DATE }, { movement_id: MOV.miguel.id, movement_date: LATE_DATE })
    await audit(ENRIQUE.id, "bank_movement_created", null, { movement_id: createdId, bank: NEW_ENRIQUE.bank, agency: NEW_ENRIQUE.agency, amount: NEW_ENRIQUE.amount, movement_date: LATE_DATE })

    await c.query("commit")
    console.log(`Aplicado. Movimiento nuevo de Enrique: ${createdId}`)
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
    const { rows } = await c.query("select * from fix_backup.payroll_jul2_2026_rebuild where reverted_at is null order by id desc limit 1 for update")
    const b = rows[0]
    if (!b) throw new Error("No hay reconstrucción aplicada")

    const { rows: cur } = await c.query(`select ${PERIOD_COLS} from payroll_periods where id = $1 for update`, [PERIOD_ID])
    if (cents(cur[0].total_net) !== cents(b.period_after.total_net)) throw new Error("La nómina cambió después de aplicar; revisar a mano")
    await c.query(
      `update payroll_periods set entries_snapshot = $2, exchange_rate = $3, total_gross = $4, total_deductions = $5, total_net = $6, updated_at = now() where id = $1`,
      [PERIOD_ID, b.period_before.entries_snapshot, b.period_before.exchange_rate, b.period_before.total_gross, b.period_before.total_deductions, b.period_before.total_net],
    )
    for (const m of b.movements_before)
      await c.query("update bank_movements set amount = $2, breakdown = $3, movement_date = $4 where id = $1", [m.id, m.amount, m.breakdown, m.movement_date])
    const del = await c.query("delete from bank_movements where id = $1 and staff_id = $2 and source_id = $3", [b.created_movement_id, ENRIQUE.id, PERIOD_ID])
    if (del.rowCount !== 1) throw new Error("No se encontró el movimiento nuevo de Enrique para quitarlo")

    await c.query("update fix_backup.payroll_jul2_2026_rebuild set reverted_by = $2, reverted_at = now() where id = $1", [b.id, userId])
    await c.query(
      `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
       values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
      [PERIOD_ID, reason, { kind: "payroll_rebuild_reverted", total_net: b.period_after.total_net }, { kind: "payroll_rebuild_reverted", total_net: b.period_before.total_net }, userId],
    )
    await c.query("commit")
    console.log("Revertido.")
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

const client = new pg.Client({ connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""), ssl: { rejectUnauthorized: false } })
await client.connect()
try {
  if (MODE === "revert") await revert(client)
  else {
    if (MODE === "preview") await client.query("begin read only")
    const plan = await buildPlan(client)
    const before = await balances(client)
    const linked = await linkedRecords(client)
    if (MODE === "preview") await client.query("rollback")
    printPlan(plan, before, projectBalances(before), linked)
    if (MODE === "apply") await apply(client, plan)
    else console.log("\nVista previa: no se cambió nada.")
  }
} finally {
  await client.end()
}
