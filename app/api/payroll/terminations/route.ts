import { NextResponse } from "next/server"
import { getPayrollActor, type SnapshotEntry } from "@/lib/payroll-reconciliation-server"
import { terminationDate, terminationTiming, type TerminationReviewRow } from "@/lib/payroll-terminations"

export const runtime = "nodejs"

// Nóminas (no canceladas) con colaboradores dados de baja antes o durante el periodo.
export async function GET() {
  const actor = await getPayrollActor()
  if (!actor) return NextResponse.json({ error: "No autorizado" }, { status: 401 })
  const { service } = actor

  const [periodsRes, staffRes] = await Promise.all([
    service
      .from("payroll_periods")
      .select("id, period_name, status, start_date, end_date, agency_id, entries_snapshot")
      .neq("status", "cancelled")
      .order("start_date", { ascending: false })
      .limit(200),
    service
      .from("staff")
      .select("id, first_name, last_name, agency_id, is_active, employment_status, status_change_date")
      .not("status_change_date", "is", null),
  ])
  if (periodsRes.error) return NextResponse.json({ error: periodsRes.error.message }, { status: 500 })
  if (staffRes.error) return NextResponse.json({ error: staffRes.error.message }, { status: 500 })

  const terminated = (staffRes.data ?? []).filter((s) => terminationDate(s) !== null)
  const byId = new Map(terminated.map((s) => [s.id, s]))
  const fullName = (s: { first_name?: string | null; last_name?: string | null }) =>
    `${s.first_name ?? ""} ${s.last_name ?? ""}`.replace(/\s+/g, " ").trim() || "Colaborador"

  const rows: TerminationReviewRow[] = []
  for (const p of periodsRes.data ?? []) {
    const base = {
      periodId: p.id,
      periodName: p.period_name,
      status: p.status,
      startDate: p.start_date,
      endDate: p.end_date,
    }
    const snapshot = (Array.isArray(p.entries_snapshot) ? p.entries_snapshot : []) as SnapshotEntry[]

    if (p.status !== "draft" && snapshot.length > 0) {
      for (const e of snapshot) {
        const s = byId.get(e.staff_id)
        const timing = terminationTiming(s, p.start_date, p.end_date)
        if (!s || !timing) continue
        rows.push({
          ...base,
          staffId: s.id,
          name: fullName(s),
          terminationDate: String(s.status_change_date).slice(0, 10),
          timing,
          netPay: Number(e.net_pay) || 0,
          finiquito: Number(e.finiquito) || 0,
          inSnapshot: true,
          paymentCancelled: e.payment_cancelled === true,
        })
      }
      continue
    }

    // Sin líneas guardadas: no se sabe a quién se pagó. Se listan las bajas
    // dentro del periodo (las anteriores se omiten al calcular).
    for (const s of terminated) {
      if (p.agency_id && s.agency_id && s.agency_id !== p.agency_id) continue
      if (terminationTiming(s, p.start_date, p.end_date) !== "within") continue
      rows.push({
        ...base,
        staffId: s.id,
        name: fullName(s),
        terminationDate: String(s.status_change_date).slice(0, 10),
        timing: "within",
        netPay: null,
        finiquito: null,
        inSnapshot: false,
        paymentCancelled: false,
      })
    }
  }

  return NextResponse.json({ rows })
}
