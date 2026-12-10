import { NextRequest, NextResponse } from "next/server"
import { getPayrollActor, loadPeriod, type SnapshotEntry } from "@/lib/payroll-reconciliation-server"
import { buildPayrollBreakdownItems, sumBreakdown } from "@/lib/payroll-bank-breakdown"

export const runtime = "nodejs"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODE_RE = /^[A-Z]{3}$/
const MAX_AMOUNT = 100_000_000
const TOLERANCE = 0.01
const RECONCILED_BLOCK_MESSAGE = "Primero deshaz la conciliación de cada colaborador"

const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v)
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })
const round2 = (n: number) => Math.round(n * 100) / 100

// Revierte los movimientos de nómina del periodo cuando un periodo pagado se
// recalcula. Solo procede si el periodo ya no está pagado.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) return bad("Nómina inválida")
  const actor = await getPayrollActor()
  if (!actor) return bad("No autorizado", 401)
  const { service } = actor

  const period = await loadPeriod(service, id)
  if (!period) return bad("Nómina no encontrada", 404)
  if (period.status === "paid") return bad("La nómina sigue pagada; no se pueden revertir sus movimientos", 409)

  const { count: reconciled, error: reconError } = await service
    .from("payroll_staff_payments")
    .select("staff_id", { count: "exact", head: true })
    .eq("period_id", id)
    .eq("status", "reconciled")
  if (reconError) return bad(reconError.message, 500)
  if ((reconciled ?? 0) > 0) return bad(RECONCILED_BLOCK_MESSAGE, 409)

  const { error } = await service
    .from("bank_movements")
    .delete()
    .eq("source_type", "payroll_period")
    .eq("source_id", id)
  if (error) return bad(error.message, 500)
  return NextResponse.json({ ok: true })
}

interface Correction {
  staff_id: string
  code: string
  amount: number
}

interface Expected {
  movement_id: string
  amount: number
}

// Corrección única de pagos en moneda extranjera. El servidor recalcula cada
// salida con la foto guardada y los montos capturados, y rechaza si su total no
// coincide con el que calculó el navegador.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) return bad("Nómina inválida")
  const actor = await getPayrollActor()
  if (!actor) return bad("No autorizado", 401)
  const { service } = actor

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || !Array.isArray(body.corrections) || !Array.isArray(body.expected)) {
    return bad("Solicitud inválida")
  }
  const corrections = new Map<string, Correction>()
  for (const raw of body.corrections as unknown[]) {
    const c = raw as Record<string, unknown>
    const amount = Number(c?.amount)
    if (!isUuid(c?.staff_id) || typeof c?.code !== "string" || !CODE_RE.test(c.code)) return bad("Corrección inválida")
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return bad("Monto inválido")
    corrections.set(c.staff_id, { staff_id: c.staff_id, code: c.code, amount: round2(amount) })
  }
  const expected = new Map<string, number>()
  for (const raw of body.expected as unknown[]) {
    const e = raw as Record<string, unknown>
    const amount = Number(e?.amount)
    if (!isUuid(e?.movement_id) || !Number.isFinite(amount)) return bad("Total esperado inválido")
    expected.set(e.movement_id, amount)
  }

  const period = await loadPeriod(service, id)
  if (!period) return bad("Nómina no encontrada", 404)
  if (period.status !== "paid") return bad("La nómina no está pagada", 409)
  const { data: flags } = await service.from("payroll_periods").select("usd_correction_at").eq("id", id).maybeSingle()
  if (flags?.usd_correction_at) return bad("Los pagos en dólares ya se corrigieron", 409)

  const [{ data: movements, error: movError }, { data: currencies }] = await Promise.all([
    service
      .from("bank_movements")
      .select("id, bank_account:bank_accounts(bank_name, currency:currencies(code))")
      .eq("source_type", "payroll_period")
      .eq("source_id", id),
    service.from("currencies").select("id, code"),
  ])
  if (movError) return bad(movError.message, 500)
  const codeById = (cid: string | null | undefined) => (currencies || []).find((c) => c.id === cid)?.code || "MXN"

  const snapshot = (period.entries_snapshot || []) as SnapshotEntry[]
  const staffIds = Array.from(new Set(snapshot.map((e) => e.staff_id).filter(Boolean)))
  const { data: staffRows } = staffIds.length
    ? await service.from("staff").select("id, payroll_bank_name").in("id", staffIds)
    : { data: [] as { id: string; payroll_bank_name: string | null }[] }
  const bankByStaff = new Map((staffRows || []).map((r) => [r.id, r.payroll_bank_name]))
  const entries = snapshot.map((e) => ({
    ...e,
    staff: { ...e.staff, payroll_bank_name: e.staff?.payroll_bank_name ?? bankByStaff.get(e.staff_id) ?? null },
  }))

  const foreign = (movements || [])
    .map((m) => {
      const acct = (Array.isArray(m.bank_account) ? m.bank_account[0] : m.bank_account) as
        | { bank_name?: string; currency?: { code?: string } | { code?: string }[] }
        | null
      const cur = Array.isArray(acct?.currency) ? acct?.currency[0] : acct?.currency
      return { id: m.id as string, bankName: String(acct?.bank_name || "").trim(), code: cur?.code || "MXN" }
    })
    .filter((m) => m.code !== "MXN")
  if (foreign.length === 0) return bad("No hay salidas en moneda extranjera para corregir", 409)

  const updates: { id: string; amount: number; breakdown: unknown; description: string }[] = []
  for (const m of foreign) {
    const bankEntries = entries.filter(
      (e) =>
        String(e.staff?.payroll_bank_name || "").trim().toLowerCase() === m.bankName.toLowerCase() &&
        (Number(e.net_pay) || 0) > 0,
    )
    if (bankEntries.length === 0) return bad(`No hay colaboradores asociados a ${m.bankName} en este periodo`)
    const corrected = bankEntries.map((e) => {
      const c = corrections.get(e.staff_id)
      return c ? { ...e, paid_currency_code: c.code, paid_amount: c.amount } : e
    })
    if (bankEntries.some((e) => !corrections.has(e.staff_id))) {
      return bad(`Falta el monto real de algún colaborador de ${m.bankName}`)
    }
    const items = buildPayrollBreakdownItems(corrected, m.code, codeById)
    const total = sumBreakdown(items)
    const clientTotal = expected.get(m.id)
    if (clientTotal === undefined || Math.abs(clientTotal - total) > TOLERANCE) {
      return bad(
        `El total de ${m.bankName} no coincide: servidor ${total.toFixed(2)} ${m.code}, navegador ${
          clientTotal === undefined ? "sin dato" : clientTotal.toFixed(2)
        } ${m.code}. No se guardó nada.`,
        409,
      )
    }
    updates.push({
      id: m.id,
      amount: total,
      breakdown: { source: "registro", bank_code: m.code, items },
      description: `Pago de nómina ${period.period_name} · ${m.bankName} (corregido a ${m.code})`,
    })
  }

  for (const u of updates) {
    const { error } = await service
      .from("bank_movements")
      .update({ amount: u.amount, breakdown: u.breakdown, description: u.description })
      .eq("id", u.id)
    if (error) return bad(error.message, 500)
  }
  return NextResponse.json({ ok: true, updated: updates.length })
}
