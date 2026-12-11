// Vista previa (no guarda nada): aplica y revierte la corrección de comisiones de Heidy en la
// nómina 2nda Quincena Octubre 2026 dentro de una transacción, verifica y hace ROLLBACK.
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/nomina_oct2_heidy_comisiones_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const { Client } = require("pg")

const PERIOD = "a2227b44-3c92-40d3-a81d-b575ba594c07"
const MOV = "f193016e-dbb3-42f5-b285-68c61539ba15"
const DOLARAPP = "b163b899-93cd-499d-b073-d6d904a183b5"
const HEIDY = "0196feab-ea27-4577-97e9-65777425fb2f"
const IBETH = "a3bf8c40-dc5e-4704-9df7-19e6c5b09826"
const YISETH = "ed147ef1-4910-4eb8-8688-7f895297bfc2"
const PAYMENTS = {
  "02f81d48-5604-43e9-86af-6520b49738ce": ["PAG-2026-00057", "100.00", "MXN"],
  "af65d892-9d19-4fc6-9313-5af30aa1ec74": ["PAG-2026-00066", "520.00", "MXN"],
  "680686fa-32ca-44ab-897e-b1945abb3024": ["PAG-2026-00053", "50.01", "USD"],
  "2a90b1d6-cc5e-4622-b4f5-435a817379f7": ["PAG-2026-00054", "50.01", "USD"],
}
const stripTx = (sql) => sql.replace(/^\s*(begin|commit);\s*$/gim, "")
const read = (f) => stripTx(fs.readFileSync(path.join(__dirname, f), "utf8"))

let passed = 0
let failed = 0
const check = (label, ok, detail = "") => {
  if (ok) passed++
  else failed++
  console.log(`${ok ? "OK  " : "FALLA"} ${label}${detail ? ` — ${detail}` : ""}`)
}

