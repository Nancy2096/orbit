import { NextResponse } from "next/server"
import { apiError, requireBankAdmin } from "@/lib/bank-account-admin"
import { UUID_RE } from "@/lib/api-module-access"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_AMOUNT = 1_000_000_000

const parseAmount = (value: unknown, { allowZero }: { allowZero: boolean }): number | null => {
  if (value === undefined || value === null || value === "") return allowZero ? 0 : null
  const amount = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(amount) || amount > MAX_AMOUNT) return null
  if (allowZero ? amount < 0 : amount <= 0) return null
  if (Math.round(amount * 100) !== Math.round(amount * 100 * 1e6) / 1e6) return null
  return Math.round(amount * 100) / 100
}

const optionalText = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > max ? undefined : trimmed || null
}

export async function POST(request: Request) {
  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return apiError("Solicitud inválida")

  const fromId = body.from_account_id
  const toId = body.to_account_id
  const date = body.transfer_date
  if (typeof fromId !== "string" || !UUID_RE.test(fromId)) return apiError("Cuenta origen inválida")
  if (typeof toId !== "string" || !UUID_RE.test(toId)) return apiError("Cuenta destino inválida")
  if (fromId === toId) return apiError("La cuenta origen y la destino son la misma")
  if (typeof date !== "string" || !DATE_RE.test(date) || Number.isNaN(Date.parse(date))) {
    return apiError("Fecha inválida")
  }

  const fromAmount = parseAmount(body.from_amount, { allowZero: false })
  const toAmount = parseAmount(body.to_amount, { allowZero: false })
  const feeAmount = parseAmount(body.fee_amount, { allowZero: true })
  if (fromAmount === null || toAmount === null || feeAmount === null) {
    return apiError("Montos inválidos: mayores a cero y con máximo dos decimales")
  }

  if (body.fee_as_expense !== undefined && typeof body.fee_as_expense !== "boolean") {
    return apiError("Opción de gasto de comisión inválida")
  }
  const feeAsExpense = body.fee_as_expense === true
  if (feeAsExpense && feeAmount <= 0) {
    return apiError("Para registrar la comisión como gasto escribe el monto de la comisión")
  }

  const feeChargedTo = body.fee_charged_to ?? "origin"
  if (feeChargedTo !== "origin" && feeChargedTo !== "destination") {
    return apiError("Elige si la comisión se descuenta de la cuenta origen o de la destino")
  }
  if (feeChargedTo === "destination" && feeAmount >= toAmount) {
    return apiError("La comisión en la cuenta destino debe ser menor que el monto que entra")
  }

  const reference = optionalText(body.reference, 200)
  const description = optionalText(body.description, 500)
  if (reference === undefined) return apiError("Referencia inválida (máximo 200 caracteres)")
  if (description === undefined) return apiError("Descripción inválida (máximo 500 caracteres)")

  const expenseStaffId = body.expense_staff_id ?? null
  if (expenseStaffId !== null && (typeof expenseStaffId !== "string" || !UUID_RE.test(expenseStaffId))) {
    return apiError("Responsable del gasto inválido")
  }

  const { data, error } = await admin.service.rpc("bank_transfer_create", {
    p_from_account_id: fromId,
    p_to_account_id: toId,
    p_from_amount: fromAmount,
    p_to_amount: toAmount,
    p_fee_amount: feeAmount,
    p_transfer_date: date,
    p_reference: reference,
    p_description: description,
    p_confirm_inter_agency: body.confirm_inter_agency === true,
    p_fee_as_expense: feeAsExpense,
    p_user_id: admin.userId,
    p_user_name: admin.userName,
    p_expense_staff_id: feeAsExpense ? expenseStaffId : null,
    // Solo se envía en destino: así "origen" sigue funcionando con la función anterior.
    ...(feeChargedTo === "destination" ? { p_fee_charged_to: feeChargedTo } : {}),
  })
  if (error) {
    const known = error.code === "P0001" || error.code === "23514"
    return apiError(known ? error.message : "No se pudo registrar el traspaso", known ? 400 : 500)
  }

  return NextResponse.json({ id: data })
}
