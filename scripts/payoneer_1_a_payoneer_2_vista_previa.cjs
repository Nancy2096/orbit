// Nóminas pagadas: vista previa del paso de Payoneer 1 a Payoneer 2.
// 1/3 VISTA PREVIA. Corre aplicar y revertir dentro de una transacción y la deshace al final:
// no guarda nada. Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/payoneer_1_a_payoneer_2_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const pg = require("pg")

const P1 = "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e"
const P2 = "fe68695f-bd31-4435-878e-59c6661a27d5"
const PERIODS = [
  "a2227b44-3c92-40d3-a81d-b575ba594c07",
  "8fa6ff1d-1eb0-43fb-824a-59b97f03f205",
  "308dee8d-08e3-470e-b5a6-462ef97edd1f",
]

const body = (file) =>
  fs
    .readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^\s*begin;\s*$/m, "")
    .replace(/^\s*commit;\s*$/m, "")

const results = []
let checks = 0
const check = (ok, label) => {
  checks += 1
  results.push(`${ok ? "OK   " : "FALLA"} ${label}`)
}

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows

const balances = async () => {
  const rows = await q(
    `select bank_account_id, balance from public.bank_account_balances where bank_account_id = any($1)`,
    [[P1, P2]],
  )
  const byId = Object.fromEntries(rows.map((r) => [r.bank_account_id, Number(r.balance)]))
  return { p1: byId[P1], p2: byId[P2] }
}

const payoneerMovements = () =>
  q(
    `select pp.period_name, b.bank_name, m.movement_date::text as fecha, m.amount::text as monto,
            coalesce(m.staff_id::text, 'consolidado') as colaborador, m.description
     from public.bank_movements m
     join public.bank_accounts b on b.id = m.bank_account_id
     left join public.payroll_staff_payments s on m.source_type = 'payroll_staff_payment' and s.id = m.source_id
     join public.payroll_periods pp on pp.id = coalesce(case when m.source_type = 'payroll_period' then m.source_id end, s.period_id)
     where m.bank_account_id = any($1) and m.category = 'nomina' and pp.id = any($2)
     order by pp.start_date, m.movement_date, m.description`,
    [[P1, P2], PERIODS],
  )

const desglose = () =>
  q(
    `select x.period_id, x.staff_id, sum(x.amount)::text as amount
     from (
       select m.source_id as period_id, (i->>'staff_id')::uuid as staff_id, (i->>'amount')::numeric as amount
       from public.bank_movements m, jsonb_array_elements(m.breakdown->'items') i
       where m.source_type = 'payroll_period' and m.staff_id is null and m.category = 'nomina' and m.source_id = any($1)
       union all
       select m.source_id, m.staff_id, m.amount from public.bank_movements m
       where m.source_type = 'payroll_period' and m.staff_id is not null and m.category = 'nomina' and m.source_id = any($1)
       union all
       select p.period_id, m.staff_id, m.amount from public.bank_movements m
       join public.payroll_staff_payments p on p.id = m.source_id
       where m.source_type = 'payroll_staff_payment' and m.category = 'nomina' and p.period_id = any($1)
     ) x group by 1, 2 order by 1, 2`,
    [PERIODS],
  )

const periodTotals = () =>
  q(
    `select pp.period_name, sum(m.amount)::text as total, count(*)::int as movimientos
     from public.bank_movements m
     left join public.payroll_staff_payments s on m.source_type = 'payroll_staff_payment' and s.id = m.source_id
     join public.payroll_periods pp on pp.id = coalesce(case when m.source_type = 'payroll_period' then m.source_id end, s.period_id)
     where m.bank_account_id = any($1) and m.category = 'nomina' and pp.id = any($2)
     group by pp.period_name, pp.start_date, m.bank_account_id
     order by pp.start_date`,
    [[P2], PERIODS],
  )

