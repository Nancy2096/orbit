// Mismo rango que el trigger trg_00_date_range (scripts/record_date_range_guard.sql).
export const MIN_RECORD_DATE = "2026-01-01"
export const MAX_RECORD_DATE = "2030-12-31"

// Solo la fecha de emisión/vencimiento de facturas históricas (scripts/historical_invoices_setup.sql).
export const HISTORICAL_MIN_DATE = "2015-01-01"
export const HISTORICAL_MAX_DATE = "2025-12-31"

// Los bancos en Orbit empiezan con su saldo inicial; los abonos hasta esa fecha (inclusive) ya están dentro de él.
// Cuentas sin fecha de saldo inicial usan el 31/07/2026 (scripts/pago_previo_orbit_corte_aplicar.sql).
export const PRE_ORBIT_DEFAULT_LAST_DATE = "2026-07-31"

export function preOrbitLastDate(initialBalanceDate: string | null | undefined): string {
  return initialBalanceDate || PRE_ORBIT_DEFAULT_LAST_DATE
}

export function canManageHistorical(roleName: string | null | undefined): boolean {
  return roleName === "superadmin" || roleName === "finanzas"
}

export function isRecordDateInRange(value: string | null | undefined): boolean {
  if (!value) return true
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= MIN_RECORD_DATE && value <= MAX_RECORD_DATE
}
