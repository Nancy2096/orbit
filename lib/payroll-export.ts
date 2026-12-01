import * as XLSX from "xlsx"
import type { createClient } from "@/lib/supabase/client"
import { isActiveDuringPeriod } from "@/lib/payroll-currency"
import { convertItemToMxn, loanDueInPeriod, loanStartedByPeriodEnd } from "@/lib/payroll-item-currency"

type SupabaseClient = ReturnType<typeof createClient>

// Estructuras mínimas necesarias para calcular y exportar la tabla de nómina.
// Se replica fielmente la lógica del detalle (app/dashboard/hr/payroll/[id]).
export interface PayrollExportStaff {
  id: string
  first_name: string
  last_name: string
  position: string | null
  monthly_salary: number | null
  payment_frequency: string | null
  is_active: boolean
  agency_id: string | null
  employment_status: string | null
  hire_date: string | null
  status_change_date: string | null
  finiquito: number | null
  finiquito_paid_at: string | null
  bank_name: string | null
  bank_clabe: string | null
  bank_account_number: string | null
}

export interface PayrollExportPeriod {
  id: string
  period_name: string
  period_type: string
  start_date: string
  end_date: string
  payment_date: string | null
  status: string
  payment_concept: string | null
  agency_id: string | null
  // Ajuste de impuestos/deducciones guardado y aprobado para el periodo.
  tax_config: {
    taxRate: number
    imssRate: number
    isrRate: number
    otherDeductions: number
  } | null
  // Snapshot congelado de los renglones (se guarda al aprobar/pagar). Si existe,
  // es la fuente de verdad: refleja exactamente lo que se pagó en el periodo.
  entries_snapshot?: unknown
}

export interface PayrollExportCommissionItem {
  commission_type: string
  description: string | null
  base_amount: number | null
  commission_percentage: number | null
  commission_amount: number
  status: string
  date: string | null
}

export interface PayrollExportBonusItem {
  bonus_type: string | null
  description: string | null
  amount: number
  status: string
  date: string | null
}

export interface PayrollExportEntry {
  staff: PayrollExportStaff
  base_salary: number
  bonuses: number
  commissions: number
  finiquito: number
  loanDeductions: number
  deductions: number
  taxes: number
  gross_pay: number
  net_pay: number
  // Detalle de los conceptos aplicados en el periodo (para las hojas del XLS).
  commissionItems: PayrollExportCommissionItem[]
  bonusItems: PayrollExportBonusItem[]
}

// Nota del periodo (con su registro de autoría) para la hoja "Notas".
export interface PayrollExportNote {
  content: string
  createdBy: string
  createdAt: string | null
  updatedBy: string
  updatedAt: string | null
  deletedBy: string
  deletedAt: string | null
  state: string
}

// Cálculo del salario base del periodo (idéntico al del detalle de nómina).
export function calculateBaseSalary(
  staff: PayrollExportStaff,
  periodType: string,
  startDate?: string | null,
  endDate?: string | null,
): number {
  const monthlySalary = staff.monthly_salary || 0
  const frequency = staff.payment_frequency || "biweekly"
  const dailyRate = monthlySalary / 30.5

  const parseDate = (s?: string | null) => (s ? new Date(s + "T00:00:00Z") : null)
  const daysInclusive = (a: Date, b: Date) => Math.floor((b.getTime() - a.getTime()) / 86400000) + 1

  const periodStart = parseDate(startDate)
  const periodEnd = parseDate(endDate)
  const hire = parseDate(staff.hire_date)
  const exit = !staff.is_active && staff.status_change_date ? parseDate(staff.status_change_date) : null

  const standardSalary = (): number => {
    switch (periodType) {
      case "semanal":
        return monthlySalary / 4
      case "quincenal": {
        const startDay = periodStart ? periodStart.getUTCDate() : 1
        const isFirstHalf = startDay <= 15
        if (frequency === "monthly") return isFirstHalf ? 0 : monthlySalary
        return monthlySalary / 2
      }
      case "mensual":
        return monthlySalary
      default:
        return monthlySalary
    }
  }

  if (frequency === "monthly") {
    if (periodType === "quincenal" && periodStart && periodStart.getUTCDate() <= 15) {
      return 0
    }
    const ref = periodEnd || periodStart
    if (!ref) return monthlySalary
    const monthStart = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1))
    const monthEnd = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + 1, 0))
    const isPartial = (hire && hire > monthStart) || (exit && exit < monthEnd)
    if (!isPartial) return monthlySalary
    const activeStart = hire && hire > monthStart ? hire : monthStart
    const activeEnd = exit && exit < monthEnd ? exit : monthEnd
    if (activeEnd < activeStart) return 0
    return Math.round(dailyRate * daysInclusive(activeStart, activeEnd) * 100) / 100
  }

  if (periodStart && periodEnd) {
    const isPartial = (hire && hire > periodStart) || (exit && exit < periodEnd)
    if (isPartial) {
      const activeStart = hire && hire > periodStart ? hire : periodStart
      const activeEnd = exit && exit < periodEnd ? exit : periodEnd
      if (activeEnd < activeStart) return 0
      return Math.round(dailyRate * daysInclusive(activeStart, activeEnd) * 100) / 100
    }
  }

  return standardSalary()
}

