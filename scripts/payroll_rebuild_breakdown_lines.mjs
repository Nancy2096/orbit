// Reconstruye el desglose por colaborador (breakdown.items) de los movimientos agrupados de
// nóminas pagadas con el esquema anterior que no lo tienen, a partir de entries_snapshot.
//
// Reglas:
// - Por nómina y banco compara la suma reconstruida con el monto del movimiento.
//   Solo aplica las que cuadran exactamente al centavo. Las demás no se tocan y se reportan.
// - Nunca cambia montos ni fechas de movimientos: solo escribe breakdown.
// - Respaldo en fix_backup.payroll_breakdown_rebuild y registro en payroll_audit_log.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/payroll_rebuild_breakdown_lines.mjs
//       Vista previa (solo lectura, por defecto).
//   ... --apply --by=correo@dominio --reason="..."
//       Aplica las que cuadran. Requiere aprobación previa.
//   ... --revert --by=correo@dominio --reason="..."
//       Restaura el breakdown anterior de lo aplicado (si nadie lo cambió después).
//   --json  imprime el reporte en JSON.

import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"

const round2 = (n) => Math.round(n * 100) / 100
const cents = (n) => Math.round(Number(n) * 100)

// Mismo cálculo que lib/payroll-currency.ts (getEntryPayment) y
// lib/payroll-bank-breakdown.ts (buildPayrollBreakdownItems).
function entryPayment(e, codeById) {
  const net = Number(e.net_pay) || 0
  if (e.paid_amount != null && e.paid_currency_code) {
    const paid = Number(e.paid_amount) || 0
    return { code: e.paid_currency_code, rate: paid > 0 ? net / paid : 0, amount: paid }
  }
  const s = e.staff || {}
  const code = codeById(s.payroll_payment_currency_id || s.currency_id || null)
  const rate = Number(s.payroll_exchange_rate) || 0
  const convert = code !== "MXN" && rate > 0
  return { code, rate: convert ? rate : 0, amount: convert ? net / rate : net }
}

function buildItems(entries, bankCode, codeById) {
  return entries
    .filter((e) => (Number(e.net_pay) || 0) > 0)
    .map((e) => {
      const pay = entryPayment(e, codeById)
      const net = Number(e.net_pay) || 0
      const useNet = pay.code !== bankCode && bankCode === "MXN"
      return {
        staff_id: e.staff_id,
        name: `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.replace(/\s+/g, " ").trim() || "Colaborador",
        net_pay: round2(net),
        pay_code: useNet ? "MXN" : pay.code,
        rate: useNet ? 0 : round2(pay.rate * 10000) / 10000,
        amount: round2(useNet ? net : pay.amount),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name, "es"))
}

const norm = (s) => String(s || "").trim().toLowerCase()

async function buildPlan(c) {
  const { rows: currencies } = await c.query("select id, code from currencies")
  const codeById = (id) => currencies.find((x) => x.id === id)?.code || "MXN"

  const { rows: periods } = await c.query(`
    select id, period_name, start_date, entries_snapshot from payroll_periods p
     where status = 'paid' and payroll_is_legacy(id) order by start_date`)

  const staffIds = new Set()
  for (const p of periods) for (const e of p.entries_snapshot || []) if (e.staff_id) staffIds.add(e.staff_id)
  const { rows: staffRows } = await c.query("select id, payroll_bank_name from staff where id = any($1::uuid[])", [
    [...staffIds],
  ])
  const staffBank = new Map(staffRows.map((r) => [r.id, r.payroll_bank_name]))

  const plan = []
  for (const p of periods) {
    const { rows: movs } = await c.query(
      `select m.id, m.amount, m.movement_date, m.breakdown, b.bank_name, cur.code as bank_code
         from bank_movements m
         join bank_accounts b on b.id = m.bank_account_id
         left join currencies cur on cur.id = b.currency_id
        where m.source_type = 'payroll_period' and m.source_id = $1 and m.staff_id is null
        order by b.bank_name`,
      [p.id],
    )
    const entries = (p.entries_snapshot || []).filter((e) => !e.payment_cancelled && (Number(e.net_pay) || 0) > 0)
    const bankOf = (e) => {
      const snap = String(e.staff?.payroll_bank_name || "").trim()
      return { name: snap || String(staffBank.get(e.staff_id) || "").trim(), fromCatalog: !snap }
    }
    const movBanks = movs.map((m) => norm(m.bank_name))

    for (const m of movs) {
      const hasItems = Array.isArray(m.breakdown?.items) && m.breakdown.items.length > 0
      if (hasItems) continue
      const bankCode = m.bank_code || "MXN"
      const sameBankMovs = movBanks.filter((b) => b === norm(m.bank_name)).length
      const matched = entries.filter((e) => norm(bankOf(e).name) === norm(m.bank_name))
      const items = buildItems(matched, bankCode, codeById)
      const total = round2(items.reduce((s, i) => s + i.amount, 0))
      const diff = round2(Number(m.amount) - total)
      const problems = []
      if (sameBankMovs > 1) problems.push("Hay más de un movimiento de ese banco en la nómina")
      if (items.length === 0) problems.push("Ningún colaborador del detalle tiene este banco")
      if (cents(m.amount) !== cents(total)) problems.push(`Diferencia ${diff.toFixed(2)} ${bankCode}`)
      plan.push({
        period_id: p.id,
        period_name: p.period_name,
        movement_id: m.id,
        bank_name: m.bank_name,
        bank_code: bankCode,
        movement_amount: Number(m.amount),
        rebuilt_total: total,
        diff,
        ok: problems.length === 0,
        problems,
        breakdown_before: m.breakdown ?? null,
        items,
        items_from_catalog: matched.filter((e) => bankOf(e).fromCatalog).map((e) => e.staff_id),
      })
    }

    // Colaboradores cuyo banco no corresponde a ningún movimiento de la nómina.
    const orphans = entries.filter((e) => !movBanks.includes(norm(bankOf(e).name)))
    if (orphans.length > 0) {
      plan.push({
        period_id: p.id,
        period_name: p.period_name,
        movement_id: null,
        bank_name: "(sin movimiento)",
        ok: false,
        problems: ["Colaboradores con un banco que no tiene movimiento en esta nómina"],
        items: orphans.map((e) => ({
          staff_id: e.staff_id,
          name: `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim(),
          bank: bankOf(e).name || "(sin banco)",
          net_pay: round2(Number(e.net_pay) || 0),
        })),
      })
    }
  }
  return plan
}

