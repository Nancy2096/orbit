export type TerminationTiming = "before" | "within"

export interface TerminationReviewRow {
  periodId: string
  periodName: string
  status: string
  startDate: string
  endDate: string
  staffId: string
  name: string
  terminationDate: string
  timing: TerminationTiming
  netPay: number | null
  finiquito: number | null
  inSnapshot: boolean
  paymentCancelled: boolean
}

export interface TerminationStaffLike {
  employment_status?: string | null
  status_change_date?: string | null
}

// "before": la baja es anterior al inicio del periodo (no debió pagarse).
// "within": la baja cae dentro del periodo (sueldo proporcional / finiquito).
export function terminationTiming(
  staff: TerminationStaffLike | null | undefined,
  startDate: string,
  endDate: string,
): TerminationTiming | null {
  if (!staff || staff.employment_status !== "terminated" || !staff.status_change_date) return null
  const date = String(staff.status_change_date).slice(0, 10)
  if (date < startDate) return "before"
  if (date <= endDate) return "within"
  return null
}

export const formatDay = (date: string | null | undefined) =>
  date
    ? new Date(`${String(date).slice(0, 10)}T00:00:00Z`).toLocaleDateString("es-MX", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      })
    : "—"
