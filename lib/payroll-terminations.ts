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
  is_active?: boolean | null
  employment_status?: string | null
  status_change_date?: string | null
}

// status_change_date solo es fecha de baja cuando la persona no está activa;
// en activos se limpia al reactivar.
export function terminationDate(staff: TerminationStaffLike | null | undefined): string | null {
  if (!staff?.status_change_date) return null
  const isOut = staff.employment_status === "terminated" || staff.is_active === false
  return isOut ? String(staff.status_change_date).slice(0, 10) : null
}

// Se decide solo por la fecha de baja frente al periodo:
// "before": baja anterior al inicio (no se incluye al calcular).
// "within": baja desde el inicio y anterior al fin (se incluye con aviso).
// Una baja el último día o después del periodo no genera aviso.
export function terminationTiming(
  staff: TerminationStaffLike | null | undefined,
  startDate: string,
  endDate: string,
): TerminationTiming | null {
  const date = terminationDate(staff)
  if (!date) return null
  if (date < startDate) return "before"
  if (date < endDate) return "within"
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
