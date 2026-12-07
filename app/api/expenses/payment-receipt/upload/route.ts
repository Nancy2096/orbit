import { handleUpload, type HandleUploadBody } from "@vercel/blob/client"
import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import {
  PAYMENT_RECEIPT_CONTENT_TYPES,
  PAYMENT_RECEIPT_FOLDER,
  PAYMENT_RECEIPT_MAX_BYTES,
} from "@/lib/expense-payment-receipt"

const PATHNAME_PATTERN = new RegExp(`^${PAYMENT_RECEIPT_FOLDER}/([0-9a-f-]{36})/[^/]+$`, "i")

export async function POST(request: NextRequest): Promise<NextResponse> {
  const body = (await request.json()) as HandleUploadBody

  try {
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        const supabase = await createClient()
        const {
          data: { user },
        } = await supabase.auth.getUser()
        if (!user) throw new Error("No autorizado")

        const match = PATHNAME_PATTERN.exec(pathname)
        if (!match) throw new Error("Ruta de archivo no válida")

        // RLS: el usuario solo obtiene el gasto si tiene acceso a él.
        const { data: expense } = await supabase.from("expenses").select("id").eq("id", match[1]).maybeSingle()
        if (!expense) throw new Error("Gasto no encontrado")

        return {
          access: "private",
          addRandomSuffix: true,
          maximumSizeInBytes: PAYMENT_RECEIPT_MAX_BYTES,
          allowedContentTypes: PAYMENT_RECEIPT_CONTENT_TYPES,
        }
      },
      onUploadCompleted: async () => {},
    })

    return NextResponse.json(jsonResponse)
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 400 })
  }
}
