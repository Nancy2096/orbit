// Prueba que bank_transfers_2_aplicar.sql no bloquea ni cambia los movimientos que no son de traspaso.
// Corre cada flujo actual de main dos veces en la misma transacción (sin el SQL y con el SQL),
// compara el resultado y termina en ROLLBACK. Toma una huella antes y después.
// Uso: node --env-file=/vercel/share/.env.project scripts/bank_transfers_1b_otros_movimientos.cjs
const fs = require("fs")
const path = require("path")
const pg = require("pg")

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (s, p = []) => (await c.query(s, p)).rows
const one = async (s, p = []) => (await q(s, p))[0]

const TABLES = ["bank_movements", "expenses", "payroll_staff_payments", "payroll_audit_log", "payroll_periods"]
async function fingerprint() {
  const out = {}
  for (const t of TABLES) {
    const r = await one(
      `select count(*)::int n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from public.${t} x`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  out.bank_transfers = (await one(`select to_regclass('public.bank_transfers')::text r`)).r ?? "no existe"
  out.triggers_bank_movements = (
    await q(`select tgname from pg_trigger where tgrelid = 'public.bank_movements'::regclass and not tgisinternal order by 1`)
  )
    .map((r) => r.tgname)
    .join(", ")
  return out
}

const applySql = fs
  .readFileSync(path.join(__dirname, "bank_transfers_2_aplicar.sql"), "utf8")
  .replace(/^\s*begin;\s*$/im, "")
  .replace(/^\s*commit;\s*$/im, "")

// Columnas que cambian en cada corrida aunque el resultado sea el mismo.
const VOLATILE = new Set(["id", "created_at", "updated_at", "bank_movement_id"])
const clean = (rows) =>
  rows
    .map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !VOLATILE.has(k)))))
    .sort()

async function asUser(userId) {
  await q("set local role authenticated")
  await q(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: "authenticated" }),
  ])
}

async function runScenario(s) {
  await q("savepoint s")
  try {
    await s.run()
  } catch (e) {
    await q("rollback to savepoint s")
    await q("reset role")
    return { error: e.message, state: null }
  }
  await q("reset role")
  const state = await s.state()
  await q("rollback to savepoint s")
  return { error: null, state }
}

