import "server-only"

import { NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { BANK_ACCOUNT_TYPES, bankAccountGroupKey, type BankAuditAction } from "@/lib/bank-account-identity"
import { UUID_RE } from "@/lib/api-module-access"

export const BANK_ADMIN_ROLES = ["superadmin", "finanzas"]

export interface BankAdmin {
  userId: string
  userName: string
  service: SupabaseClient
}

export const apiError = (error: string, status = 400) => NextResponse.json({ error }, { status })

// Solo superadmin y finanzas pueden crear, editar, desactivar o borrar cuentas
// bancarias y capturar su saldo inicial. Se valida contra el rol en la base.
export async function requireBankAdmin(): Promise<BankAdmin | NextResponse> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return apiError("No autenticado", 401)

  const service = createAdminClient()
  const { data: row } = await service
    .from("users")
    .select("first_name, last_name, email, is_active, role:roles(name)")
    .eq("id", user.id)
    .maybeSingle()
  const role = row ? (Array.isArray(row.role) ? row.role[0] : row.role) : null
  const roleName = (role as { name?: string } | null)?.name
  if (!row || row.is_active === false || !roleName || !BANK_ADMIN_ROLES.includes(roleName)) {
    return apiError("Solo superadmin y finanzas pueden modificar cuentas bancarias", 403)
  }

  const userName =
    [row.first_name, row.last_name].filter(Boolean).join(" ").trim() || row.email || user.email || user.id
  return { userId: user.id, userName, service }
}

const GROUP_COLUMNS =
  "id, agency_id, currency_id, bank_name, account_name, account_number, clabe, initial_balance, initial_balance_date, is_active, created_at, agency:agencies(name)"

export interface BankGroupRecord {
  id: string
  agency_id: string
  currency_id: string
  bank_name: string
  account_name: string
  account_number: string | null
  clabe: string | null
  initial_balance: number | string | null
  initial_balance_date: string | null
  is_active: boolean | null
  created_at: string | null
  agency: { name: string } | { name: string }[] | null
}

// Todas las filas (una por agencia) que representan la misma cuenta, en el
// mismo orden que la función SQL: activas primero, luego la más antigua.
export async function getBankAccountGroup(service: SupabaseClient, id: string) {
  const { data: ref, error } = await service.from("bank_accounts").select(GROUP_COLUMNS).eq("id", id).maybeSingle()
  if (error) throw new Error(error.message)
  if (!ref) return null
  const reference = ref as unknown as BankGroupRecord

  const { data: candidates, error: candidatesError } = await service
    .from("bank_accounts")
    .select(GROUP_COLUMNS)
    .eq("currency_id", reference.currency_id)
  if (candidatesError) throw new Error(candidatesError.message)

  const key = bankAccountGroupKey(reference, reference.currency_id)
  const rows = ((candidates ?? []) as unknown as BankGroupRecord[])
    .filter((row) => bankAccountGroupKey(row, row.currency_id) === key)
    .sort((a, b) => {
      const activeDiff = Number(b.is_active !== false) - Number(a.is_active !== false)
      if (activeDiff !== 0) return activeDiff
      const created = (a.created_at || "").localeCompare(b.created_at || "")
      return created !== 0 ? created : a.id.localeCompare(b.id)
    })
  return { reference, rows }
}

export function agencyNameOf(row: BankGroupRecord): string | null {
  const agency = Array.isArray(row.agency) ? row.agency[0] : row.agency
  return agency?.name ?? null
}

export async function logBankAccountChange(
  admin: BankAdmin,
  entry: {
    ids: string[]
    action: BankAuditAction
    oldValues?: Record<string, unknown> | null
    newValues?: Record<string, unknown> | null
    reason?: string | null
  },
) {
  const { error } = await admin.service.from("bank_account_audit_log").insert({
    bank_account_ids: entry.ids,
    action: entry.action,
    old_values: entry.oldValues ?? null,
    new_values: entry.newValues ?? null,
    reason: entry.reason?.trim() || null,
    user_id: admin.userId,
    user_name: admin.userName,
  })
  if (error) throw new Error(`No se pudo registrar el cambio en el historial: ${error.message}`)
}

export const EDITABLE_FIELDS = [
  "currency_id",
  "bank_name",
  "account_name",
  "account_number",
  "clabe",
  "swift_code",
  "iban",
  "account_type",
  "is_primary",
  "notes",
] as const

export type EditableField = (typeof EDITABLE_FIELDS)[number]
export type BankAccountFields = Partial<Record<EditableField, string | boolean | null>>

const TEXT_LIMITS: Record<string, number> = {
  bank_name: 100,
  account_name: 150,
  account_number: 34,
  swift_code: 11,
  iban: 34,
  notes: 1000,
}

// Valida solo los campos permitidos; cualquier otro (saldo, agencia, estado) se ignora.
export function parseBankAccountFields(
  input: unknown,
  { requireCore }: { requireCore: boolean },
): { fields: BankAccountFields } | { error: string } {
  if (!input || typeof input !== "object") return { error: "Datos de la cuenta inválidos" }
  const source = input as Record<string, unknown>
  const fields: BankAccountFields = {}

  for (const key of EDITABLE_FIELDS) {
    if (!(key in source)) continue
    const value = source[key]

    if (key === "is_primary") {
      if (typeof value !== "boolean") return { error: "Principal debe ser verdadero o falso" }
      fields.is_primary = value
      continue
    }
    if (value !== null && typeof value !== "string") return { error: `Valor inválido en ${key}` }
    const text = typeof value === "string" ? value.trim() : ""

    if (key === "currency_id") {
      if (!UUID_RE.test(text)) return { error: "Moneda inválida" }
      fields.currency_id = text
    } else if (key === "account_type") {
      if (!(BANK_ACCOUNT_TYPES as readonly string[]).includes(text)) return { error: "Tipo de cuenta inválido" }
      fields.account_type = text
    } else if (key === "clabe") {
      if (text && !/^\d{1,18}$/.test(text)) return { error: "La CLABE solo lleva dígitos (máximo 18)" }
      fields.clabe = text || null
    } else {
      const limit = TEXT_LIMITS[key]
      if (text.length > limit) return { error: `${key} admite máximo ${limit} caracteres` }
      if ((key === "bank_name" || key === "account_name") && !text) {
        return { error: key === "bank_name" ? "Falta el nombre del banco" : "Falta el nombre de la cuenta" }
      }
      fields[key] = text || null
    }
  }

  if (requireCore && (!fields.currency_id || !fields.bank_name || !fields.account_name)) {
    return { error: "Faltan moneda, banco o nombre de la cuenta" }
  }
  return { fields }
}

export function parseReason(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 1000) : ""
}