// Normaliza el snapshot congelado (JSONB) a la estructura de exportación.
// Devuelve null si no hay snapshot utilizable, para caer al cálculo en vivo.
function mapSnapshotToEntries(raw: unknown): PayrollExportEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const num = (v: unknown) => Number(v ?? 0) || 0
  const str = (v: unknown) => (v == null ? null : String(v))

  return raw.map((e: Record<string, any>) => {
    const staffRaw = e.staff || {}
    const commissionItems: PayrollExportCommissionItem[] = Array.isArray(e.commissionItems)
      ? e.commissionItems.map((c: Record<string, any>) => ({
          commission_type: c.commission_type || "sale",
          description: str(c.description),
          base_amount: c.base_amount != null ? num(c.base_amount) : null,
          commission_percentage: c.commission_percentage != null ? num(c.commission_percentage) : null,
          commission_amount: num(c.commission_amount),
          status: c.status || "",
          date: str(c.period_date || c.created_at),
        }))
      : []
    const bonusItems: PayrollExportBonusItem[] = Array.isArray(e.bonusItems)
      ? e.bonusItems.map((b: Record<string, any>) => ({
          bonus_type: str(b.bonus_type),
          description: str(b.description),
          amount: num(b.amount),
          status: b.status || "",
          date: str(b.effective_date || b.created_at),
        }))
      : []

    return {
      staff: {
        id: staffRaw.id || "",
        first_name: staffRaw.first_name || "",
        last_name: staffRaw.last_name || "",
        position: str(staffRaw.position),
        monthly_salary: staffRaw.monthly_salary ?? null,
        payment_frequency: staffRaw.payment_frequency ?? null,
        is_active: staffRaw.is_active ?? true,
        agency_id: staffRaw.agency_id ?? null,
        employment_status: staffRaw.employment_status ?? null,
        hire_date: staffRaw.hire_date ?? null,
        status_change_date: staffRaw.status_change_date ?? null,
        finiquito: staffRaw.finiquito ?? null,
        finiquito_paid_at: staffRaw.finiquito_paid_at ?? null,
        bank_name: staffRaw.bank_name ?? null,
        bank_clabe: staffRaw.bank_clabe ?? null,
        bank_account_number: staffRaw.bank_account_number ?? null,
      },
      base_salary: num(e.base_salary),
      bonuses: num(e.bonuses),
      commissions: num(e.commissions),
      finiquito: num(e.finiquito),
      loanDeductions: num(e.loanDeductions),
      deductions: num(e.deductions),
      taxes: num(e.taxes),
      gross_pay: num(e.gross_pay),
      net_pay: num(e.net_pay),
      commissionItems,
      bonusItems,
    }
  })
}

