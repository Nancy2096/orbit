import "server-only"

import { createClient } from "@/lib/supabase/server"

export interface ServerIdentity {
  userId: string
  email: string | null
}

// Único punto donde las rutas del servidor obtienen al usuario de la sesión.
// Hoy usa Supabase Auth; al migrar a Firebase Auth solo cambia este archivo
// (verificar la cookie de sesión con el Admin SDK y devolver el mismo uid).
export async function getServerIdentity(): Promise<ServerIdentity | null> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return null
  return { userId: user.id, email: user.email ?? null }
}
