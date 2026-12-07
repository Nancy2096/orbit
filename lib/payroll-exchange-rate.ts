import type { SupabaseClient } from "@supabase/supabase-js"

// Tipo de cambio único de la nómina: MXN por 1 USD. Se usa para todos los
// colaboradores que cobran en dólares y para bonos/incentivos/comisiones en USD.

export const MAX_EXCHANGE_RATE = 1000

export const roundRate = (n: number) => Math.round(n * 10000) / 10000

export function parseExchangeRate(value: string | number | null | undefined): number | null {
  if (value == null || value === "") return null
  const n = typeof value === "number" ? value : Number.parseFloat(String(value).replace(",", "."))
  if (!Number.isFinite(n) || n <= 0 || n > MAX_EXCHANGE_RATE) return null
  return roundRate(n)
}

export const formatRate = (n: number | null | undefined) =>
  n == null ? "Sin capturar" : Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 4 })

export interface PreviousExchangeRate {
  rate: number
  periodId: string
  periodName: string
}

// Tipo de cambio de la nómina anterior más reciente que lo tenga capturado.
export async function fetchPreviousExchangeRate(
  supabase: SupabaseClient,
  options: { excludeId?: string; beforeDate?: string } = {},
): Promise<PreviousExchangeRate | null> {
  let query = supabase
    .from("payroll_periods")
    .select("id, period_name, exchange_rate, end_date")
    .not("exchange_rate", "is", null)
    .order("end_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
  if (options.excludeId) query = query.neq("id", options.excludeId)
  if (options.beforeDate) query = query.lt("end_date", options.beforeDate)
  const { data, error } = await query
  if (error) throw error
  const row = data?.[0]
  if (!row || row.exchange_rate == null) return null
  return { rate: Number(row.exchange_rate), periodId: row.id, periodName: row.period_name }
}

export async function saveExchangeRate(
  periodId: string,
  rate: number,
  reason?: string,
): Promise<{ exchange_rate: number; changed: boolean }> {
  const res = await fetch(`/api/payroll/${periodId}/exchange-rate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rate, reason: reason ?? "" }),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || "No se pudo guardar el tipo de cambio")
  return json
}
