import { NextResponse } from "next/server"
import { apiError, requireBankAdmin } from "@/lib/bank-account-admin"
import { UUID_RE } from "@/lib/api-module-access"

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Movimiento inválido")

  const { data: movement, error } = await admin.service
    .from("bank_movements")
    .select("id, source_type, category")
    .eq("id", id)
    .maybeSingle()
  if (error) return apiError("No se pudo leer el movimiento", 500)
  if (!movement) return apiError("El movimiento no existe", 404)

  // Solo movimientos capturados a mano; gastos, nómina y traspasos se revierten desde su origen.
  const isManual = (movement.source_type ?? "manual") === "manual"
  if (!isManual || movement.category === "gasto" || movement.category === "nomina") {
    return apiError("Este movimiento se revierte desde su origen, no aquí", 409)
  }

  const { error: deleteError } = await admin.service
    .from("bank_movements")
    .delete()
    .eq("id", id)
    .or("source_type.is.null,source_type.eq.manual")
  if (deleteError) return apiError(deleteError.message, 400)

  return NextResponse.json({ ok: true })
}
