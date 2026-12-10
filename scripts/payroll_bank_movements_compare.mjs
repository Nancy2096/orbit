// Solo lectura. Compara, para cada nómina pagada desde una fecha, las salidas
// bancarias que resultan de tres fuentes:
//   A) Servidor: la foto guardada (entries_snapshot) tal cual.
//   B) Navegador hoy: la foto completada con el banco, la moneda y el estado
//      ACTUALES del colaborador (lo que hace la página con una nómina aprobada).
//   C) Registrado: los bank_movements de nómina que existen hoy.
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/payroll_bank_movements_compare.mjs [--since=2026-09-01]
import pg from "pg"

const since = (process.argv.find((a) => a.startsWith("--since=")) || "--since=2026-09-01").split("=")[1]
const round2 = (n) => Math.round(n * 100) / 100

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
await client.connect()

try {
  await client.query("begin read only")
  const currencies = (await client.query("select id, code from currencies")).rows
  const codeById = (id) => currencies.find((c) => c.id === id)?.code || "MXN"
  const accounts = (
    await client.query(
      "select id, bank_name, agency_id, is_primary, currency_id from bank_accounts where is_active = true",
    )
  ).rows
  const staffRows = (
    await client.query(
      `select id, payroll_bank_name, payroll_payment_currency_id, payroll_exchange_rate, currency_id,
              is_active, hire_date::text, status_change_date::text from staff`,
    )
  ).rows
  const staffById = new Map(staffRows.map((s) => [s.id, s]))
  const periods = (
    await client.query(
      `select id, period_name, start_date::text, end_date::text, entries_snapshot, usd_correction_at
         from payroll_periods where status = 'paid' and end_date >= $1 order by end_date`,
      [since],
    )
  ).rows
  const movements = (
    await client.query(
      `select m.source_id, m.bank_account_id, m.amount, b.bank_name
         from bank_movements m join bank_accounts b on b.id = m.bank_account_id
        where m.source_type = 'payroll_period' and m.source_id = any($1)`,
      [periods.map((p) => p.id)],
    )
  ).rows

  function getEntryPayment(entry) {
    const net = Number(entry.net_pay) || 0
    if (entry.paid_amount != null && entry.paid_currency_code) {
      return { code: entry.paid_currency_code, amount: Number(entry.paid_amount) || 0 }
    }
    const s = entry.staff || {}
    const code = codeById(s.payroll_payment_currency_id || s.currency_id || null)
    const rate = Number(s.payroll_exchange_rate) || 0
    const convert = code !== "MXN" && rate > 0
    return { code, amount: convert ? net / rate : net }
  }
  function isActiveDuringPeriod(s, start, end) {
    if (s.hire_date && String(s.hire_date).slice(0, 10) > end) return false
    if (s.is_active) return true
    const changed = s.status_change_date ? String(s.status_change_date).slice(0, 10) : null
    return !!changed && changed >= start
  }
  const pickAccount = (bankName) => {
    const matches = accounts.filter((a) => String(a.bank_name || "").trim().toLowerCase() === bankName.toLowerCase())
    return matches.find((a) => a.is_primary) || matches[0] || null
  }
  // Misma lógica que registerPayrollBankMovements + buildPayrollBreakdownItems.
  function bankTotals(entries) {
    const byBank = new Map()
    for (const e of entries) {
      const bankName = (e.staff?.payroll_bank_name || "").trim()
      if (!bankName || (Number(e.net_pay) || 0) <= 0) continue
      byBank.set(bankName, [...(byBank.get(bankName) || []), e])
    }
    const out = new Map()
    const unmatched = []
    for (const [bankName, list] of byBank) {
      const acct = pickAccount(bankName)
      if (!acct) {
        unmatched.push(bankName)
        continue
      }
      const bankCode = codeById(acct.currency_id)
      const amount = round2(
        list.reduce((sum, e) => {
          const pay = getEntryPayment(e)
          const useNet = pay.code !== bankCode && bankCode === "MXN"
          return sum + round2(useNet ? Number(e.net_pay) || 0 : pay.amount)
        }, 0),
      )
      if (amount > 0) out.set(bankName.toLowerCase(), { amount, code: bankCode, account: acct.id })
    }
    return { out, unmatched }
  }
  const fmt = (m) =>
    [...m.entries()].map(([k, v]) => `${k}=${v.amount.toFixed(2)}${v.code ? " " + v.code : ""}`).join(", ") || "(ninguno)"
  const same = (x, y) => {
    const keys = new Set([...x.keys(), ...y.keys()])
    for (const k of keys) if (Math.abs((x.get(k)?.amount ?? 0) - (y.get(k)?.amount ?? 0)) > 0.005) return false
    return true
  }

  let diffs = 0
  console.log(`Nóminas pagadas con cierre desde ${since}: ${periods.length}\n`)
  for (const p of periods) {
    const snapshot = Array.isArray(p.entries_snapshot) ? p.entries_snapshot : []
    const serverEntries = snapshot.map((e) => ({
      ...e,
      staff: {
        ...e.staff,
        payroll_bank_name: e.staff?.payroll_bank_name ?? staffById.get(e.staff_id)?.payroll_bank_name ?? null,
      },
    }))
    const browserEntries = snapshot
      .map((e) => {
        const c = staffById.get(e.staff_id)
        if (!c) return e
        return {
          ...e,
          staff: {
            ...e.staff,
            payroll_bank_name: c.payroll_bank_name ?? e.staff?.payroll_bank_name ?? null,
            payroll_payment_currency_id: c.payroll_payment_currency_id,
            payroll_exchange_rate: e.staff?.payroll_exchange_rate ?? c.payroll_exchange_rate,
            currency_id: c.currency_id,
            is_active: c.is_active,
            hire_date: c.hire_date,
            status_change_date: c.status_change_date,
          },
        }
      })
      .filter((e) => isActiveDuringPeriod(e.staff || {}, p.start_date, p.end_date))
    const A = bankTotals(serverEntries)
    const B = bankTotals(browserEntries)
    const C = new Map()
    for (const m of movements.filter((m) => m.source_id === p.id)) {
      const k = String(m.bank_name || "").trim().toLowerCase()
      C.set(k, { amount: round2((C.get(k)?.amount ?? 0) + Number(m.amount)) })
    }
    const ab = same(A.out, B.out)
    const ac = same(A.out, C)
    const ok = ab && ac
    if (!ok) diffs++
    console.log(
      `${ok ? "OK      " : "DISTINTO"} ${p.period_name} (${p.start_date} a ${p.end_date})${p.usd_correction_at ? " · con corrección USD" : ""}`,
    )
    if (!ok || A.unmatched.length || B.unmatched.length) {
      console.log(`   A servidor (foto):     ${fmt(A.out)}`)
      console.log(`   B navegador (hoy):     ${fmt(B.out)}`)
      console.log(`   C registrado en banco: ${fmt(C)}`)
      if (A.unmatched.length || B.unmatched.length)
        console.log(`   Bancos sin cuenta: A=${A.unmatched.join("|") || "-"} B=${B.unmatched.join("|") || "-"}`)
      if (!ab) {
        const aIds = new Set(serverEntries.map((e) => e.staff_id))
        const bIds = new Set(browserEntries.map((e) => e.staff_id))
        const removed = [...aIds].filter((id) => !bIds.has(id))
        for (const e of snapshot) {
          const c = staffById.get(e.staff_id)
          const name = `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim()
          const notes = []
          if (removed.includes(e.staff_id)) notes.push("el navegador hoy lo excluye (no activo en el periodo)")
          if (c && (e.staff?.payroll_bank_name ?? null) !== (c.payroll_bank_name ?? null))
            notes.push(`banco foto=${e.staff?.payroll_bank_name ?? "-"} hoy=${c.payroll_bank_name ?? "-"}`)
          const fotoCur = codeById(e.staff?.payroll_payment_currency_id || e.staff?.currency_id || null)
          const hoyCur = c ? codeById(c.payroll_payment_currency_id || c.currency_id || null) : fotoCur
          if (fotoCur !== hoyCur) notes.push(`moneda foto=${fotoCur} hoy=${hoyCur}`)
          if (notes.length) console.log(`     - ${name}: ${notes.join("; ")}`)
        }
      }
    }
  }
  console.log(`\nResultado: ${periods.length - diffs} iguales, ${diffs} distintas.`)
  await client.query("rollback")
} finally {
  await client.end()
}
