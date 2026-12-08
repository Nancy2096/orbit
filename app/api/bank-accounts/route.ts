import { NextRequest, NextResponse } from "next/server"
import { UUID_RE } from "@/lib/api-module-access"
import { apiError, logBankAccountChange, parseBankAccountFields, requireBankAdmin } from "@/lib/bank-account-admin"

export const runtime = "nodejs"

// Crea una cuenta bancaria. El saldo inicial siempre arranca en 0: se captura
// después con motivo y fecha, para que quede en el historial.
export async function POST(req: NextRequest) {
  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const agencyId = typeof body?.agency_id === "string" ? body.agency_id : ""
  if (!UUID_RE.test(agencyId)) return apiError("Agencia inválida")

  const parsed = parseBankAccountFields(body, { requireCore: true })
  if ("error" in parsed) return apiError(parsed.error)

  const [{ data: agency }, { data: currency }] = await Promise.all([
    admin.service.from("agencies").select("id").eq("id", agencyId).maybeSingle(),
    admin.service.from("currencies").select("id").eq("id", parsed.fields.currency_id as string).maybeSingle(),
  ])
  if (!agency) return apiError("La agencia no existe", 404)
  if (!currency) return apiError("La moneda no existe", 404)

  const { data: account, error } = await admin.service
    .from("bank_accounts")
    .insert({
      ...parsed.fields,
      account_type: parsed.fields.account_type ?? "checking",
      is_primary: parsed.fields.is_primary ?? false,
      agency_id: agencyId,
      initial_balance: 0,
      current_balance: 0,
      is_active: true,
    })
    .select("*")
    .single()
  if (error) return apiError(`No se pudo crear la cuenta: ${error.message}`, 500)

  try {
    await logBankAccountChange(admin, { ids: [account.id], action: "created", newValues: account })
  } catch (logError) {
    return apiError((logError as Error).message, 500)
  }
  return NextResponse.json({ account })
}