// Recalcula las entradas de nómina de un periodo desde staff/bonos/comisiones/préstamos.
// Refleja lo que muestra el detalle al cargar (impuestos estimados al 10%).
export async function computePayrollEntries(
  supabase: SupabaseClient,
  period: PayrollExportPeriod,
  includeGlobalStaff = false,
): Promise<PayrollExportEntry[]> {
  // Si el periodo tiene un snapshot congelado (guardado al aprobar/pagar), esa
  // es la fuente de verdad y debe usarse tal cual: es lo que muestra el detalle
  // y lo que realmente se pagó. Recalcular en vivo daría totales distintos
  // porque bonos/comisiones pueden haber cambiado o caer fuera del rango de
  // fechas del periodo (p. ej. bonos con fecha de julio pagados en agosto).
  const snapshotEntries = mapSnapshotToEntries(period.entries_snapshot)
  if (snapshotEntries) return snapshotEntries

  const isGlobalPeriod = !period.agency_id

  let staffQuery = supabase.from("staff").select("*").order("first_name")

  if (isGlobalPeriod) {
    // Periodo global: todo el personal.
  } else if (includeGlobalStaff) {
    staffQuery = staffQuery.or(`agency_id.eq.${period.agency_id},agency_id.is.null`)
  } else {
    staffQuery = staffQuery.eq("agency_id", period.agency_id)
  }

  const { data: staffRaw } = await staffQuery

  const staffData = (staffRaw || []).filter((s) =>
    isActiveDuringPeriod(s, period.start_date, period.end_date),
  )

  const staffIds = staffData.map((s) => s.id)
  const bonusesByStaff: Record<string, number> = {}
  const commissionsByStaff: Record<string, number> = {}
  const loanDeductionsByStaff: Record<string, number> = {}
  const commissionItemsByStaff: Record<string, PayrollExportCommissionItem[]> = {}
  const bonusItemsByStaff: Record<string, PayrollExportBonusItem[]> = {}

  // En una nómina ya pagada solo cuentan los conceptos realmente pagados
  // (igual que en el detalle); los pendientes/aprobados no formaron parte.
  const isPaidPeriod = period.status === "paid"

  const start = period.start_date
  const end = period.end_date
  const inPeriod = (dateStr: string | null | undefined, fallback: string | null | undefined) => {
    const raw = dateStr || fallback
    if (!raw) return false
    const d = String(raw).slice(0, 10)
    return d >= start && d <= end
  }

  if (staffIds.length > 0) {
    const [bonusesRes, commissionsRes, loansRes, currenciesRes] = await Promise.all([
      supabase
        .from("bonuses")
        .select("staff_id, amount, currency_id, bonus_type, description, benefit_type, status, effective_date, created_at")
        .in("staff_id", staffIds)
        .in("status", ["approved", "paid"]),
      supabase
        .from("commissions")
        .select(
          "staff_id, commission_type, description, base_amount, commission_percentage, commission_amount, status, period_date, created_at",
        )
        .in("staff_id", staffIds)
        .in("status", ["approved", "paid"]),
      supabase
        .from("loans")
        .select("staff_id, payment_amount, remaining_balance, status, start_date, payment_frequency")
        .in("staff_id", staffIds)
        .in("status", ["active", "approved"]),
      supabase.from("currencies").select("id, code"),
    ])

    const codeByCurrencyId = new Map(
      (currenciesRes.data || []).map((c: { id: string; code: string }) => [c.id, c.code]),
    )
    const staffById = new Map(staffData.map((s) => [s.id, s]))

    for (const b of bonusesRes.data || []) {
      if (b.benefit_type === "free_days") continue
      if (isPaidPeriod && b.status !== "paid") continue
      if (!inPeriod(b.effective_date, b.created_at)) continue
      const s = staffById.get(b.staff_id)
      const conv = convertItemToMxn(
        b.amount,
        b.currency_id ? codeByCurrencyId.get(b.currency_id) : "MXN",
        s?.payroll_payment_currency_id ? codeByCurrencyId.get(s.payroll_payment_currency_id) : "MXN",
        s?.payroll_exchange_rate,
      )
      bonusesByStaff[b.staff_id] = (bonusesByStaff[b.staff_id] || 0) + conv.mxn
      ;(bonusItemsByStaff[b.staff_id] ||= []).push({
        bonus_type: b.bonus_type ?? null,
        description: b.description ?? null,
        amount: conv.mxn,
        status: b.status,
        date: (b.effective_date || b.created_at || null) as string | null,
      })
    }
    for (const c of commissionsRes.data || []) {
      if (isPaidPeriod && c.status !== "paid") continue
      if (!inPeriod(c.period_date, c.created_at)) continue
      commissionsByStaff[c.staff_id] =
        (commissionsByStaff[c.staff_id] || 0) + Number(c.commission_amount || 0)
      ;(commissionItemsByStaff[c.staff_id] ||= []).push({
        commission_type: c.commission_type,
        description: c.description ?? null,
        base_amount: c.base_amount ?? null,
        commission_percentage: c.commission_percentage ?? null,
        commission_amount: Number(c.commission_amount || 0),
        status: c.status,
        date: (c.period_date || c.created_at || null) as string | null,
      })
    }
    for (const l of loansRes.data || []) {
      if (!loanStartedByPeriodEnd(l.start_date, end)) continue
      if (!loanDueInPeriod(l.payment_frequency, period.period_type, start)) continue
      const remaining = Number(l.remaining_balance ?? 0)
      if (remaining <= 0) continue
      const amount = Math.min(Number(l.payment_amount || 0), remaining)
      if (amount <= 0) continue
      loanDeductionsByStaff[l.staff_id] = (loanDeductionsByStaff[l.staff_id] || 0) + amount
    }
  }

  // Usar la configuración de impuestos/deducciones guardada y aprobada para el
  // periodo. Si no existe (periodos antiguos), se usan los valores por defecto
  // que muestra el detalle.
  const config = {
    taxRate: period.tax_config?.taxRate ?? 10,
    imssRate: period.tax_config?.imssRate ?? 3,
    isrRate: period.tax_config?.isrRate ?? 0,
    otherDeductions: period.tax_config?.otherDeductions ?? 0,
  }
  const taxRate = (config.taxRate + config.imssRate + config.isrRate) / 100

  return staffData.map((staff) => {
    const baseSalary = calculateBaseSalary(staff, period.period_type, period.start_date, period.end_date)
    const bonuses = bonusesByStaff[staff.id] || 0
    const commissions = commissionsByStaff[staff.id] || 0
    const finiquito =
      staff.employment_status === "terminated" && !staff.finiquito_paid_at
        ? Number(staff.finiquito || 0)
        : 0
    const deductions = config.otherDeductions
    const loanDeductions = loanDeductionsByStaff[staff.id] || 0
    const grossPay = baseSalary + bonuses + commissions + finiquito
    const taxes = grossPay * taxRate
    const netPay = grossPay - deductions - loanDeductions - taxes

    return {
      staff,
      base_salary: baseSalary,
      bonuses,
      commissions,
      finiquito,
      loanDeductions,
      deductions,
      taxes,
      gross_pay: grossPay,
      net_pay: netPay,
      commissionItems: commissionItemsByStaff[staff.id] || [],
      bonusItems: bonusItemsByStaff[staff.id] || [],
    }
  })
}

