import "server-only"

import type { SupabaseClient } from "@supabase/supabase-js"
import { EXPENSE_MOVEMENT_CATEGORY, EXPENSE_MOVEMENT_SOURCE } from "@/lib/expense-bank-movement"

/**
 * Mantiene la salida bancaria de un gasto alineada con su estado, usando el
 * cliente de servicio (la tabla bank_movements no acepta escrituras del navegador).
 *  - Pagado con banco de salida: crea o actualiza la salida.
 *  - Cualquier otro estado, o gasto inexistente: elimina la salida si existía.
 */
export async function syncExpenseBankMovementServer(service: SupabaseClient, expenseId: string, userId: string) {
  const { data: expense, error } = await service
    .from("expenses")
    .select(
      "id, status, bank_account_id, bank_transfer_id, total_amount, payment_date, expense_number, description, bank_account:bank_accounts(agency_id)",
    )
    .eq("id", expenseId)
    .maybeSingle()
  if (error) throw error
  // La comisión de un traspaso ya salió del banco con el traspaso; este gasto no lleva salida propia.
  if (expense?.bank_transfer_id) return

  const { data: existing, error: existingError } = await service
    .from("bank_movements")
    .select("id")
    .eq("source_type", EXPENSE_MOVEMENT_SOURCE)
    .eq("source_id", expenseId)
    .order("created_at", { ascending: true })
  if (existingError) throw existingError
  const existingIds = (existing || []).map((m: { id: string }) => m.id)

  if (!expense || expense.status !== "paid" || !expense.bank_account_id) {
    if (existingIds.length > 0) {
      const { error: delError } = await service.from("bank_movements").delete().in("id", existingIds)
      if (delError) throw delError
    }
    return
  }

  const bank = Array.isArray(expense.bank_account) ? expense.bank_account[0] : expense.bank_account
  const movement = {
    bank_account_id: expense.bank_account_id,
    agency_id: (bank as { agency_id?: string } | null)?.agency_id ?? null,
    movement_type: "salida",
    category: EXPENSE_MOVEMENT_CATEGORY,
    amount: Math.abs(Number(expense.total_amount || 0)),
    description: `Pago de gasto ${expense.expense_number || ""} · ${expense.description || ""}`.trim(),
    reference: expense.expense_number || null,
    movement_date: String(expense.payment_date || new Date().toISOString()).slice(0, 10),
    source_type: EXPENSE_MOVEMENT_SOURCE,
    source_id: expense.id,
  }

  if (existingIds.length > 0) {
    const [keepId, ...duplicates] = existingIds
    const { error: updError } = await service.from("bank_movements").update(movement).eq("id", keepId)
    if (updError) throw updError
    if (duplicates.length > 0) {
      const { error: dupError } = await service.from("bank_movements").delete().in("id", duplicates)
      if (dupError) throw dupError
    }
    return
  }

  const { error: insError } = await service.from("bank_movements").insert({ ...movement, created_by: userId })
  if (insError) throw insError
}