function printPlan(plan) {
  if (args.json) {
    console.log(JSON.stringify(plan, null, 2))
    return
  }
  const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  console.log(`\nMovimientos sin desglose: ${plan.filter((x) => x.movement_id).length}`)
  console.log(`Cuadran al centavo (se aplicarían): ${plan.filter((x) => x.ok).length}`)
  console.log(`No cuadran (no se tocan): ${plan.filter((x) => !x.ok).length}\n`)
  for (const x of plan) {
    const head = `${x.ok ? "OK      " : "REVISAR "} ${x.period_name} · ${x.bank_name}`
    if (!x.movement_id) {
      console.log(head)
      for (const p of x.problems) console.log(`         ${p}`)
      for (const i of x.items) console.log(`         - ${i.name}: banco "${i.bank}", neto ${fmt(i.net_pay)} MXN`)
      console.log("")
      continue
    }
    console.log(
      `${head}: movimiento ${fmt(x.movement_amount)} ${x.bank_code} · reconstruido ${fmt(x.rebuilt_total)} · diferencia ${fmt(x.diff)}`,
    )
    if (!x.ok) {
      for (const p of x.problems) console.log(`         ${p}`)
      for (const i of x.items) {
        const conv = i.rate ? ` (neto ${fmt(i.net_pay)} MXN / ${i.rate})` : ""
        const cat = x.items_from_catalog.includes(i.staff_id) ? " [banco tomado del catálogo actual]" : ""
        console.log(`         - ${i.name}: ${fmt(i.amount)} ${i.pay_code}${conv}${cat}`)
      }
    }
    console.log("")
  }
}

async function userIdByEmail(c, email) {
  if (!email || email === true) throw new Error("Falta --by=correo de quien autoriza")
  const { rows } = await c.query("select id from users where lower(email) = lower($1)", [email])
  if (!rows[0]) throw new Error(`No existe el usuario ${email}`)
  return rows[0].id
}

function requireReason() {
  const r = typeof args.reason === "string" ? args.reason.trim() : ""
  if (r.length < 5) throw new Error('Falta --reason="..." (mínimo 5 caracteres)')
  return r
}

const BACKUP_DDL = `
  create table if not exists fix_backup.payroll_breakdown_rebuild (
    id bigserial primary key,
    movement_id uuid not null,
    period_id uuid not null,
    amount numeric not null,
    breakdown_before jsonb,
    breakdown_after jsonb not null,
    applied_by uuid not null,
    applied_at timestamptz not null default now(),
    reverted_by uuid,
    reverted_at timestamptz
  )`

