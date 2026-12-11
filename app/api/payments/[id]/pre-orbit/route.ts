import { NextResponse } from "next/server"
import { apiError, requireBankAdmin } from "@/lib/bank-account-admin"
import { UUID_RE } from "@/lib/api-module-access"

// Marca un abono como previo a Orbit (deja de sumar en su banco) o lo revierte.
// Las reglas (fecha hasta el saldo inicial, sin comisiones, solo superadmin/finanzas) viven en
// payment_mark_pre_orbit / payment_revert_pre_orbit (scripts/pago_previo_orbit_corte_aplicar.sql).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Abono inválido")

  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return apiError("Datos inválidos")
  }
  const { action, reason } = (body ?? {}) as { action?: unknown; reason?: unknown }
  if (action !== "mark" && action !== "revert") return apiError("Acción inválida")

  const text = typeof reason === "string" ? reason.trim() : ""
  if (text.length < 5) return apiError("Escribe el motivo (mínimo 5 caracteres)")
  if (text.length > 1000) return apiError("El motivo admite máximo 1000 caracteres")

  const { data, error } = await admin.service.rpc(
    action === "mark" ? "payment_mark_pre_orbit" : "payment_revert_pre_orbit",
    { p_payment_id: id, p_reason: text, p_user_id: admin.userId, p_user_name: admin.userName },
  )

  if (error) {
    const status = error.code === "42501" ? 403 : error.code === "P0002" ? 404 : 400
    return apiError(error.message, status)
  }
  return NextResponse.json({ result: data })
}