;(async () => {
  await c.connect()
  const before = await fingerprint()

  const FINANZAS = (
    await one(`select u.id from users u join roles r on r.id = u.role_id
                where r.name = 'finanzas' and u.is_active is not false limit 1`)
  ).id
  const expense = await one(
    `select id, bank_account_id from expenses where status <> 'paid' and bank_account_id is not null
      order by created_at desc limit 1`,
  )
  const newPeriod = await one(
    `select id from payroll_periods where status = 'paid' and not public.payroll_is_legacy(id)
      and exists (select 1 from payroll_staff_payments s where s.period_id = payroll_periods.id and s.bank_movement_id is not null)
      order by end_date desc limit 1`,
  )
  const staffPay = await one(
    `select s.staff_id, s.actual_payment_date::text d, m.bank_account_id, m.amount, m.breakdown, m.description
       from payroll_staff_payments s join bank_movements m on m.id = s.bank_movement_id
      where s.period_id = $1 and s.status = 'reconciled' limit 1`,
    [newPeriod.id],
  )
  const legacyPeriod = await one(
    `select id from payroll_periods p where status = 'paid' and public.payroll_is_legacy(id)
      and exists (select 1 from bank_movements m where m.source_type = 'payroll_period' and m.source_id = p.id)
      order by end_date desc limit 1`,
  )
  const manualAccount = expense.bank_account_id

  const expenseMovements = () =>
    q(`select * from bank_movements where source_type = 'expense' and source_id = $1`, [expense.id])

  const scenarios = [
    {
      name: "Pagar un gasto (navegador, como finanzas)",
      run: async () => {
        await asUser(FINANZAS)
        await q(`update expenses set status = 'paid', payment_date = current_date where id = $1`, [expense.id])
        const e = await one(
          `select e.*, a.agency_id from expenses e join bank_accounts a on a.id = e.bank_account_id where e.id = $1`,
          [expense.id],
        )
        await q(
          `insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description,
                                       reference, movement_date, source_type, source_id, created_by)
           values ($1, $2, 'salida', 'gasto', $3, $4, $5, $6, 'expense', $7, $8)`,
          [e.bank_account_id, e.agency_id, Math.abs(Number(e.total_amount)), `Pago de gasto ${e.expense_number || ""}`,
           e.expense_number, e.payment_date, e.id, FINANZAS],
        )
      },
      state: async () => ({
        expense: clean(await q(`select status, payment_date::text from expenses where id = $1`, [expense.id])),
        movements: clean(await expenseMovements()),
      }),
    },
    {
      name: "Editar y luego despagar ese gasto (update + delete de su salida)",
      run: async () => {
        await asUser(FINANZAS)
        await q(`update expenses set status = 'paid', payment_date = current_date where id = $1`, [expense.id])
        await q(
          `insert into bank_movements (bank_account_id, movement_type, category, amount, description, movement_date, source_type, source_id, created_by)
           values ($1, 'salida', 'gasto', 10, 'prueba', current_date, 'expense', $2, $3)`,
          [expense.bank_account_id, expense.id, FINANZAS],
        )
        await q(`update bank_movements set amount = 11 where source_type = 'expense' and source_id = $1`, [expense.id])
        await q(`update expenses set status = 'approved' where id = $1`, [expense.id])
        await q(`delete from bank_movements where source_type = 'expense' and source_id = $1`, [expense.id])
      },
      state: async () => ({
        expense: clean(await q(`select status from expenses where id = $1`, [expense.id])),
        movements: clean(await expenseMovements()),
      }),
    },
    {
      name: "Conciliar un colaborador de nómina (payroll_sync_staff_movement)",
      run: async () => {
        await q(
          `select public.payroll_sync_staff_movement($1, $2, $3, $4::date, $5, $6, $7, $8, $9)`,
          [newPeriod.id, staffPay.staff_id, FINANZAS, staffPay.d, staffPay.bank_account_id, staffPay.amount,
           staffPay.breakdown, staffPay.description, "prueba con rollback"],
        )
      },
      state: async () => ({
        payment: clean(
          await q(`select status, actual_payment_date::text from payroll_staff_payments where period_id = $1 and staff_id = $2`,
            [newPeriod.id, staffPay.staff_id]),
        ),
        movements: clean(
          await q(`select * from bank_movements where source_type = 'payroll_period' and source_id = $1 and staff_id = $2`,
            [newPeriod.id, staffPay.staff_id]),
        ),
      }),
    },
    {
      name: "Revertir una nómina del esquema anterior (navegador, como finanzas)",
      run: async () => {
        await asUser(FINANZAS)
        const r = await c.query(`delete from bank_movements where source_type = 'payroll_period' and source_id = $1`, [legacyPeriod.id])
        if (r.rowCount === 0) throw new Error("no borró ningún movimiento")
      },
      state: async () => ({
        movements: clean(await q(`select * from bank_movements where source_type = 'payroll_period' and source_id = $1`, [legacyPeriod.id])),
      }),
    },
    {
      name: "Registrar y borrar un movimiento manual (navegador, como finanzas)",
      run: async () => {
        await asUser(FINANZAS)
        const m = await one(
          `insert into bank_movements (bank_account_id, movement_type, category, amount, description, movement_date, created_by)
           values ($1, 'ingreso', 'manual', 123.45, 'prueba con rollback', current_date, $2) returning id`,
          [manualAccount, FINANZAS],
        )
        await q(`update bank_movements set amount = 120 where id = $1`, [m.id])
        await q(`delete from bank_movements where id = $1`, [m.id])
      },
      state: async () => ({
        movements: clean(await q(`select * from bank_movements where description = 'prueba con rollback'`)),
      }),
    },
  ]

  await q("begin")
  const results = []
  try {
    const without = []
    for (const s of scenarios) without.push(await runScenario(s))

    await q(applySql)
    await q("savepoint applied")

    for (const [i, s] of scenarios.entries()) {
      const withSql = await runScenario(s)
      const same = JSON.stringify(withSql) === JSON.stringify(without[i])
      const ok = same && !withSql.error
      results.push({
        caso: s.name,
        ok,
        detalle: ok
          ? "mismo resultado con y sin el SQL"
          : `sin SQL: ${without[i].error ?? "ok"} · con SQL: ${withSql.error ?? (same ? "ok" : "resultado distinto")}`,
      })
    }

    // Control: lo único que el trigger debe bloquear desde el navegador.
    await q("savepoint s")
    try {
      await asUser(FINANZAS)
      await q(
        `insert into bank_movements (bank_account_id, movement_type, category, amount, movement_date, source_type, source_id)
         values ($1, 'salida', 'traspaso', 1, current_date, 'bank_transfer', gen_random_uuid())`,
        [manualAccount],
      )
      results.push({ caso: "Control: insertar un movimiento de traspaso a mano", ok: false, detalle: "no lo bloqueó" })
    } catch (e) {
      results.push({ caso: "Control: insertar un movimiento de traspaso a mano", ok: /traspasos solo se crean/.test(e.message), detalle: e.message })
    }
    await q("rollback to savepoint s")
  } finally {
    await q("rollback")
  }

  const after = await fingerprint()
  console.table(results)
  console.log("Huella antes:", before)
  console.log("Huella después:", after)
  const unchanged = JSON.stringify(before) === JSON.stringify(after)
  const passed = results.filter((r) => r.ok).length
  console.log(`${passed}/${results.length} casos · base sin cambios: ${unchanged ? "sí" : "NO"}`)
  await c.end()
  process.exit(passed === results.length && unchanged ? 0 : 1)
})().catch(async (e) => {
  console.error(e)
  await c.end().catch(() => {})
  process.exit(1)
})