async function apply(c, plan) {
  const reason = requireReason()
  const userId = await userIdByEmail(c, args.by)
  const ok = plan.filter((x) => x.ok && x.movement_id)
  if (ok.length === 0) return console.log("Nada que aplicar.")

  await c.query("begin")
  try {
    await c.query(BACKUP_DDL)
    const byPeriod = new Map()
    for (const x of ok) {
      const { rows } = await c.query(
        "select amount, breakdown from bank_movements where id = $1 and staff_id is null for update",
        [x.movement_id],
      )
      const cur = rows[0]
      if (!cur) throw new Error(`El movimiento ${x.movement_id} ya no existe`)
      if (cents(cur.amount) !== cents(x.movement_amount)) throw new Error(`El monto de ${x.movement_id} cambió`)
      if (Array.isArray(cur.breakdown?.items) && cur.breakdown.items.length > 0)
        throw new Error(`El movimiento ${x.movement_id} ya tiene desglose`)
      const sum = x.items.reduce((s, i) => s + cents(i.amount), 0)
      if (sum !== cents(cur.amount)) throw new Error(`La suma de ${x.movement_id} no cuadra`)

      const after = {
        ...(cur.breakdown && typeof cur.breakdown === "object" ? cur.breakdown : {}),
        source: "reconstruido",
        bank_code: x.bank_code,
        items: x.items,
        rebuilt_from: "entries_snapshot",
        rebuilt_at: new Date().toISOString(),
      }
      await c.query(
        `insert into fix_backup.payroll_breakdown_rebuild
           (movement_id, period_id, amount, breakdown_before, breakdown_after, applied_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [x.movement_id, x.period_id, cur.amount, cur.breakdown, after, userId],
      )
      await c.query("update bank_movements set breakdown = $2 where id = $1", [x.movement_id, after])
      const list = byPeriod.get(x.period_id) || []
      list.push({ id: x.movement_id, bank_name: x.bank_name, amount: Number(cur.amount), items: x.items.length })
      byPeriod.set(x.period_id, list)
    }
    for (const [periodId, movements] of byPeriod) {
      await c.query(
        `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
         values ($1, null, 'breakdown_lines_rebuilt', $2, $3, $4, $5)`,
        [periodId, reason, { movements: movements.map((m) => ({ id: m.id, items: 0 })) }, { movements }, userId],
      )
    }
    await c.query("commit")
    console.log(`Aplicado: ${ok.length} movimiento(s) en ${byPeriod.size} nómina(s).`)
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

async function revert(c) {
  const reason = requireReason()
  const userId = await userIdByEmail(c, args.by)
  await c.query("begin")
  try {
    const { rows } = await c.query(
      `select r.*, m.breakdown as current
         from fix_backup.payroll_breakdown_rebuild r
         left join bank_movements m on m.id = r.movement_id
        where r.reverted_at is null
        for update of r`,
    )
    if (rows.length === 0) {
      await c.query("rollback")
      return console.log("Nada que revertir.")
    }
    const byPeriod = new Map()
    for (const r of rows) {
      if (!r.current) throw new Error(`El movimiento ${r.movement_id} ya no existe`)
      if (JSON.stringify(r.current) !== JSON.stringify(r.breakdown_after))
        throw new Error(
          `El desglose de ${r.movement_id} cambió después de reconstruirlo (por ejemplo, un colaborador se separó). Revierte esa corrección primero.`,
        )
      await c.query("update bank_movements set breakdown = $2 where id = $1", [r.movement_id, r.breakdown_before])
      await c.query("update fix_backup.payroll_breakdown_rebuild set reverted_at = now(), reverted_by = $2 where id = $1", [
        r.id,
        userId,
      ])
      const list = byPeriod.get(r.period_id) || []
      list.push({ id: r.movement_id })
      byPeriod.set(r.period_id, list)
    }
    for (const [periodId, movements] of byPeriod) {
      await c.query(
        `insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
         values ($1, null, 'breakdown_lines_rebuild_reverted', $2, $3, $4, $5)`,
        [periodId, reason, { movements }, { movements, restored: true }, userId],
      )
    }
    await c.query("commit")
    console.log(`Revertido: ${rows.length} movimiento(s).`)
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
    await c.query("rollback")
    printPlan(plan)
    if (MODE === "apply") await apply(c, plan)
    else console.log("Vista previa: no se cambió nada.")
  }
} catch (e) {
  console.error(`Error: ${e.message}`)
  process.exitCode = 1
} finally {
  await c.end()
}
