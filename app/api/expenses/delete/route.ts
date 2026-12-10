import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { UUID_RE } from "@/lib/api-module-access"
import { EXPENSE_MOVEMENT_SOURCE } from "@/lib/expense-bank-movement"

const MAX_IDS = 50

// Borra gastos y su salida bancaria. El gasto se borra con la sesión del usuario,
// así que los permisos de borrado siguen siendo los de la base (RLS de expenses);
// después el servidor quita solo los movimientos de los gastos que sí se borraron.
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null
  const ids = Array.isArray(body?.ids) ? body.ids : null
  if (!ids || ids.length === 0 || ids.length > MAX_IDS || !ids.every((id) => typeof id === "string" && UUID_RE.test(id))) {
    return NextResponse.json({ error: "Gastos inválidos" }, { status: 400 })
  }
  const uniqueIds = Array.from(new Set(ids as string[]))

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 })

  const { data: deleted, error } = await supabase.from("expenses").delete().in("id", uniqueIds).select("id")
  if (error) return NextResponse.json({ error: "No se pudo eliminar el gasto" }, { status: 400 })

  const deletedIds = (deleted || []).map((row: { id: string }) => row.id)
  if (deletedIds.length !== uniqueIds.length) {
    return NextResponse.json(
      { error: "No tienes permiso para eliminar alguno de los gastos", deleted: deletedIds },
      { status: deletedIds.length === 0 ? 403 : 207 },
    )
  }

  const { error: movementError } = await createAdminClient()
    .from("bank_movements")
    .delete()
    .eq("source_type", EXPENSE_MOVEMENT_SOURCE)
    .in("source_id", deletedIds)
  if (movementError) {
    return NextResponse.json({ error: "Se eliminó el gasto, pero no su salida bancaria" }, { status: 500 })
  }
  return NextResponse.json({ deleted: deletedIds })
}
