import { NextRequest, NextResponse } from "next/server"
import { getPayrollActor } from "@/lib/payroll-reconciliation-server"
import { MAX_EXCHANGE_RATE, roundRate } from "@/lib/payroll-exchange-rate"

export const runtime = "nodejs"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })

// Guarda el tipo de cambio (MXN por USD) de una nómina sin pagar y lo registra
// en payroll_audit_log: la primera captura sin motivo, cada cambio con motivo.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!UUID_RE.test(id)) return bad("Nómina inválida")

  const actor = await getPayrollActor()
  if (!actor) return bad("No autorizado", 401)
  const { service, userId } = actor

  const body = (await req.json().catch(() => null)) as { rate?: unknown; reason?: unknown } | null
  const rawRate = typeof body?.rate === "number" ? body.rate : Number.parseFloat(String(body?.rate ?? ""))
  if (!Number.isFinite(rawRate) || rawRate <= 0 || rawRate > MAX_EXCHANGE_RATE) {
    return bad(`El tipo de cambio debe ser mayor que 0 y menor que ${MAX_EXCHANGE_RATE}`)
  }
  const rate = roundRate(rawRate)
  const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 1000) : ""

  const { data: period, error: periodError } = await service
    .from("payroll_periods")
    .select("id, status, exchange_rate")
    .eq("id", id)
    .maybeSingle()
  if (periodError) return bad(periodError.message, 500)
  if (!period) return bad("Nómina no encontrada", 404)
  if (period.status === "paid" || period.status === "cancelled") {
    return bad("La nómina ya está cerrada: su tipo de cambio no se puede modificar", 409)
  }

  const previous = period.exchange_rate == null ? null : Number(period.exchange_rate)
  if (previous != null && roundRate(previous) === rate) {
    return NextResponse.json({ exchange_rate: rate, changed: false })
  }
  const action = previous == null ? "exchange_rate_set" : "exchange_rate_changed"
  if (action === "exchange_rate_changed" && reason.length < 5) {
    return bad("Escribe el motivo del cambio (mínimo 5 caracteres)")
  }

  // Solo se actualiza si nadie lo cambió desde que se leyó.
  let update = service.from("payroll_periods").update({ exchange_rate: rate }).eq("id", id)
  update = previous == null ? update.is("exchange_rate", null) : update.eq("exchange_rate", period.exchange_rate)
  const { data: updated, error: updateError } = await update.select("id")
  if (updateError) return bad(updateError.message, 500)
  if (!updated || updated.length === 0) {
    return bad("Otra persona cambió el tipo de cambio. Recarga la nómina e inténtalo de nuevo.", 409)
  }

  const { error: auditError } = await service.from("payroll_audit_log").insert({
    period_id: id,
    action,
    reason: reason || null,
    before: { exchange_rate: previous },
    after: { exchange_rate: rate },
    user_id: userId,
  })
  if (auditError) {
    await service.from("payroll_periods").update({ exchange_rate: period.exchange_rate }).eq("id", id)
    return bad(`No se pudo registrar en la bitácora; el tipo de cambio no se guardó (${auditError.message})`, 500)
  }

  return NextResponse.json({ exchange_rate: rate, changed: true, previous })
}
