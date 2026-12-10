import type { SupabaseClient } from "@supabase/supabase-js"

export const EXPENSE_MOVEMENT_SOURCE = "expense"
export const EXPENSE_MOVEMENT_CATEGORY = "gasto"

const errorFrom = async (response: Response, fallback: string) => {
  const body = (await response.json().catch(() => null)) as { error?: string } | null
  return new Error(body?.error || fallback)
}

/**
 * Mantiene la salida bancaria de un gasto alineada con su estado. La escritura
 * en bank_movements la hace el servidor (ver lib/server/expense-bank-movement.ts).
 * Se conserva el parámetro `supabase` para no cambiar a quienes la llaman.
 */
export async function syncExpenseBankMovement(_supabase: SupabaseClient, expenseId: string) {
  const response = await fetch(`/api/expenses/${expenseId}/bank-movement`, { method: "POST" })
  if (!response.ok) throw await errorFrom(response, "No se pudo actualizar la salida bancaria del gasto")
}

/** Borra gastos junto con su salida bancaria. Devuelve los IDs que sí se borraron. */
export async function deleteExpensesWithMovements(expenseIds: string[]): Promise<string[]> {
  if (expenseIds.length === 0) return []
  const response = await fetch("/api/expenses/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: expenseIds }),
  })
  if (!response.ok) throw await errorFrom(response, "No se pudo eliminar el gasto")
  const body = (await response.json()) as { deleted: string[] }
  return body.deleted
}
