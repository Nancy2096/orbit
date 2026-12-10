import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"

export const runtime = "nodejs"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Only an invoice that was just saved from the clone form can be tagged, so this
// route cannot be used to rewrite the history of older invoices.
const MAX_AGE_MS = 15 * 60 * 1000

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: newInvoiceId } = await params

  const body = await request.json().catch(() => null)
  const sourceInvoiceId = typeof body?.sourceInvoiceId === "string" ? body.sourceInvoiceId : ""

  if (!UUID_RE.test(newInvoiceId) || !UUID_RE.test(sourceInvoiceId) || newInvoiceId === sourceInvoiceId) {
    return NextResponse.json({ error: "Solicitud inválida" }, { status: 400 })
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 })
  }

  // Read both invoices with the user's own session so RLS decides access.
  const { data: invoices, error: readError } = await supabase
    .from("invoices")
    .select("id, invoice_number, agency_id, created_at")
    .in("id", [newInvoiceId, sourceInvoiceId])

  if (readError) {
    return NextResponse.json({ error: "No se pudieron leer las facturas" }, { status: 500 })
  }

  const newInvoice = invoices?.find((inv) => inv.id === newInvoiceId)
  const sourceInvoice = invoices?.find((inv) => inv.id === sourceInvoiceId)
  if (!newInvoice || !sourceInvoice) {
    return NextResponse.json({ error: "Factura no encontrada" }, { status: 404 })
  }

  const createdAt = new Date(newInvoice.created_at).getTime()
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > MAX_AGE_MS) {
    return NextResponse.json({ error: "Solo se puede registrar al crear la factura" }, { status: 409 })
  }

  const admin = createAdminClient()

  const { data: existing } = await admin
    .from("finance_history")
    .select("id")
    .eq("entity_type", "invoice")
    .eq("entity_id", newInvoiceId)
    .eq("action", "cloned")
    .limit(1)

  if (existing && existing.length > 0) {
    return NextResponse.json({ ok: true, alreadyLogged: true })
  }

  const sourceLabel = sourceInvoice.invoice_number || "factura sin folio"
  const newLabel = newInvoice.invoice_number || "factura sin folio"

  const { error: insertError } = await admin.from("finance_history").insert([
    {
      entity_type: "invoice",
      entity_id: newInvoiceId,
      action: "cloned",
      description: `Clonada de ${sourceLabel}`,
      details: { source_invoice_id: sourceInvoiceId, source_invoice_number: sourceInvoice.invoice_number },
      user_id: user.id,
    },
    {
      entity_type: "invoice",
      entity_id: sourceInvoiceId,
      action: "cloned_to",
      description: `Se clonó en ${newLabel}`,
      details: { new_invoice_id: newInvoiceId, new_invoice_number: newInvoice.invoice_number },
      user_id: user.id,
    },
  ])

  if (insertError) {
    return NextResponse.json({ error: "No se pudo registrar en el historial" }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}
