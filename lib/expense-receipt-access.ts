import "server-only"

import { NextResponse } from "next/server"
import { requireModuleAccess, type ModuleAccess } from "@/lib/api-module-access"
import { PAYMENT_RECEIPT_REMOVER_ROLES } from "@/lib/expense-payment-receipt"

export interface ExpenseReceiptRow {
  id: string
  agency_id: string | null
  expense_number: string | null
  status: string | null
  payment_receipt_url: string | null
}

// `expenses` no tiene RLS, así que el acceso se valida aquí: módulo de gastos y
// agencia del gasto. Para quitar el comprobante además se exige superadmin o finanzas.
export async function requireExpenseReceiptAccess(
  expenseId: string,
  options: { remove?: boolean } = {},
): Promise<(ModuleAccess & { expense: ExpenseReceiptRow }) | NextResponse> {
  const access = await requireModuleAccess("/dashboard/expenses", "No tienes acceso a gastos")
  if (access instanceof NextResponse) return access

  const { data: expense } = await access.service
    .from("expenses")
    .select("id, agency_id, expense_number, status, payment_receipt_url")
    .eq("id", expenseId)
    .maybeSingle()
  if (!expense || !access.canAccessAgency(expense.agency_id)) {
    return NextResponse.json({ error: "Gasto no encontrado" }, { status: 404 })
  }

  if (options.remove) {
    const { data: userRow } = await access.service
      .from("users")
      .select("role:roles(name)")
      .eq("id", access.userId)
      .maybeSingle()
    const role = userRow ? (Array.isArray(userRow.role) ? userRow.role[0] : userRow.role) : null
    const roleName = (role as { name?: string } | null)?.name ?? ""
    if (!PAYMENT_RECEIPT_REMOVER_ROLES.includes(roleName)) {
      return NextResponse.json({ error: "Solo superadmin o finanzas pueden quitar el comprobante" }, { status: 403 })
    }
  }

  return { ...access, expense: expense as ExpenseReceiptRow }
}
