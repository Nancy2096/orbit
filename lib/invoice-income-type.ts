export const INCOME_TYPES = ["agency_income", "client_investment"] as const

export type IncomeType = (typeof INCOME_TYPES)[number]

export const INCOME_TYPE_LABELS: Record<IncomeType, string> = {
  agency_income: "Ingreso de la agencia",
  client_investment: "Inversión del cliente",
}

export const INCOME_TYPE_SHORT_LABELS: Record<IncomeType, string> = {
  agency_income: "Agencia",
  client_investment: "Inversión",
}

export function isIncomeType(value: unknown): value is IncomeType {
  return typeof value === "string" && (INCOME_TYPES as readonly string[]).includes(value)
}

/** A line without its own type follows the invoice's type. */
export function resolveLineIncomeType(lineType: IncomeType | null | undefined, invoiceType: IncomeType): IncomeType {
  return lineType ?? invoiceType
}

export interface InvoiceIncomeSplit {
  invoice_id: string
  investment_subtotal: number | string
  investment_total: number | string
  agency_subtotal: number | string
  agency_total: number | string
}

interface SplitQueryClient {
  from: (table: string) => {
    select: (columns: string) => {
      in: (column: string, values: string[]) => PromiseLike<{ data: unknown; error: unknown }>
    }
  }
}

/**
 * Investment totals per invoice. Returns an empty map when the view is not
 * applied yet, so reports keep their previous totals until step 7 runs.
 */
export async function fetchInvestmentTotals(
  supabase: SplitQueryClient,
  invoiceIds: string[],
): Promise<Map<string, InvoiceIncomeSplit>> {
  const result = new Map<string, InvoiceIncomeSplit>()
  const chunkSize = 200
  for (let i = 0; i < invoiceIds.length; i += chunkSize) {
    const chunk = invoiceIds.slice(i, i + chunkSize)
    const { data, error } = await supabase
      .from("invoice_income_split")
      .select("invoice_id, investment_subtotal, investment_total, agency_subtotal, agency_total")
      .in("invoice_id", chunk)
    if (error || !Array.isArray(data)) return new Map()
    for (const row of data as InvoiceIncomeSplit[]) result.set(row.invoice_id, row)
  }
  return result
}

/** Invoice total without its client-investment lines. */
export function agencyPortion(
  invoiceTotal: number,
  split: Pick<InvoiceIncomeSplit, "investment_total"> | undefined,
): number {
  return invoiceTotal - Number(split?.investment_total || 0)
}