async function main() {
  const client = new Client({
    connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/[?&]sslmode=[^&]*/, ""),
    ssl: { rejectUnauthorized: false },
  })
  await client.connect()
  const q = (sql, params) => client.query(sql, params).then((r) => r.rows)
  const period = async () =>
    (await q(`select entries_snapshot, total_gross::text, total_deductions::text, total_net::text from payroll_periods where id=$1`, [PERIOD]))[0]
  const mov = async () => (await q(`select amount::text, movement_date::text d, breakdown, bank_account_id from bank_movements where id=$1`, [MOV]))[0]
  const balance = async () => (await q(`select balance::text from bank_account_balances where bank_account_id=$1`, [DOLARAPP]))[0].balance
  const otherMovs = async () =>
    (await q(`select count(*)::int n, coalesce(sum(amount),0)::text s, string_agg(id::text||movement_date::text, ',' order by id) k from bank_movements where source_id=$1 and id<>$2`, [PERIOD, MOV]))[0]
  const money = async () =>
    (await q(`select (select sum(amount) from payments)::text p, (select sum(total_amount)::text||'/'||sum(paid_amount)::text from invoices) i`))[0]
  const otherComms = async () =>
    (await q(`select string_agg(id::text||status||coalesce(paid_at::text,''), ',' order by id) k from commissions where staff_id in ($1,$2)`, [IBETH, YISETH]))[0].k
  const histCount = async () => (await q(`select count(*)::int n from payroll_history where payroll_period_id=$1`, [PERIOD]))[0].n
  const nonHeidy = (snap) => JSON.stringify(snap.filter((e) => e.staff_id !== HEIDY))

  await q("begin")
  try {
    const pBefore = await period()
    const mBefore = await mov()
    const balBefore = await balance()
    const othersBefore = await otherMovs()
    const moneyBefore = await money()
    const commOthersBefore = await otherComms()
    const histBefore = await histCount()

    try {
      await q(read("nomina_oct2_heidy_comisiones_aplicar.sql"))
      check("Corrección aplicada sin errores", true)
    } catch (e) {
      check("Corrección aplicada sin errores", false, e.message)
      throw e
    }

    const comms = await q(
      `select c.payment_id, c.status, c.commission_amount::text amt, cu.code, c.paid_at, c.period_date::text pd, c.payroll_detail_id, c.paid_outside_payroll
         from commissions c left join currencies cu on cu.id=c.currency_id where c.staff_id=$1 and c.payment_id = any($2)`,
      [HEIDY, Object.keys(PAYMENTS)],
    )
    check("Se crean 4 comisiones de Heidy, una por pago", comms.length === 4, `${comms.length}`)
    check(
      "Montos y monedas: Abrek 100 MXN, Karrom 520 MXN, Garnier 50.01 + 50.01 USD",
      comms.every((c) => PAYMENTS[c.payment_id][1] === c.amt && PAYMENTS[c.payment_id][2] === c.code),
      comms.map((c) => `${PAYMENTS[c.payment_id][0]} ${c.amt} ${c.code}`).join(", "),
    )
    check(
      "Todas pagadas el 30/10/2026, dentro de nómina",
      comms.every((c) => c.status === "paid" && new Date(c.paid_at).toISOString().startsWith("2026-10-30") && !c.paid_outside_payroll),
    )
    check("Fecha de cada comisión = fecha de su pago (octubre)", comms.every((c) => c.pd.startsWith("2026-10-")))

    const pAfter = await period()
    const heidy = pAfter.entries_snapshot.find((e) => e.staff_id === HEIDY)
    const items = heidy.commissionItems || []
    const itemsMxn = items.reduce((s, c) => s + Number(c.commission_amount), 0).toFixed(2)
    check(
      "Desglose de Heidy: comisiones 2,570.39, neto 9,570.39",
      Number(heidy.commissions) === 2570.39 && Number(heidy.net_pay) === 9570.39 && Number(heidy.gross_pay) === 9570.39,
      `${heidy.commissions} / ${heidy.net_pay}`,
    )
    check("Las 4 aparecen como Comisiones servicios y suman 2,570.39", items.length === 4 && items.every((c) => c.payment_id) && itemsMxn === "2570.39", itemsMxn)
    check("Las otras 23 colaboradoras del desglose no cambian", nonHeidy(pAfter.entries_snapshot) === nonHeidy(pBefore.entries_snapshot) && pAfter.entries_snapshot.length === pBefore.entries_snapshot.length)
    check(
      "Totales del periodo suben 2,570.39 (neto 164,341.00 → 166,911.39)",
      pAfter.total_net === "166911.39" && pAfter.total_gross === "167411.39" && pAfter.total_deductions === pBefore.total_deductions,
      `${pBefore.total_net} → ${pAfter.total_net}`,
    )

    const mAfter = await mov()
    const it = Object.fromEntries(mAfter.breakdown.items.map((i) => [i.staff_id, i]))
    const itB = Object.fromEntries(mBefore.breakdown.items.map((i) => [i.staff_id, i]))
    check("Movimiento de DolarApp: 751.28 → 883.09 USD, fecha 30/10/2026", mAfter.amount === "883.09" && mAfter.d === "2026-10-30", `${mBefore.amount} ${mBefore.d} → ${mAfter.amount} ${mAfter.d}`)
    check("Heidy en el desglose del movimiento: 490.78 USD (neto 9,570.39)", it[HEIDY].amount === 490.78 && it[HEIDY].net_pay === 9570.39)
    check(
      "Ibeth sigue con 192.31 y nota de depósito en la cuenta de Heidy",
      it[IBETH].amount === 192.31 && it[IBETH].note === "Depositado en la cuenta de Heidy Bernal",
    )
    check("Yiseth sigue con 200.00 sin cambios", JSON.stringify(it[YISETH]) === JSON.stringify(itB[YISETH]))
    const itemsSum = mAfter.breakdown.items.reduce((s, i) => s + i.amount, 0).toFixed(2)
    check("El desglose del movimiento suma el monto del movimiento", itemsSum === mAfter.amount, itemsSum)
    const balAfter = await balance()
    check("Saldo de DolarApp A4R baja 131.81", (Number(balBefore) - Number(balAfter)).toFixed(2) === "131.81", `${balBefore} → ${balAfter}`)
    const othersAfter = await otherMovs()
    check("Los demás movimientos de esta nómina no cambian", JSON.stringify(othersAfter) === JSON.stringify(othersBefore), `${othersAfter.n} movimientos`)
    check("Facturas y abonos no cambian", JSON.stringify(await money()) === JSON.stringify(moneyBefore))
    check("Comisiones de Ibeth y Yiseth no se tocan (incluida la de 300 pendiente)", (await otherComms()) === commOthersBefore)
    check("Una entrada nueva en el historial de la nómina", (await histCount()) === histBefore + 1)
    const priv = (await q(`select bool_or(has_table_privilege(r,t,'select')) x from unnest(array['anon','authenticated']) r, unnest(array['fix_backup.payroll_oct2_heidy_period_20261211','fix_backup.payroll_oct2_heidy_movement_20261211','fix_backup.payroll_oct2_heidy_commission_ids_20261211']) t`))[0].x
    check("anon y authenticated no leen el respaldo", !priv)

    await q("savepoint twice")
    try {
      await q(read("nomina_oct2_heidy_comisiones_aplicar.sql"))
      check("No se puede aplicar dos veces", false, "no dio error")
    } catch (e) {
      check("No se puede aplicar dos veces", /ya se aplicó/.test(e.message), e.message)
    }
    await q("rollback to savepoint twice")

    await q(read("nomina_oct2_heidy_comisiones_revertir.sql"))
    const commGone = (await q(`select count(*)::int n from commissions where staff_id=$1 and payment_id = any($2)`, [HEIDY, Object.keys(PAYMENTS)]))[0].n
    check("Revertir borra las 4 comisiones", commGone === 0)
    const pRev = await period()
    check("Revertir deja la nómina como antes", JSON.stringify(pRev) === JSON.stringify(pBefore))
    const mRev = await mov()
    check("Revertir deja el movimiento como antes", JSON.stringify(mRev) === JSON.stringify(mBefore))
    check("Revertir deja el saldo como antes", (await balance()) === balBefore)
    check("Revertir quita la entrada del historial", (await histCount()) === histBefore)
    const bak = (await q(`select to_regclass('fix_backup.payroll_oct2_heidy_period_20261211')::text a, to_regclass('fix_backup.payroll_oct2_heidy_movement_20261211')::text b, to_regclass('fix_backup.payroll_oct2_heidy_commission_ids_20261211')::text c`))[0]
    check("La reversión quita los respaldos", !bak.a && !bak.b && !bak.c)
  } finally {
    await q("rollback")
    await client.end()
  }
  console.log(`\n${passed} de ${passed + failed} verificaciones pasaron. No se guardó nada (ROLLBACK).`)
  if (failed) process.exit(1)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