// Consulta las notas del periodo (con su registro de autoría) para el XLS.
export async function fetchPayrollNotes(
  supabase: SupabaseClient,
  periodId: string,
): Promise<PayrollExportNote[]> {
  const { data } = await supabase
    .from("payroll_notes")
    .select(
      "content, created_at, updated_at, deleted_at, " +
        "created_by_user:users!created_by(first_name, last_name, email), " +
        "updated_by_user:users!updated_by(first_name, last_name, email), " +
        "deleted_by_user:users!deleted_by(first_name, last_name, email)",
    )
    .eq("payroll_period_id", periodId)
    .order("created_at", { ascending: true })

  const label = (u: { first_name?: string | null; last_name?: string | null; email?: string | null } | null) => {
    if (!u) return ""
    const name = `${u.first_name || ""} ${u.last_name || ""}`.trim()
    return name || u.email || ""
  }

  return (data || []).map((n: Record<string, any>) => ({
    content: n.content,
    createdBy: label(n.created_by_user),
    createdAt: n.created_at ?? null,
    updatedBy: label(n.updated_by_user),
    updatedAt: n.updated_at ?? null,
    deletedBy: label(n.deleted_by_user),
    deletedAt: n.deleted_at ?? null,
    state: n.deleted_at ? "Eliminada" : n.updated_at ? "Editada" : "Activa",
  }))
}

