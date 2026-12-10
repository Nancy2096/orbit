import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { UUID_RE } from "@/lib/api-module-access"
import { syncExpenseBankMovementServer } from "@/lib/server/expense-bank-movement"

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Gasto inválido" }, { status: 400 })

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 })

  // El acceso al gasto lo decide la base con la sesión del usuario (RLS de expenses).
  const { data: visible, error: visibleError } = await supabase.from("expenses").select("id").eq("id", id).maybeSingle()
  if (visibleError) return NextResponse.json({ error: "No se pudo validar el gasto" }, { status: 500 })
  if (!visible) return NextResponse.json({ error: "Gasto no encontrado" }, { status: 404 })

  try {
    await syncExpenseBankMovementServer(createAdminClient(), id, user.id)
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo actualizar la salida bancaria"
    return NextResponse.json({ error: message }, { status: 400 })
  }
  return NextResponse.json({ ok: true })
}
