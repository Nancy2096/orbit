// Mismo rango que el trigger trg_00_date_range (scripts/record_date_range_guard.sql).
export const MIN_RECORD_DATE = "2026-01-01"
export const MAX_RECORD_DATE = "2030-12-31"

export function isRecordDateInRange(value: string | null | undefined): boolean {
  if (!value) return true
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= MIN_RECORD_DATE && value <= MAX_RECORD_DATE
}
