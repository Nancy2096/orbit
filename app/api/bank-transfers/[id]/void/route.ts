import { NextResponse } from "next/server"
import { apiError, requireBankAdmin } from "@/lib/bank-account-admin"
import { UUID_RE } from "@/lib/api-module-access"

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Traspaso inválido")

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (!reason) return apiError("Escribe el motivo de la anulación")
  if (reason.length > 500) return apiError("El motivo admite máximo 500 caracteres")

  const { data, error } = await admin.service.rpc("bank_transfer_void", {
    p_transfer_id: id,
    p_reason: reason,
    p_user_id: admin.userId,
    p_user_name: admin.userName,
  })
  if (error) {
    const known = error.code === "P0001"
    return apiError(known ? error.message : "No se pudo anular el traspaso", known ? 400 : 500)
  }

  return NextResponse.json({ ok: true, removed: data })
}
