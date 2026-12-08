import { NextRequest, NextResponse } from "next/server"
import { UUID_RE, requireModuleAccess } from "@/lib/api-module-access"
import { agencyNameOf, apiError, getBankAccountGroup } from "@/lib/bank-account-admin"
import type { BankGroupRow } from "@/lib/bank-account-identity"

export const runtime = "nodejs"

// Historial de una cuenta (todas sus filas por agencia) para quien puede ver Bancos.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Cuenta inválida")

  const access = await requireModuleAccess("/dashboard/payments", "No tienes acceso a Bancos")
  if (access instanceof NextResponse) return access

  let group: Awaited<ReturnType<typeof getBankAccountGroup>>
  try {
    group = await getBankAccountGroup(access.service, id)
  } catch (error) {
    return apiError((error as Error).message, 500)
  }
  if (!group) return apiError("Cuenta no encontrada", 404)
  if (!group.rows.some((row) => access.canAccessAgency(row.agency_id))) {
    return apiError("No tienes acceso a esta cuenta", 403)
  }

  const ids = group.rows.map((row) => row.id)
  const { data: entries, error } = await access.service
    .from("bank_account_audit_log")
    .select("id, action, old_values, new_values, reason, balance_date, user_name, created_at")
    .overlaps("bank_account_ids", ids)
    .order("created_at", { ascending: false })
    .limit(200)
  if (error) return apiError(error.message, 500)

  const rows: BankGroupRow[] = group.rows.map((row) => ({
    id: row.id,
    agency: agencyNameOf(row),
    initial_balance: Number(row.initial_balance) || 0,
    initial_balance_date: row.initial_balance_date,
    is_active: row.is_active !== false,
  }))
  return NextResponse.json({ rows, entries: entries ?? [] })
}
