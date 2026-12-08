import { NextRequest, NextResponse } from "next/server"
import { UUID_RE } from "@/lib/api-module-access"
import { apiError, parseReason, requireBankAdmin } from "@/lib/bank-account-admin"
import { isFutureInMexicoCity, isValidDateOnly } from "@/lib/date-mx"

export const runtime = "nodejs"

// Captura el saldo inicial de una cuenta (una sola vez aunque la compartan
// varias agencias) y lo registra en el historial, todo en una transacción.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Cuenta inválida")

  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await req.json().catch(() => null)) as
    | { value?: unknown; balance_date?: unknown; reason?: unknown }
    | null
  const raw = typeof body?.value === "number" ? body.value : Number.parseFloat(String(body?.value ?? ""))
  if (!Number.isFinite(raw) || Math.abs(raw) >= 1e13) return apiError("Escribe un saldo válido")
  const value = Math.round(raw * 100) / 100

  const balanceDate = typeof body?.balance_date === "string" ? body.balance_date : ""
  if (!isValidDateOnly(balanceDate)) return apiError("Indica la fecha del saldo según el estado de cuenta")
  if (isFutureInMexicoCity(balanceDate)) return apiError("La fecha del saldo no puede ser futura")

  const reason = parseReason(body?.reason)
  if (reason.length < 5) return apiError("Escribe el motivo (mínimo 5 caracteres)")

  const { data, error } = await admin.service.rpc("bank_account_set_initial_balance", {
    p_account_id: id,
    p_value: value,
    p_balance_date: balanceDate,
    p_reason: reason,
    p_user_id: admin.userId,
    p_user_name: admin.userName,
  })
  if (error) {
    const status = error.message.includes("no encontrada") ? 404 : 500
    return apiError(error.message, status)
  }
  return NextResponse.json(data)
}
