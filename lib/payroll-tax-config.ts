import type { createClient } from "@/lib/supabase/client"

type SupabaseBrowserClient = ReturnType<typeof createClient>

export interface PayrollTaxConfig {
  taxRate: number
  imssRate: number
  isrRate: number
  otherDeductions: number
}

export const FACTORY_TAX_CONFIG: PayrollTaxConfig = {
  taxRate: 10,
  imssRate: 3,
  isrRate: 0,
  otherDeductions: 0,
}

export interface TaxConfigSource {
  id: string
  period_name: string
  status: string
  end_date: string | null
}

export interface InheritedTaxConfig {
  config: PayrollTaxConfig
  source: TaxConfigSource | null
}

const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export function normalizeTaxConfig(raw: Partial<PayrollTaxConfig> | null | undefined): PayrollTaxConfig | null {
  if (!raw) return null
  return {
    taxRate: num(raw.taxRate),
    imssRate: num(raw.imssRate),
    isrRate: num(raw.isrRate),
    otherDeductions: num(raw.otherDeductions),
  }
}

export const totalTaxPercent = (c: PayrollTaxConfig) =>
  Math.round((c.taxRate + c.imssRate + c.isrRate) * 100) / 100

export const sameTaxConfig = (a: PayrollTaxConfig | null, b: PayrollTaxConfig | null) =>
  !!a &&
  !!b &&
  a.taxRate === b.taxRate &&
  a.imssRate === b.imssRate &&
  a.isrRate === b.isrRate &&
  a.otherDeductions === b.otherDeductions

/**
 * Tasas de la nómina anterior de la misma agencia (agency_id NULL = global).
 * Prefiere la última pagada; si no hay, la última con tasas guardadas. Sin
 * antecedentes, regresa las de fábrica con source = null para avisarlo.
 */
export async function fetchInheritedTaxConfig(
  supabase: SupabaseBrowserClient,
  agencyId: string | null,
): Promise<InheritedTaxConfig> {
  let query = supabase
    .from("payroll_periods")
    .select("id, period_name, status, end_date, tax_config")
    .not("tax_config", "is", null)
    .order("end_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(20)
  query = agencyId ? query.eq("agency_id", agencyId) : query.is("agency_id", null)

  const { data, error } = await query
  if (error) throw error

  const rows = data ?? []
  const pick = rows.find((r) => r.status === "paid") ?? rows[0]
  const config = pick ? normalizeTaxConfig(pick.tax_config) : null
  if (!pick || !config) return { config: FACTORY_TAX_CONFIG, source: null }

  return {
    config,
    source: { id: pick.id, period_name: pick.period_name, status: pick.status, end_date: pick.end_date },
  }
}

const isMissingFunction = (code?: string) => code === "PGRST202" || code === "42883"

/**
 * Guarda las tasas mediante payroll_set_tax_config, que también escribe la
 * bitácora detallada (antes/después, origen y correo). Si la migración aún no
 * se aplicó, guarda directo y regresa audited = false para avisar.
 */
export async function saveTaxConfig(
  supabase: SupabaseBrowserClient,
  params: {
    periodId: string
    config: PayrollTaxConfig
    kind: "inherited" | "changed"
    reason?: string
    sourcePeriodId?: string | null
  },
): Promise<{ audited: boolean }> {
  const { error } = await supabase.rpc("payroll_set_tax_config", {
    p_period: params.periodId,
    p_config: params.config,
    p_kind: params.kind,
    p_reason: params.reason ?? null,
    p_source_period: params.sourcePeriodId ?? null,
  })
  if (!error) return { audited: true }
  if (!isMissingFunction(error.code)) throw error

  const { error: updateError } = await supabase
    .from("payroll_periods")
    .update({ tax_config: params.config })
    .eq("id", params.periodId)
  if (updateError) throw updateError
  return { audited: false }
}
