import { get } from "@vercel/blob"
import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { PAYMENT_RECEIPT_FOLDER } from "@/lib/expense-payment-receipt"

// Sirve el comprobante de pago de un gasto. La ruta del archivo se lee del gasto
// (no del navegador) y el gasto se consulta con la sesión del usuario (RLS).
export async function GET(request: NextRequest) {
  const expenseId = request.nextUrl.searchParams.get("expenseId")
  const forceDownload = request.nextUrl.searchParams.get("download") === "1"
  if (!expenseId) return NextResponse.json({ error: "Falta el gasto" }, { status: 400 })

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "No autorizado" }, { status: 401 })

  const { data: expense } = await supabase
    .from("expenses")
    .select("id, expense_number, payment_receipt_url")
    .eq("id", expenseId)
    .maybeSingle()
  const stored = expense?.payment_receipt_url
  if (!stored) return new NextResponse("No encontrado", { status: 404 })

  // Comprobantes anteriores: se guardaron como URL pública de Blob.
  if (/^https?:\/\//i.test(stored)) {
    const url = new URL(stored)
    if (!url.hostname.endsWith(".blob.vercel-storage.com")) {
      return new NextResponse("No encontrado", { status: 404 })
    }
    return NextResponse.redirect(url)
  }

  if (!stored.startsWith(`${PAYMENT_RECEIPT_FOLDER}/${expense.id}/`)) {
    return new NextResponse("No encontrado", { status: 404 })
  }

  const result = await get(stored, { access: "private" })
  if (!result || result.statusCode !== 200) return new NextResponse("No encontrado", { status: 404 })

  const extension = stored.split(".").pop() || "pdf"
  const headers: Record<string, string> = {
    "Content-Type": result.blob.contentType,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  }
  const fileName = `comprobante-${expense.expense_number || expense.id}.${extension}`.replace(/"/g, "")
  headers["Content-Disposition"] = `${forceDownload ? "attachment" : "inline"}; filename="${fileName}"`

  return new NextResponse(result.stream, { headers })
}
