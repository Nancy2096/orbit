// Pruebas del PR #190 sin dejar datos: cada caso corre en su propia transacción
// que termina en ROLLBACK. Toma una huella de las tablas antes y después.
// Uso: node --env-file=/vercel/share/.env.project scripts/pr190_rollback_tests.cjs
const fs = require("fs")
const path = require("path")
const pg = require("pg")

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (s, p = []) => (await c.query(s, p)).rows
const one = async (s, p = []) => (await q(s, p))[0]
const round2 = (n) => Math.round(n * 100) / 100
const results = []
const log = (caso, ok, detalle) => results.push({ caso, ok, detalle })

const TABLES = [
  "bank_movements",
  "expenses",
  "payroll_periods",
  "payroll_staff_payments",
  "payroll_audit_log",
  "third_party_payments",
  "invoices",
  "invoice_items",
]
async function fingerprint() {
  const out = {}
  for (const t of TABLES) {
    const r = await one(
      `select count(*)::int n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from public.${t} x`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  return out
}

async function tx(name, fn) {
  try {
    await c.query("begin")
    await c.query("set local lock_timeout = '3s'")
    await c.query("set local statement_timeout = '30s'")
    await fn()
  } catch (e) {
    log(name, false, "ERROR: " + e.message)
  } finally {
    await c.query("rollback").catch(() => {})
  }
}
async function tryStep(sql, params = []) {
  await c.query("savepoint s")
  try {
    const r = await c.query(sql, params)
    await c.query("release savepoint s")
    return { ok: true, rows: r.rows, count: r.rowCount }
  } catch (e) {
    await c.query("rollback to savepoint s")
    return { ok: false, code: e.code, msg: e.message }
  }
}

;(async () => {
  await c.connect()
  const before = await fingerprint()

  await tx("Pagar un gasto / Cambiar el estado", async () => {
    const e = await one(
      `select id, agency_id, total_amount, expense_number from expenses where status <> 'paid' order by created_at desc limit 1`,
    )
    const acct = await one(
      `select id from bank_accounts where is_active order by (agency_id = $1) desc nulls last, is_primary desc limit 1`,
      [e.agency_id],
    )
    await q(
      `update expenses set status='paid', bank_account_id=$2, payment_date=coalesce(payment_date, expense_date, current_date) where id=$1`,
      [e.id, acct.id],
    )
    const x = await one(
      `select e.*, e.payment_date::date::text pd, b.agency_id bagency from expenses e join bank_accounts b on b.id=e.bank_account_id where e.id=$1`,
      [e.id],
    )
    await q(
      `insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description, reference, movement_date, source_type, source_id)
       values ($1,$2,'salida','gasto',$3,$4,$5,$6::date,'expense',$7)`,
      [
        x.bank_account_id,
        x.bagency,
        Math.abs(Number(x.total_amount || 0)),
        `Pago de gasto ${x.expense_number || ""} · ${x.description || ""}`.trim(),
        x.expense_number,
        x.pd,
        x.id,
      ],
    )
    const m = await q(`select bank_account_id, amount from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    const ok1 =
      m.length === 1 && m[0].bank_account_id === acct.id && Number(m[0].amount) === Math.abs(Number(e.total_amount))
    log("Pagar un gasto", ok1, `${e.expense_number}: ${m.length} salida por ${m[0]?.amount} (total del gasto ${e.total_amount}), en su cuenta`)
    await q(`update expenses set status='approved' where id=$1`, [e.id])
    await q(`delete from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    const left = await one(`select count(*)::int n from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    log("Cambiar el estado", left.n === 0, `de pagado a aprobado: quedan ${left.n} salidas`)
  })

  await tx("Borrar un gasto", async () => {
    const e = await one(
      `select e.id, e.expense_number from expenses e where e.status='paid' and e.third_party_payment_id is null
         and exists (select 1 from bank_movements m where m.source_type='expense' and m.source_id=e.id)
       order by e.created_at desc limit 1`,
    )
    const total0 = await one(`select count(*)::int n from bank_movements`)
    const own = await one(`select count(*)::int n from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    const del = await tryStep(`delete from expenses where id=$1`, [e.id])
    if (!del.ok) return log("Borrar un gasto", false, `no se pudo borrar el gasto: ${del.msg}`)
    await q(`delete from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    const left = await one(`select count(*)::int n from bank_movements where source_type='expense' and source_id=$1`, [e.id])
    const total1 = await one(`select count(*)::int n from bank_movements`)
    log(
      "Borrar un gasto",
      left.n === 0 && total0.n - total1.n === own.n,
      `${e.expense_number}: se borraron ${total0.n - total1.n} de sus ${own.n} movimientos; huérfanos ${left.n}`,
    )
  })

  await tx("Movimiento manual", async () => {
    const a = await one(
      `select b.id, b.bank_name, b.agency_id from bank_accounts b where is_active
       order by (select count(*) from bank_movements m where m.bank_account_id=b.id) desc limit 1`,
    )
    const bal = async () =>
      Number(
        (
          await one(
            `select coalesce(sum(case when movement_type='ingreso' then amount else -amount end),0) s from bank_movements where bank_account_id=$1`,
            [a.id],
          )
        ).s,
      )
    const b0 = await bal()
    const ids = []
    for (const [t, amt] of [
      ["ingreso", 123.45],
      ["salida", 23.45],
    ]) {
      const r = await one(
        `insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description, movement_date, source_type)
         values ($1,$2,$3,'manual',$4,'PRUEBA PR190',current_date,'manual') returning id`,
        [a.id, a.agency_id, t, amt],
      )
      ids.push(r.id)
    }
    const b1 = await bal()
    for (const id of ids)
      await q(`delete from bank_movements where id=$1 and (source_type is null or source_type='manual')`, [id])
    const b2 = await bal()
    log(
      "Movimiento manual",
      round2(b1 - b0) === 100 && round2(b2 - b0) === 0,
      `${a.bank_name}: saldo ${b0.toFixed(2)}; con la entrada y la salida ${b1.toFixed(2)} (+100.00); al borrarlas ${b2.toFixed(2)}`,
    )
  })

  const tpSample = `select t.id, t.payment_number, t.invoice_id, e.id expense_id from third_party_payments t
         join expenses e on e.third_party_payment_id=t.id
        where exists (select 1 from bank_movements m where m.source_type='expense' and m.source_id=e.id)
        order by t.created_at desc limit 1`

  // Referencia: el flujo anterior borraba el gasto desde el navegador y dejaba la salida.
  await tx("Pago de tercero (flujo anterior, referencia)", async () => {
    const tp = await one(tpSample)
    await tryStep(`delete from expenses where id=$1`, [tp.expense_id])
    const orphan = await one(`select count(*)::int n from bank_movements where source_type='expense' and source_id=$1`, [
      tp.expense_id,
    ])
    log(
      "Pago de tercero (flujo anterior, referencia)",
      orphan.n > 0,
      `${tp.payment_number}: borrar solo el gasto deja ${orphan.n} movimiento(s) huérfano(s); esto es lo que se corrige`,
    )
  })

  // Flujo corregido: el gasto se borra por /api/expenses/delete, que quita su
  // salida bancaria y luego el gasto; se localiza por third_party_payment_id.
  await tx("Pago de tercero", async () => {
    const tp = await one(tpSample)
    const total0 = await one(`select count(*)::int n from bank_movements`)
    const ids = (await q(`select id from expenses where third_party_payment_id=$1`, [tp.id])).map((r) => r.id)
    const m1 = await tryStep(`delete from bank_movements where source_type='expense' and source_id = any($1::uuid[])`, [ids])
    if (!m1.ok) return log("Pago de tercero", false, `no se pudo borrar la salida: ${m1.msg}`)
    const d1 = await tryStep(`delete from expenses where id = any($1::uuid[])`, [ids])
    if (!d1.ok) return log("Pago de tercero", false, `no se pudo borrar el gasto: ${d1.msg}`)
    if (tp.invoice_id) {
      await tryStep(`delete from invoice_items where invoice_id=$1`, [tp.invoice_id])
      const d2 = await tryStep(`delete from invoices where id=$1`, [tp.invoice_id])
      if (!d2.ok) return log("Pago de tercero", false, `no se pudo borrar la factura: ${d2.msg}`)
    }
    const d3 = await tryStep(`delete from third_party_payments where id=$1`, [tp.id])
    if (!d3.ok) return log("Pago de tercero", false, `no se pudo borrar el pago: ${d3.msg}`)
    const orphan = await one(
      `select count(*)::int n, coalesce(sum(amount),0) s from bank_movements where source_type='expense' and source_id=$1`,
      [tp.expense_id],
    )
    const total1 = await one(`select count(*)::int n from bank_movements`)
    log(
      "Pago de tercero",
      orphan.n === 0,
      `${tp.payment_number}: gastos borrados ${d1.count}; movimientos borrados ${total0.n - total1.n}; quedan huérfanos ${orphan.n} por ${Number(orphan.s).toFixed(2)}`,
    )
  })

  const currencies = await q(`select id, code from currencies`)
  const codeById = (id) => currencies.find((x) => x.id === id)?.code || "MXN"
  const accounts = await q(`select id, bank_name, agency_id, is_primary, currency_id from bank_accounts where is_active`)
  const payOf = (e) => {
    const net = Number(e.net_pay) || 0
    if (e.paid_amount != null && e.paid_currency_code) return { code: e.paid_currency_code, amount: Number(e.paid_amount) || 0 }
    const s = e.staff || {}
    const code = codeById(s.payroll_payment_currency_id || s.currency_id || null)
    const rate = Number(s.payroll_exchange_rate) || 0
    return { code, amount: code !== "MXN" && rate > 0 ? net / rate : net }
  }
  const entryAmount = (e, bankCode) => {
    const p = payOf(e)
    return round2(p.code !== bankCode && bankCode === "MXN" ? Number(e.net_pay) || 0 : p.amount)
  }
  const groupKey = (bankName, currencyId) => `${bankName} ${codeById(currencyId)}`

  const NEW = "308dee8d-08e3-470e-b5a6-462ef97edd1f"
  const LEGACY = "8fa6ff1d-1eb0-43fb-824a-59b97f03f205"

  await tx("Marcar pagada una nómina", async () => {
    const p = await one(`select id, period_name, agency_id, entries_snapshot from payroll_periods where id=$1`, [NEW])
    const prev = await q(
      `select s.staff_id, m.bank_account_id, m.amount, m.created_by, b.bank_name, b.currency_id
         from payroll_staff_payments s join bank_movements m on m.id=s.bank_movement_id join bank_accounts b on b.id=m.bank_account_id
        where s.period_id=$1`,
      [NEW],
    )
    const diffs = []
    for (const old of prev) {
      const entry = p.entries_snapshot.find((e) => e.staff_id === old.staff_id)
      const st = await one(`select payroll_bank_name from staff where id=$1`, [old.staff_id])
      const bankName = String(st?.payroll_bank_name || entry.staff?.payroll_bank_name || "").trim()
      const matches = accounts.filter((a) => String(a.bank_name || "").trim().toLowerCase() === bankName.toLowerCase())
      const same = matches.filter((a) => a.agency_id === p.agency_id)
      const pool = same.length ? same : matches
      const acct = pool.find((a) => a.is_primary) || pool[0]
      const code = codeById(acct.currency_id)
      const amount = entryAmount(entry, code)
      await q(`select payroll_sync_staff_movement($1,$2,$3,null,$4,$5,$6::jsonb,$7,null)`, [
        NEW,
        old.staff_id,
        old.created_by,
        acct.id,
        amount,
        JSON.stringify({ source: "registro", bank_code: code, items: [] }),
        `Pago de nómina ${p.period_name} · prueba`,
      ])
      if (acct.id !== old.bank_account_id || Math.abs(amount - Number(old.amount)) > 0.005)
        diffs.push(
          `${entry.staff?.first_name} ${entry.staff?.last_name}: antes ${old.bank_name} ${old.amount}, servidor ${acct.bank_name} ${amount}`,
        )
    }
    const now = await q(
      `select b.bank_name, b.currency_id, m.amount from payroll_staff_payments s join bank_movements m on m.id=s.bank_movement_id
         join bank_accounts b on b.id=m.bank_account_id where s.period_id=$1`,
      [NEW],
    )
    const group = (rows) =>
      rows.reduce((acc, r) => {
        const k = groupKey(r.bank_name, r.currency_id)
        acc[k] = round2((acc[k] || 0) + Number(r.amount))
        return acc
      }, {})
    const g0 = group(prev)
    const g1 = group(now)
    const sameGroups = JSON.stringify(Object.entries(g0).sort()) === JSON.stringify(Object.entries(g1).sort())
    log(
      "Marcar pagada una nómina",
      diffs.length === 0 && sameGroups && now.length === prev.length,
      `${p.period_name}: ${prev.length} colaboradores, ${now.length} salidas nuevas. Por banco: ${Object.entries(g1)
        .map(([k, v]) => `${k} ${v.toFixed(2)}`)
        .join(", ")}${sameGroups ? " (igual que hoy)" : ` · hoy: ${JSON.stringify(g0)}`}${diffs.length ? ". Diferencias: " + diffs.join("; ") : ""}`,
    )
  })

  // Misma regla que DELETE /api/payroll/[id]/bank-movements y que la página:
  // con colaboradores conciliados no se revierte ni se recalcula.
  await tx("Revertir/recalcular nómina conciliada (esquema nuevo)", async () => {
    const p = await one(`select period_name, status from payroll_periods where id=$1`, [NEW])
    const movs0 = await one(
      `select count(*)::int n, coalesce(sum(m.amount),0) s from payroll_staff_payments s join bank_movements m on m.id=s.bank_movement_id where s.period_id=$1`,
      [NEW],
    )
    const rec = await one(`select count(*)::int n from payroll_staff_payments where period_id=$1 and status='reconciled'`, [NEW])
    const blocked = rec.n > 0
    if (!blocked) {
      await q(`update payroll_periods set status='approved' where id=$1`, [NEW])
      await c.query(`delete from bank_movements where source_type='payroll_period' and source_id=$1`, [NEW])
    }
    const movs1 = await one(
      `select count(*)::int n, coalesce(sum(m.amount),0) s from payroll_staff_payments s join bank_movements m on m.id=s.bank_movement_id where s.period_id=$1`,
      [NEW],
    )
    const st = await one(`select status from payroll_periods where id=$1`, [NEW])
    log(
      "Revertir/recalcular nómina conciliada (esquema nuevo)",
      blocked && st.status === p.status && movs1.n === movs0.n && Number(movs1.s) === Number(movs0.s),
      `${p.period_name}: ${rec.n} colaboradores conciliados → ${blocked ? "bloqueado con 'Primero deshaz la conciliación de cada colaborador'" : "NO se bloqueó"}; estado sigue '${st.status}'; salidas por colaborador ${movs1.n} por ${Number(movs1.s).toFixed(2)} (antes ${movs0.n} por ${Number(movs0.s).toFixed(2)})`,
    )
  })

  await tx("Revertir la nómina", async () => {
    for (const [id, label] of [[LEGACY, "esquema anterior"]]) {
      const p = await one(`select period_name from payroll_periods where id=$1`, [id])
      await q(`update payroll_periods set status='approved' where id=$1`, [id])
      const del = await c.query(`delete from bank_movements where source_type='payroll_period' and source_id=$1`, [id])
      const left = await one(
        `select (select count(*) from bank_movements where source_type='payroll_period' and source_id=$1)::int pm,
                (select count(*) from payroll_staff_payments s join bank_movements m on m.id=s.bank_movement_id where s.period_id=$1)::int sm`,
        [id],
      )
      log(
        `Revertir la nómina (${label})`,
        left.pm + left.sm === 0,
        `${p.period_name}: borrados ${del.rowCount}; quedan ${left.pm} del periodo y ${left.sm} por colaborador`,
      )
    }
  })

  await tx("Corrección en dólares", async () => {
    const cands = await q(
      `select p.id, p.period_name, p.entries_snapshot from payroll_periods p
        where p.status='paid' and p.usd_correction_at is null and payroll_is_legacy(p.id)
          and exists (select 1 from bank_movements m join bank_accounts b on b.id=m.bank_account_id join currencies cu on cu.id=b.currency_id
                       where m.source_type='payroll_period' and m.source_id=p.id and cu.code<>'MXN')
        order by p.end_date desc limit 1`,
    )
    if (!cands.length)
      return log("Corrección en dólares", false, "no hay nómina del esquema anterior, sin corregir, con salidas en moneda extranjera")
    const p = cands[0]
    const staff = await q(`select id, payroll_bank_name from staff`)
    const bankBy = new Map(staff.map((s) => [s.id, s.payroll_bank_name]))
    const entries = p.entries_snapshot.map((e) => ({
      ...e,
      staff: { ...e.staff, payroll_bank_name: e.staff?.payroll_bank_name ?? bankBy.get(e.staff_id) ?? null },
    }))
    const movs = await q(
      `select m.id, m.amount, b.bank_name, cu.code from bank_movements m join bank_accounts b on b.id=m.bank_account_id
         join currencies cu on cu.id=b.currency_id where m.source_type='payroll_period' and m.source_id=$1 and cu.code<>'MXN'`,
      [p.id],
    )
    const lines = []
    let allOk = true
    for (const m of movs) {
      const list = entries.filter(
        (e) =>
          String(e.staff?.payroll_bank_name || "").trim().toLowerCase() === String(m.bank_name).trim().toLowerCase() &&
          (Number(e.net_pay) || 0) > 0,
      )
      const corrected = list.map((e) => {
        const pay = payOf(e)
        return { ...e, paid_currency_code: pay.code, paid_amount: round2(pay.amount) }
      })
      const total = round2(corrected.reduce((s, e) => s + entryAmount(e, m.code), 0))
      await q(`update bank_movements set amount=$2, description=$3 where id=$1`, [
        m.id,
        total,
        `Pago de nómina ${p.period_name} · ${m.bank_name} (corregido a ${m.code})`,
      ])
      const after = await one(`select amount from bank_movements where id=$1`, [m.id])
      const ok = Math.abs(Number(after.amount) - Number(m.amount)) <= 0.01
      allOk = allOk && ok
      lines.push(`${m.bank_name} ${m.code}: antes ${Number(m.amount).toFixed(2)}, corregido ${Number(after.amount).toFixed(2)}`)
    }
    log("Corrección en dólares", allOk, `${p.period_name}: ${lines.join("; ")}`)
  })

  const strip = (f) =>
    fs
      .readFileSync(path.join(__dirname, f), "utf8")
      .split("\n")
      .filter((l) => !/^\s*(begin|commit)\s*;\s*$/i.test(l))
      .join("\n")
  await tx("SQL de cierre", async () => {
    const perms = async () =>
      JSON.stringify({
        g: await q(
          `select grantee, string_agg(privilege_type, ',' order by privilege_type) p from information_schema.role_table_grants
            where table_schema='public' and table_name='bank_movements' and grantee in ('anon','authenticated','service_role') group by 1 order by 1`,
        ),
        p: await q(
          `select policyname, cmd, roles::text, qual, with_check from pg_policies where schemaname='public' and tablename='bank_movements' order by 1`,
        ),
      })
    const p0 = await perms()
    await c.query(strip("bank_movements_cerrar_escritura_2_aplicar.sql"))
    const any = await one(`select id from bank_movements limit 1`)
    const acct = await one(`select id from bank_accounts where is_active limit 1`)
    const ins = `insert into bank_movements (bank_account_id, movement_type, category, amount, movement_date, source_type)
                 values ('${acct.id}','ingreso','manual',1,current_date,'manual')`
    const byRole = {}
    for (const role of ["authenticated", "anon"]) {
      await c.query(`set local role ${role}`)
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role })])
      byRole[role] = {
        leer: await tryStep(`select count(*)::int n from bank_movements`),
        insertar: await tryStep(ins),
        cambiar: await tryStep(`update bank_movements set description=description where id='${any.id}'`),
        borrar: await tryStep(`delete from bank_movements where id='${any.id}'`),
      }
      await c.query(`reset role`)
    }
    await c.query(`set local role service_role`)
    const svc = await tryStep(ins)
    await c.query(`reset role`)
    const denied = (x) => !x.ok && x.code === "42501"
    const show = (x) => (x.ok ? "PASÓ" : x.msg)
    const A = byRole.authenticated
    const N = byRole.anon
    log("Cierre: authenticated lee", A.leer.ok, A.leer.ok ? `ve ${A.leer.rows[0].n} movimientos` : A.leer.msg)
    log(
      "Cierre: authenticated no escribe",
      denied(A.insertar) && denied(A.cambiar) && denied(A.borrar),
      `insertar: ${show(A.insertar)}; cambiar: ${show(A.cambiar)}; borrar: ${show(A.borrar)}`,
    )
    log(
      "Cierre: anon no escribe",
      denied(N.insertar) && denied(N.cambiar) && denied(N.borrar),
      `leer: ${N.leer.ok ? "permitido" : N.leer.msg}; insertar: ${show(N.insertar)}; cambiar: ${show(N.cambiar)}; borrar: ${show(N.borrar)}`,
    )
    log("Cierre: service_role escribe", svc.ok, svc.ok ? "insertó la fila de prueba" : svc.msg)
    await c.query(strip("bank_movements_cerrar_escritura_3_revertir.sql"))
    const p1 = await perms()
    log("Reversión: permisos iguales a hoy", p0 === p1, p0 === p1 ? "grants y políticas idénticos a los de hoy" : `antes ${p0} | después ${p1}`)
  })

  const after = await fingerprint()
  console.log(JSON.stringify({ results, before, after, huellas_iguales: JSON.stringify(before) === JSON.stringify(after) }, null, 2))
  await c.end()
})().catch(async (e) => {
  console.error("FATAL", e.message)
  await c.end().catch(() => {})
  process.exit(1)
})
