import { NextRequest, NextResponse } from "next/server"
import { UUID_RE } from "@/lib/api-module-access"
import {
  EDITABLE_FIELDS,
  apiError,
  getBankAccountGroup,
  logBankAccountChange,
  parseBankAccountFields,
  parseReason,
  requireBankAdmin,
} from "@/lib/bank-account-admin"

export const runtime = "nodejs"

type Params = { params: Promise<{ id: string }> }

// Edita los datos de una cuenta (solo esa fila) y/o la activa o desactiva.
// Desactivar aplica a todas las agencias que comparten la cuenta y pide motivo.
export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Cuenta inválida")

  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await req.json().catch(() => null)) as
    | { fields?: unknown; is_active?: unknown; reason?: unknown }
    | null
  if (!body) return apiError("Datos inválidos")
  const reason = parseReason(body.reason)

  const { data: current, error: loadError } = await admin.service.from("bank_accounts").select("*").eq("id", id).maybeSingle()
  if (loadError) return apiError(loadError.message, 500)
  if (!current) return apiError("Cuenta no encontrada", 404)

  let updatedFields = 0
  if (body.fields !== undefined) {
    const parsed = parseBankAccountFields(body.fields, { requireCore: false })
    if ("error" in parsed) return apiError(parsed.error)

    const oldValues: Record<string, unknown> = {}
    const newValues: Record<string, unknown> = {}
    for (const key of EDITABLE_FIELDS) {
      if (!(key in parsed.fields)) continue
      const next = parsed.fields[key] ?? null
      const prev = current[key] ?? null
      if (next !== prev) {
        oldValues[key] = prev
        newValues[key] = next
      }
    }

    if (Object.keys(newValues).length > 0) {
      if (newValues.currency_id) {
        const { data: currency } = await admin.service.from("currencies").select("id").eq("id", newValues.currency_id as string).maybeSingle()
        if (!currency) return apiError("La moneda no existe", 404)
      }
      const { error } = await admin.service
        .from("bank_accounts")
        .update({ ...newValues, updated_at: new Date().toISOString() })
        .eq("id", id)
      if (error) return apiError(`No se pudo guardar la cuenta: ${error.message}`, 500)
      try {
        await logBankAccountChange(admin, { ids: [id], action: "updated", oldValues, newValues, reason })
      } catch (logError) {
        return apiError((logError as Error).message, 500)
      }
      updatedFields = Object.keys(newValues).length
    }
  }

  let activeChanged: string[] = []
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== "boolean") return apiError("Estado inválido")
    const group = await getBankAccountGroup(admin.service, id)
    const targets = (group?.rows ?? []).filter((row) => (row.is_active !== false) !== body.is_active)
    if (targets.length > 0) {
      if (reason.length < 5) return apiError("Escribe el motivo (mínimo 5 caracteres)")
      const ids = targets.map((row) => row.id)
      const { error } = await admin.service
        .from("bank_accounts")
        .update({ is_active: body.is_active, updated_at: new Date().toISOString() })
        .in("id", ids)
      if (error) return apiError(`No se pudo cambiar el estado: ${error.message}`, 500)
      try {
        await logBankAccountChange(admin, {
          ids,
          action: body.is_active ? "reactivated" : "deactivated",
          oldValues: { is_active: !body.is_active },
          newValues: { is_active: body.is_active },
          reason,
        })
      } catch (logError) {
        return apiError((logError as Error).message, 500)
      }
      activeChanged = ids
    }
  }

  return NextResponse.json({ updatedFields, activeChanged })
}

// Borra una cuenta solo si no tiene ningún registro ligado; si los tiene,
// responde 409 y la pantalla ofrece desactivarla.
export async function DELETE(req: NextRequest, { params }: Params) {
  const { id } = await params
  if (!UUID_RE.test(id)) return apiError("Cuenta inválida")

  const admin = await requireBankAdmin()
  if (admin instanceof NextResponse) return admin

  const body = (await req.json().catch(() => null)) as { reason?: unknown } | null
  const { data, error } = await admin.service.rpc("bank_account_delete", {
    p_account_id: id,
    p_reason: parseReason(body?.reason),
    p_user_id: admin.userId,
    p_user_name: admin.userName,
  })
  if (error) {
    const status = error.message.includes("no encontrada") ? 404 : 500
    return apiError(error.message, status)
  }

  const result = data as { deleted: boolean; references?: Record<string, number> }
  if (!result.deleted) {
    const detail = Object.entries(result.references ?? {})
      .map(([label, count]) => `${count} ${label}`)
      .join(", ")
    return NextResponse.json(
      {
        error: `La cuenta tiene ${detail}; no se puede borrar. Desactívala en Bancos.`,
        references: result.references,
      },
      { status: 409 },
    )
  }
  return NextResponse.json({ deleted: true })
}