// Genera y descarga un archivo .xls con la tabla de nómina del periodo, incluyendo
// las hojas de detalle: Comisiones, Bonos y Notas del periodo.
export function exportPayrollToXls(
  period: PayrollExportPeriod,
  entries: PayrollExportEntry[],
  notes: PayrollExportNote[] = [],
) {
  const round2 = (n: number) => Math.round(n * 100) / 100
  const fmtDay = (v: string | null | undefined) =>
    v ? new Date(String(v).slice(0, 10) + "T00:00:00Z").toLocaleDateString("es-MX", { timeZone: "UTC" }) : ""
  const fmtDateTime = (v: string | null | undefined) => (v ? new Date(v).toLocaleString("es-MX") : "")
  const staffName = (e: PayrollExportEntry) => `${e.staff.first_name} ${e.staff.last_name}`.trim()

  const rows = entries.map((e) => ({
    Colaborador: `${e.staff.first_name} ${e.staff.last_name}`.trim(),
    Puesto: e.staff.position || "",
    Banco: e.staff.bank_name || "",
    "CLABE Interbancaria": e.staff.bank_clabe || "",
    Concepto: period.payment_concept || "",
    "Salario Base": round2(e.base_salary),
    Bonos: round2(e.bonuses),
    Comisiones: round2(e.commissions),
    Finiquito: round2(e.finiquito),
    Préstamos: round2(e.loanDeductions),
    Deducciones: round2(e.deductions),
    Impuestos: round2(e.taxes),
    "Total Bruto": round2(e.gross_pay),
    "Total Neto": round2(e.net_pay),
  }))

  // Fila de totales al final.
  if (rows.length > 0) {
    rows.push({
      Colaborador: "TOTAL",
      Puesto: "",
      Banco: "",
      "CLABE Interbancaria": "",
      Concepto: "",
      "Salario Base": round2(entries.reduce((s, e) => s + e.base_salary, 0)),
      Bonos: round2(entries.reduce((s, e) => s + e.bonuses, 0)),
      Comisiones: round2(entries.reduce((s, e) => s + e.commissions, 0)),
      Finiquito: round2(entries.reduce((s, e) => s + e.finiquito, 0)),
      Préstamos: round2(entries.reduce((s, e) => s + e.loanDeductions, 0)),
      Deducciones: round2(entries.reduce((s, e) => s + e.deductions, 0)),
      Impuestos: round2(entries.reduce((s, e) => s + e.taxes, 0)),
      "Total Bruto": round2(entries.reduce((s, e) => s + e.gross_pay, 0)),
      "Total Neto": round2(entries.reduce((s, e) => s + e.net_pay, 0)),
    })
  }

  const worksheet = XLSX.utils.json_to_sheet(rows)
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, worksheet, "Nómina")

  // Hoja de Comisiones (con desglose base × porcentaje).
  const comisiones: Record<string, unknown>[] = []
  for (const e of entries) {
    for (const c of e.commissionItems || []) {
      comisiones.push({
        Colaborador: staffName(e),
        Tipo: c.commission_type,
        Descripción: c.description || "",
        Base: c.base_amount ?? "",
        "Porcentaje (%)": c.commission_percentage ?? "",
        Monto: round2(c.commission_amount),
        Estado: c.status === "paid" ? "Pagada" : "Aprobada",
        Fecha: fmtDay(c.date),
      })
    }
  }
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(comisiones.length ? comisiones : [{ Aviso: "Sin comisiones en el periodo" }]),
    "Comisiones",
  )

  // Hoja de Bonos.
  const bonos: Record<string, unknown>[] = []
  for (const e of entries) {
    for (const b of e.bonusItems || []) {
      bonos.push({
        Colaborador: staffName(e),
        Tipo: b.bonus_type || "",
        Descripción: b.description || "",
        Monto: round2(b.amount),
        Estado: b.status === "paid" ? "Pagado" : "Aprobado",
        Fecha: fmtDay(b.date),
      })
    }
  }
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(bonos.length ? bonos : [{ Aviso: "Sin bonos en el periodo" }]),
    "Bonos",
  )

  // Hoja de Notas del periodo.
  const notas = notes.map((n) => ({
    Nota: n.content,
    "Creada por": n.createdBy,
    "Creada el": fmtDateTime(n.createdAt),
    "Editada por": n.updatedBy,
    "Editada el": fmtDateTime(n.updatedAt),
    "Eliminada por": n.deletedBy,
    "Eliminada el": fmtDateTime(n.deletedAt),
    Estado: n.state,
  }))
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(notas.length ? notas : [{ Aviso: "Sin notas en el periodo" }]),
    "Notas",
  )

  const safeName = period.period_name.replace(/[^\w\-]+/g, "_")
  XLSX.writeFile(workbook, `Nomina_${safeName}.xls`, { bookType: "xls" })
}
