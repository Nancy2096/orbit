import { NextResponse } from "next/server"
import { apiError, requireBankAdmin } from "@/lib/bank-account-admin"
import { UUID_RE } from "@/lib/api-module-access"

const MOVEMENT_TYPES = ["ingreso", "salida"] as const
const MANUAL_CATEGORIES = ["manual", "transferencia", "otro"] as const
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_AMOUNT = 1_000_000_000

const optionalText = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length > max) return undefined
  return trimmed || null
}

export async function POST(request: Request) {
  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return apiError("Solicitud inválida")

  const bankAccountId = body.bank_account_id
  const movementType = body.movement_type
  const category = body.category
  const movementDate = body.movement_date
  const amount = typeof body.amount === "number" ? body.amount : Number(body.amount)
  const description = optionalText(body.description, 500)
  const reference = optionalText(body.reference, 200)

  if (typeof bankAccountId !== "string" || !UUID_RE.test(bankAccountId)) return apiError("Cuenta bancaria inválida")
  if (!MOVEMENT_TYPES.includes(movementType as (typeof MOVEMENT_TYPES)[number])) return apiError("Tipo de movimiento inválido")
  if (!MANUAL_CATEGORIES.includes(category as (typeof MANUAL_CATEGORIES)[number])) return apiError("Categoría inválida")
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT || Math.round(amount * 100) !== amount * 100) {
    return apiError("Monto inválido: mayor a cero y con máximo dos decimales")
  }
  if (typeof movementDate !== "string" || !DATE_RE.test(movementDate) || Number.isNaN(Date.parse(movementDate))) {
    return apiError("Fecha inválida")
  }
  if (description === undefined) return apiError("Descripción inválida (máximo 500 caracteres)")
  if (reference === undefined) return apiError("Referencia inválida (máximo 200 caracteres)")

  const { data: account, error: accountError } = await admin.service
    .from("bank_accounts")
    .select("id, agency_id, is_active")
    .eq("id", bankAccountId)
    .maybeSingle()
  if (accountError) return apiError("No se pudo validar la cuenta bancaria", 500)
  if (!account || account.is_active === false) return apiError("La cuenta bancaria no existe o está inactiva")

  const { data, error } = await admin.service
    .from("bank_movements")
    .insert({
      bank_account_id: account.id,
      agency_id: account.agency_id ?? null,
      movement_type: movementType,
      category,
      amount,
      description,
      reference,
      movement_date: movementDate,
      source_type: "manual",
      created_by: admin.userId,
    })
    .select("id")
    .single()
  if (error) return apiError(error.message, 400)

  return NextResponse.json({ id: data.id })
}
