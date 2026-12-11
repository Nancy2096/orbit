// Vista previa de "Corregir pago": aplica las funciones y las prueba DENTRO de una transacción
// que se deshace al final. No guarda nada.
// node --env-file-if-exists=/vercel/share/.env.project scripts/corregir_pago_nomina_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const { Client } = require("pg")

const results = []
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " · " + detail : ""}`)
}
const round = (n) => Math.round(Number(n) * 100) / 100

async function expectError(c, label, sql, params, fragment) {
  await c.query("savepoint t")
  try {
    await c.query(sql, params)
    check(label, false, "no falló")
  } catch (e) {
    check(label, e.message.includes(fragment), e.message)
  } finally {
    await c.query("rollback to savepoint t")
  }
}

const CORRECT = "select payroll_correct_staff_payment($1,$2,$3,$4,$5,$6,$7) r"
const REVERT = "select payroll_revert_staff_payment($1,$2,$3,$4,$5) r"
const REASON = "Vista previa: finanzas confirmó otra cuenta"
const ACTOR = "Vista Previa"

async function balances(c, ids) {
  const r = await c.query("select bank_account_id, balance from bank_account_balances where bank_account_id = any($1)", [ids])
  return Object.fromEntries(r.rows.map((x) => [x.bank_account_id, round(x.balance)]))
}

async function main() {
  const c = new Client({
    connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/[?&]sslmode=[^&]*/, ""),
    ssl: { rejectUnauthorized: false },
  })
  await c.connect()
  const sql = fs
    .readFileSync(path.join(__dirname, "corregir_pago_nomina_aplicar.sql"), "utf8")
    .replace(/^begin;$/m, "")
    .replace(/^commit;$/m, "")

  await c.query("begin")
  try {
    await c.query(sql)

    // Permisos de ejecución.
    const fns = [
      "payroll_check_payment_correction(uuid,text,text)",
      "payroll_correct_staff_payment(uuid,uuid,date,uuid,text,text,uuid)",
      "payroll_revert_staff_payment(uuid,uuid,text,text,uuid)",
    ]
    for (const f of fns) {
      const r = await c.query(
        `select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u,
                has_function_privilege('service_role', $1, 'execute') s`,
        [`public.${f}`],
      )
      check(`${f.split("(")[0]}: anon y authenticated sin ejecución, service_role sí`, !r.rows[0].a && !r.rows[0].u && r.rows[0].s)
    }

    const userOf = async (role) =>
      (await c.query(`select u.id from users u join roles r on r.id=u.role_id where r.name=$1 and coalesce(u.is_active,true) limit 1`, [role])).rows[0]?.id
    const admin = await userOf("superadmin")
    const fin = await userOf("finanzas")
    const outsider = await userOf("comercial")

    // ---------- Esquema nuevo ----------
    const nw = (await c.query(`select id, period_name from payroll_periods where status='paid' and not payroll_is_legacy(id) limit 1`)).rows[0]
    const cand = (
      await c.query(
        `select sp.staff_id, sp.actual_payment_date::text apd, m.id mid, m.amount, m.bank_account_id, m.agency_id, m.movement_date::text md,
                ba.currency_id, ba.agency_id acct_agency
           from payroll_staff_payments sp join bank_movements m on m.id=sp.bank_movement_id
           join bank_accounts ba on ba.id=m.bank_account_id
          where sp.period_id=$1 and sp.status<>'cancelled'
            and exists (select 1 from bank_accounts o where o.id<>ba.id and coalesce(o.is_active,true)
                         and o.currency_id=ba.currency_id and o.agency_id is not distinct from ba.agency_id)
          limit 1`,
        [nw.id],
      )
    ).rows[0]
    const target = (
      await c.query(
        `select id, bank_name from bank_accounts where id<>$1 and coalesce(is_active,true) and currency_id=$2 and agency_id is not distinct from $3 limit 1`,
        [cand.bank_account_id, cand.currency_id, cand.acct_agency],
      )
    ).rows[0]
    const otherCurrency = (
      await c.query(`select id from bank_accounts where coalesce(is_active,true) and currency_id<>$1 and agency_id is not distinct from $2 limit 1`, [
        cand.currency_id,
        cand.acct_agency,
      ])
    ).rows[0]
    console.log(`\nEsquema nuevo: ${nw.period_name}, movimiento ${round(cand.amount)} → ${target.bank_name}`)

    await expectError(c, "Usuario comercial no puede corregir", CORRECT, [nw.id, cand.staff_id, null, target.id, REASON, ACTOR, outsider], "Solo superadmin y finanzas")
    await expectError(c, "Motivo corto rechazado", CORRECT, [nw.id, cand.staff_id, null, target.id, "abc", ACTOR, fin], "al menos 5")
    await expectError(c, "Sin fecha ni banco rechazado", CORRECT, [nw.id, cand.staff_id, null, null, REASON, ACTOR, fin], "nueva fecha o el nuevo banco")
    await expectError(c, "Fecha futura rechazada", CORRECT, [nw.id, cand.staff_id, "2030-01-01", null, REASON, ACTOR, fin], "futura")
    await expectError(c, "Mismo banco y fecha rechazado", CORRECT, [nw.id, cand.staff_id, null, cand.bank_account_id, REASON, ACTOR, fin], "ya tiene esa fecha y ese banco")
    if (otherCurrency)
      await expectError(c, "Cuenta de otra moneda rechazada", CORRECT, [nw.id, cand.staff_id, null, otherCurrency.id, REASON, ACTOR, fin], "misma moneda")
    await expectError(c, "Revertir sin corrección previa rechazado", REVERT, [nw.id, cand.staff_id, REASON, ACTOR, fin], "no tiene una corrección de pago")

    const b0 = await balances(c, [cand.bank_account_id, target.id])
    const newDate = "2026-11-29"
    await c.query(CORRECT, [nw.id, cand.staff_id, newDate, target.id, REASON, ACTOR, fin])
    let m = (await c.query(`select bank_account_id, amount, movement_date::text md from bank_movements where id=$1`, [cand.mid])).rows[0]
    let p = (await c.query(`select actual_payment_date::text apd from payroll_staff_payments where period_id=$1 and staff_id=$2`, [nw.id, cand.staff_id])).rows[0]
    check("Nuevo: movimiento pasa al banco destino", m.bank_account_id === target.id)
    check("Nuevo: monto sin cambio", round(m.amount) === round(cand.amount))
    check("Nuevo: fecha del movimiento y del pago corregidas", m.md === newDate && p.apd === newDate)
    const b1 = await balances(c, [cand.bank_account_id, target.id])
    check(
      "Nuevo: saldos se mueven exactamente el monto",
      round(b1[cand.bank_account_id] - b0[cand.bank_account_id]) === round(cand.amount) && round(b0[target.id] - b1[target.id]) === round(cand.amount),
      `origen ${b0[cand.bank_account_id]} → ${b1[cand.bank_account_id]}, destino ${b0[target.id]} → ${b1[target.id]}`,
    )
    const a = (await c.query(`select action, reason, after from payroll_audit_log where period_id=$1 and staff_id=$2 order by created_at desc limit 1`, [nw.id, cand.staff_id])).rows[0]
    check("Nuevo: historial con motivo y nombre", a.action === "payment_corrected" && a.reason === REASON && a.after.actor_name === ACTOR)

    await c.query(REVERT, [nw.id, cand.staff_id, REASON, ACTOR, admin])
    m = (await c.query(`select bank_account_id, agency_id, amount, movement_date::text md from bank_movements where id=$1`, [cand.mid])).rows[0]
    p = (await c.query(`select actual_payment_date::text apd from payroll_staff_payments where period_id=$1 and staff_id=$2`, [nw.id, cand.staff_id])).rows[0]
    check(
      "Nuevo: revertir deja banco, agencia, fecha y monto como estaban",
      m.bank_account_id === cand.bank_account_id && m.agency_id === cand.agency_id && m.md === cand.md && round(m.amount) === round(cand.amount) && p.apd === cand.apd,
    )
    const b2 = await balances(c, [cand.bank_account_id, target.id])
    check("Nuevo: saldos regresan a los de antes", b2[cand.bank_account_id] === b0[cand.bank_account_id] && b2[target.id] === b0[target.id])
    await expectError(c, "Nuevo: no se puede revertir dos veces", REVERT, [nw.id, cand.staff_id, REASON, ACTOR, admin], "no tiene una corrección de pago")

    // ---------- Esquema anterior (línea dentro de un movimiento agrupado) ----------
    const lg = (
      await c.query(
        `select p.id pid, p.period_name, g.id gid, g.amount, g.bank_account_id, ba.currency_id, ba.agency_id, x->>'staff_id' staff_id, (x->>'amount')::numeric amt
           from payroll_periods p
           join bank_movements g on g.source_type='payroll_period' and g.source_id=p.id and g.staff_id is null
           join bank_accounts ba on ba.id=g.bank_account_id
           cross join lateral jsonb_array_elements(g.breakdown->'items') x
          where p.status='paid' and payroll_is_legacy(p.id) and jsonb_array_length(g.breakdown->'items') >= 2
            and (x->>'amount')::numeric > 0
            and not exists (select 1 from bank_movements s where s.source_type='payroll_period' and s.source_id=p.id and s.staff_id=(x->>'staff_id')::uuid)
            and (select count(*) from bank_movements g2 where g2.source_type='payroll_period' and g2.source_id=p.id and g2.staff_id is null
                   and exists (select 1 from jsonb_array_elements(g2.breakdown->'items') y where y->>'staff_id'=x->>'staff_id' and (y->>'amount')::numeric>0)) = 1
            and exists (select 1 from bank_accounts o where o.id<>ba.id and coalesce(o.is_active,true) and o.currency_id=ba.currency_id and o.agency_id is not distinct from ba.agency_id)
          limit 1`,
      )
    ).rows[0]
    const lgTarget = (
      await c.query(`select id, bank_name from bank_accounts where id<>$1 and coalesce(is_active,true) and currency_id=$2 and agency_id is not distinct from $3 limit 1`, [
        lg.bank_account_id,
        lg.currency_id,
        lg.agency_id,
      ])
    ).rows[0]
    console.log(`\nEsquema anterior: ${lg.period_name}, línea ${round(lg.amt)} de un movimiento de ${round(lg.amount)} → ${lgTarget.bank_name}`)
    const snap = async () =>
      (
        await c.query(
          `select id, bank_account_id, amount::text, movement_date::text, staff_id,
                  (select coalesce(jsonb_agg(x order by x->>'staff_id'), '[]'::jsonb) from jsonb_array_elements(breakdown->'items') x)::text items
             from bank_movements where source_type='payroll_period' and source_id=$1 order by id`,
          [lg.pid],
        )
      ).rows
    const before = JSON.stringify(await snap())
    const total = async () => round((await c.query(`select sum(amount) s from bank_movements where source_type='payroll_period' and source_id=$1`, [lg.pid])).rows[0].s)
    const t0 = await total()

    const r = (await c.query(CORRECT, [lg.pid, lg.staff_id, null, lgTarget.id, REASON, ACTOR, fin])).rows[0].r
    check("Anterior: separa la línea del movimiento agrupado", r.mode === "split")
    const split = (await c.query(`select bank_account_id, amount from bank_movements where id=$1`, [r.after.movement_id])).rows[0]
    const g = (await c.query(`select amount from bank_movements where id=$1`, [lg.gid])).rows[0]
    check("Anterior: la línea queda en el banco destino con su mismo monto", split.bank_account_id === lgTarget.id && round(split.amount) === round(lg.amt))
    check("Anterior: el agrupado baja exactamente ese monto", round(g.amount) === round(lg.amount - lg.amt))
    check("Anterior: total de la nómina sin cambio", (await total()) === t0)

    await c.query(REVERT, [lg.pid, lg.staff_id, REASON, ACTOR, fin])
    check("Anterior: revertir deja los movimientos idénticos", JSON.stringify(await snap()) === before)

    // Solo fecha, sin cambiar banco.
    await c.query(CORRECT, [lg.pid, lg.staff_id, "2026-10-01", null, REASON, ACTOR, fin])
    const sd = (await c.query(`select bank_account_id, movement_date::text md from bank_movements where source_type='payroll_period' and source_id=$1 and staff_id=$2`, [lg.pid, lg.staff_id])).rows[0]
    check("Anterior: solo fecha conserva el banco", sd.bank_account_id === lg.bank_account_id && sd.md === "2026-10-01")
    await c.query(REVERT, [lg.pid, lg.staff_id, REASON, ACTOR, fin])
    check("Anterior: revertir solo fecha deja todo idéntico", JSON.stringify(await snap()) === before)
  } finally {
    await c.query("rollback")
  }

  const left = await c.query(`select count(*)::int n from pg_proc where proname in ('payroll_correct_staff_payment','payroll_revert_staff_payment','payroll_check_payment_correction')`)
  check("Después de la vista previa no quedó ninguna función en la base", left.rows[0].n === 0)
  await c.end()

  const failed = results.filter((x) => !x.ok).length
  console.log(`\n${results.length - failed} de ${results.length} verificaciones pasan. Nada se guardó.`)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error("ERROR", e.message)
  process.exit(1)
})
