// Mismo rango que el trigger trg_00_date_range (scripts/record_date_range_guard.sql).
export const MIN_RECORD_DATE = "2026-01-01"
export const MAX_RECORD_DATE = "2030-12-31"

// Solo la fecha de emisión/vencimiento de facturas históricas (scripts/historical_invoices_setup.sql).
export const HISTORICAL_MIN_DATE = "2015-01-01"
export const HISTORICAL_MAX_DATE = "2025-12-31"

export function canManageHistorical(roleName: string | null | undefined): boolean {
  return roleName === "superadmin" || roleName === "finanzas"
}

export function isRecordDateInRange(value: string | null | undefined): boolean {
  if (!value) return true
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= MIN_RECORD_DATE && value <= MAX_RECORD_DATE
}