const fingerprint = async () =>
  (
    await q(`select
      (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.bank_movements t) as movements,
      (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.payroll_staff_payments t) as payments,
      (select count(*) from public.payroll_audit_log) as audit,
      (select count(*) from pg_tables where schemaname = 'fix_backup' and tablename like '%payoneer2_20261210') as backups`)
  )[0]

;(async () => {
  await client.connect()
  const fpStart = await fingerprint()
  const balStart = await balances()
  const movStart = await payoneerMovements()
  const desgloseStart = await desglose()

  await client.query("begin")
  try {
    await client.query(body("payoneer_1_a_payoneer_2_aplicar.sql"))
    const balApplied = await balances()
    const movApplied = await payoneerMovements()
    const desgloseApplied = await desglose()
    const totalsApplied = await periodTotals()
    const audit = await q(
      `select count(*)::int as n from public.payroll_audit_log where action = 'bank_movement_account_corrected' and created_at >= now()`,
    )

    check(Math.abs(balApplied.p1 - (balStart.p1 + 3238.8)) < 0.001, "Payoneer 1 sube 3,238.80")
    check(Math.abs(balApplied.p2 - (balStart.p2 - 3238.8)) < 0.001, "Payoneer 2 baja 3,238.80")
    check(JSON.stringify(desgloseApplied) === JSON.stringify(desgloseStart), "Desglose por nómina y colaborador idéntico (todas las cuentas)")
    check(movApplied.filter((m) => m.bank_name === "Payoneer 1").length === 0, "No quedan pagos de estas 3 nóminas en Payoneer 1")
    check(movApplied.filter((m) => m.bank_name === "Payoneer 2" && m.colaborador !== "consolidado").length === 10, "10 movimientos por colaborador en Payoneer 2")
    check(
      JSON.stringify(totalsApplied.map((t) => t.total)) === JSON.stringify(["1220.51", "698.10", "1320.19"]),
      "Totales en Payoneer 2: 1,220.51 / 698.10 / 1,320.19",
    )
    check(audit[0].n === 10, "10 registros en la bitácora")

    await client.query(body("payoneer_1_a_payoneer_2_revertir.sql"))
    const balReverted = await balances()
    const fpReverted = await fingerprint()
    check(balReverted.p1 === balStart.p1 && balReverted.p2 === balStart.p2, "Revertir: saldos iguales a los de antes")
    check(fpReverted.movements === fpStart.movements, "Revertir: movimientos bancarios idénticos a los de antes")
    check(fpReverted.backups === "0", "Revertir: borra el respaldo")

    console.log("\n== Saldos ==")
    console.table([
      { cuenta: "Payoneer 1 (A4R)", antes: balStart.p1.toFixed(2), despues: balApplied.p1.toFixed(2) },
      { cuenta: "Payoneer 2 (A4R)", antes: balStart.p2.toFixed(2), despues: balApplied.p2.toFixed(2) },
    ])
    console.log("\n== Movimientos de estas nóminas en Payoneer, antes ==")
    console.table(movStart.map(({ description, ...m }) => ({ ...m, descripcion: description })))
    console.log("\n== Después ==")
    console.table(movApplied.map(({ description, ...m }) => ({ ...m, descripcion: description })))
    console.log("\n== Totales por nómina en Payoneer 2, después ==")
    console.table(totalsApplied)
  } finally {
    await client.query("rollback")
  }

  const fpEnd = await fingerprint()
  check(JSON.stringify(fpEnd) === JSON.stringify(fpStart), "Después del rollback la base quedó idéntica (no se guardó nada)")

  console.log("\n== Verificaciones ==")
  console.log(results.join("\n"))
  const failed = results.filter((r) => r.startsWith("FALLA")).length
  console.log(`\n${checks - failed} de ${checks} verificaciones pasan.`)
  await client.end()
  process.exit(failed ? 1 : 0)
})().catch(async (e) => {
  console.error("ERROR:", e.message)
  try {
    await client.query("rollback")
  } catch {}
  process.exit(1)
})
