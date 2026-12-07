import { del } from "@vercel/blob"
import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { PAYMENT_RECEIPT_FOLDER } from "@/lib/expense-payment-receipt"
import { requireExpenseReceiptAccess } from "@/lib/expense-receipt-access"

const UUID_PATTERN = /^[0-9a-f-]{36}$/i

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { expenseId?: unknown } | null
  const expenseId = typeof body?.expenseId === "string" ? body.expenseId : ""
  if (!UUID_PATTERN.test(expenseId)) return NextResponse.json({ error: "Gasto no válido" }, { status: 400 })

  const access = await requireExpenseReceiptAccess(expenseId, { remove: true })
  if (access instanceof NextResponse) return access

  const stored = access.expense.payment_receipt_url
  if (!stored) return NextResponse.json({ error: "El gasto no tiene comprobante" }, { status: 409 })

  // Se actualiza con la sesión del usuario para que el trigger de finance_history
  // registre quién lo quitó, cuándo y la ruta del archivo anterior.
  const supabase = await createClient()
  const { data: updated, error } = await supabase
    .from("expenses")
    .update({ payment_receipt_url: null, payment_receipt_uploaded_at: null, updated_at: new Date().toISOString() })
    .eq("id", expenseId)
    .eq("payment_receipt_url", stored)
    .select("id")
  if (error) return NextResponse.json({ error: "No se pudo quitar el comprobante" }, { status: 500 })
  if (!updated || updated.length === 0) {
    return NextResponse.json({ error: "El comprobante cambió mientras tanto; recarga la página" }, { status: 409 })
  }

  const isOwnPath = stored.startsWith(`${PAYMENT_RECEIPT_FOLDER}/${expenseId}/`)
  let isLegacyBlobUrl = false
  if (/^https?:\/\//i.test(stored)) {
    try {
      isLegacyBlobUrl = new URL(stored).hostname.endsWith(".blob.vercel-storage.com")
    } catch {
      isLegacyBlobUrl = false
    }
  }

  let blobDeleted = false
  if (isOwnPath || isLegacyBlobUrl) {
    try {
      await del(stored)
      blobDeleted = true
    } catch (err) {
      console.error("No se pudo borrar el comprobante de Blob:", stored, err)
    }
  }

  return NextResponse.json({ ok: true, blobDeleted })
}
