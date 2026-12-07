// Comprobante de pago de un gasto (transferencia, ficha de depósito, etc.).
// Se guarda en Vercel Blob privado bajo `expense-payment-receipts/<expenseId>/`
// y solo se sirve a usuarios con sesión mediante /api/expenses/payment-receipt/file.

// Cambiar a true para que el comprobante sea obligatorio al marcar un gasto como pagado.
export const PAYMENT_RECEIPT_REQUIRED = false

export const PAYMENT_RECEIPT_FOLDER = "expense-payment-receipts"

// Roles que pueden quitar un comprobante ya subido. El servidor vuelve a validarlo.
export const PAYMENT_RECEIPT_REMOVER_ROLES = ["superadmin", "finanzas"]

export async function removeExpensePaymentReceipt(expenseId: string): Promise<{ blobDeleted: boolean }> {
  const res = await fetch("/api/expenses/payment-receipt/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expenseId }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; blobDeleted?: boolean }
  if (!res.ok) throw new Error(data.error || "No se pudo quitar el comprobante")
  return { blobDeleted: data.blobDeleted === true }
}
export const PAYMENT_RECEIPT_MAX_BYTES = 10 * 1024 * 1024
export const PAYMENT_RECEIPT_CONTENT_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/heic",
]
export const PAYMENT_RECEIPT_ACCEPT = "application/pdf,image/png,image/jpeg,image/webp,image/heic"

export function validatePaymentReceiptFile(file: File): string | null {
  if (!PAYMENT_RECEIPT_CONTENT_TYPES.includes(file.type)) {
    return "El comprobante debe ser PDF o imagen (PNG, JPG, WEBP o HEIC)."
  }
  if (file.size > PAYMENT_RECEIPT_MAX_BYTES) {
    return "El comprobante no puede pesar más de 10 MB."
  }
  return null
}

export function isMissingPaymentReceipt(expense: { status?: string | null; payment_receipt_url?: string | null }) {
  return expense.status === "paid" && !expense.payment_receipt_url
}

export function paymentReceiptHref(expenseId: string, download = false) {
  return `/api/expenses/payment-receipt/file?expenseId=${encodeURIComponent(expenseId)}${download ? "&download=1" : ""}`
}

export function paymentReceiptFileName(url: string | null | undefined) {
  if (!url) return null
  const last = url.split("?")[0].split("/").pop() || url
  return decodeURIComponent(last)
}

// Sube el archivo directo desde el navegador a Blob y devuelve el pathname privado.
export async function uploadExpensePaymentReceipt(expenseId: string, file: File): Promise<string> {
  const { upload } = await import("@vercel/blob/client")
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_")
  const blob = await upload(`${PAYMENT_RECEIPT_FOLDER}/${expenseId}/${safeName}`, file, {
    access: "private",
    handleUploadUrl: "/api/expenses/payment-receipt/upload",
    contentType: file.type,
  })
  return blob.pathname
}
