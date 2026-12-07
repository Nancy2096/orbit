import { handleUpload, type HandleUploadBody } from "@vercel/blob/client"
import { type NextRequest, NextResponse } from "next/server"
import { requireExpenseReceiptAccess } from "@/lib/expense-receipt-access"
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
        const match = PATHNAME_PATTERN.exec(pathname)
        if (!match) throw new Error("Ruta de archivo no válida")

        const access = await requireExpenseReceiptAccess(match[1])
        if (access instanceof NextResponse) throw new Error("No autorizado")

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
