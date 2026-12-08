import { NextResponse } from "next/server"
import { requireBankAdmin } from "@/lib/bank-account-admin"

export const runtime = "nodejs"

// Solo dice a la pantalla si mostrar los controles de edición; cada ruta de
// escritura vuelve a validar el rol por su cuenta.
export async function GET() {
  const admin = await requireBankAdmin()
  return NextResponse.json({ canManage: !(admin instanceof NextResponse) })
}
