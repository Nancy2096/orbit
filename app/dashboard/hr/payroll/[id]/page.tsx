"use client"

import { useState, useEffect, use, useRef } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { upload } from "@vercel/blob/client"
import { createClient } from "@/lib/supabase/client"
import { getEntryPayment, isActiveDuringPeriod, sumByCurrency } from "@/lib/payroll-currency"
import { buildPayrollBreakdownItems, sumBreakdown } from "@/lib/payroll-bank-breakdown"
import { PayrollNotes } from "@/components/hr/payroll-notes"
import { PayrollHistory } from "@/components/hr/payroll-history"
import {
  usePayrollReconciliation,
  postReconciliation,
  ReconciliationToolbar,
  ReconciliationBadge,
  ReasonDialog,
  PayrollAuditLog,
  PeriodPaymentDateDialog,
  todayInMexico,
} from "@/components/hr/payroll-reconciliation"
import { TerminationAlert } from "@/components/hr/payroll-terminations"
import { StaffDateCorrections } from "@/components/hr/payroll-staff-date-corrections"
import { formatDay, terminationTiming, type TerminationStaffLike } from "@/lib/payroll-terminations"
import { Textarea } from "@/components/ui/textarea"
import { logPayrollHistory } from "@/lib/payroll-history"
import { normalizeTaxConfig, saveTaxConfig, sameTaxConfig, totalTaxPercent } from "@/lib/payroll-tax-config"
import { PayrollTaxRatesSummary } from "@/components/hr/payroll-tax-rates-summary"
import { usePermissions } from "@/components/dashboard/permissions-provider"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE } from "@/lib/date-limits"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import { 
  ArrowLeft, 
  Calculator, 
  DollarSign, 
  Users, 
  CheckCircle, 
  AlertCircle,
  Pencil,
  Save,
  FileText,
  Wallet,
  Settings,
  Upload,
  Paperclip,
  Download,
  X,
  Ban
} from "lucide-react"
import { toast } from "sonner"
import * as XLSX from "xlsx"
import { snapToPayday } from "@/lib/loan-schedule"
import { convertItemToMxn, loanDueInPeriod, loanStartedByPeriodEnd } from "@/lib/payroll-item-currency"
import { PayrollPreviewDiff } from "@/components/hr/payroll-preview-diff"
import { ExchangeRateImpact } from "@/components/hr/payroll-exchange-rate-impact"
import {
  fetchPreviousExchangeRate,
  formatRate,
  parseExchangeRate,
  saveExchangeRate,
  type PreviousExchangeRate,
} from "@/lib/payroll-exchange-rate"

interface PayrollPeriod {
  id: string
  period_name: string
  period_type: string
  start_date: string
  end_date: string
  payment_date: string | null
  status: string
  total_gross: number
  total_deductions: number
  total_net: number
  notes: string | null
  // Fechas de auditoría (no modificables): cuándo se calculó y cuándo se aprobó.
  calculated_at: string | null
  approved_at: string | null
  // Snapshot inmutable de los renglones al momento de calcular la nómina. Si
  // existe (nómina ya calculada/aprobada), se muestra tal cual y NO se
  // reconstruye con datos actuales.
  entries_snapshot: PayrollEntry[] | null
  // Concepto de pago (mismo para toda la nómina), editable al crear la nómina.
  payment_concept: string | null
  // Ajuste de impuestos/deducciones guardado para este periodo (se conserva
  // para que quien apruebe vea lo previamente configurado).
  tax_config: {
    taxRate: number
    imssRate: number
    isrRate: number
    otherDeductions: number
  } | null
  agency_id: string | null
  agency: {
    id: string
    name: string
  } | null
  // Corrección única de pagos en dólares ya realizados (una sola vez por periodo).
  usd_correction_at?: string | null
  // Tipo de cambio único de la nómina (MXN por USD) para todos los pagos en dólares.
  exchange_rate?: number | null
}

interface RateChange {
  from: number | null
  to: number
  reason: string
}

interface UsdPayrollMovement {
  id: string
  amount: number
  movement_date: string
  bank_name: string
  account_name: string
  currency_code: string
}

interface Staff {
  id: string
  first_name: string
  last_name: string
  position: string
  monthly_salary: number | null
  hourly_cost: number | null
  contract_type: string
  payment_frequency: string | null
  is_active: boolean
  agency_id: string | null
  employment_status: string | null
  hire_date: string | null
  status_change_date: string | null
  finiquito: number | null
  finiquito_paid_at: string | null
  // Información de pagos (de RRHH > Personal > Información de pagos)
  bank_name: string | null
  bank_clabe: string | null
  bank_account_number: string | null
  // Banco que paga el sueldo (RRHH > Personal > Información Laboral)
  payroll_bank_name: string | null
  // Moneda del sueldo (currency_id) y, si se paga en otra moneda, la moneda de
  // pago y el tipo de cambio capturados en Sueldos y salarios.
  currency_id: string | null
  payroll_payment_currency_id: string | null
  payroll_exchange_rate: number | null
}

interface CommissionItem {
  id: string
  commission_type: string
  description: string | null
  // Desglose de cómo se llegó al monto: base × porcentaje = comisión.
  base_amount: number | null
  commission_percentage: number | null
  commission_amount: number
  period_date: string | null
  created_at: string
  status: string
  // Comisión de servicios: generada por un pago de cliente. Sin payment_id es de citas.
  payment_id?: string | null
  client_name?: string | null
  invoice_number?: string | null
  payment_number?: string | null
  service_name?: string | null
  original_amount?: number
  currency_code?: string
  exchange_rate?: number | null
  missing_rate?: boolean
}

type CommissionKind = "appointments" | "services"
const isServiceCommission = (c: CommissionItem) => !!c.payment_id
const commissionKindLabels: Record<CommissionKind, string> = {
  appointments: "Comisiones citas",
  services: "Comisiones servicios",
}
const commissionsOfKind = (e: PayrollEntry, kind: CommissionKind) =>
  (e.commissionItems || []).filter((c) => (kind === "services") === isServiceCommission(c))
const commissionTotalOfKind = (e: PayrollEntry, kind: CommissionKind) => {
  const items = e.commissionItems || []
  // Nóminas antiguas guardadas sin desglose: todo el total cuenta como citas.
  if (items.length === 0) return kind === "appointments" ? Number(e.commissions || 0) : 0
  const servicesTotal = items.filter(isServiceCommission).reduce((s, c) => s + Number(c.commission_amount || 0), 0)
  // Ajustes manuales al total se atribuyen a citas para que ambas columnas sumen el total.
  return kind === "services" ? servicesTotal : Number(e.commissions || 0) - servicesTotal
}

// Préstamo que se entrega al colaborador a través de esta nómina (suma al neto, no al bruto).
interface LoanDisbursementItem {
  loan_id: string
  loan_number: string | null
  loan_type: string | null
  amount: number
  disburse_date: string | null
}

type ManualEdit = { who: string; detail: string }

const loanDisbursementsOf = (e: { loanDisbursements?: number | null }) => Number(e.loanDisbursements || 0)

interface LoanDeductionItem {
  loan_id: string
  loan_number: string | null
  loan_type: string | null
  // Monto a descontar en este periodo (normalmente la parcialidad del préstamo).
  amount: number
  // Número de la siguiente parcialidad a registrar.
  payment_number: number
  remaining_balance: number
  amount_paid: number
  number_of_payments: number
  payments_made: number
  start_date?: string | null
}

interface BonusItem {
  id: string
  amount: number
  status: string
  // Datos para el registro/exportación del bono.
  bonus_type: string | null
  description: string | null
  effective_date: string | null
  created_at: string | null
  // "incentive" cuando proviene de la tabla incentives (pestaña Bonos > Incentivos).
  source?: "bonus" | "incentive"
  has_receipt?: boolean
  incentive_number?: string | null
  // amount siempre está en MXN. Si el concepto se capturó en otra moneda se
  // guarda el monto original, su moneda y el tipo de cambio usado.
  original_amount?: number
  currency_code?: string
  exchange_rate?: number | null
  missing_rate?: boolean
}

interface PayrollEntry {
  staff_id: string
  staff: Staff
  base_salary: number
  bonuses: number
  bonusItems: BonusItem[]
  commissions: number
  commissionItems: CommissionItem[]
  finiquito: number
  // Descuento de préstamos (del apartado Préstamos) aplicable a este periodo.
  loanDeductions: number
  loanItems: LoanDeductionItem[]
  // Préstamos entregados en esta nómina: se suman al neto, no al bruto.
  loanDisbursements?: number
  loanDisbursementItems?: LoanDisbursementItem[]
  deductions: number
  taxes: number
  gross_pay: number
  net_pay: number
  // Moneda y monto que realmente salió del banco (capturado en la corrección
  // única de pagos en dólares). Si existe, tiene prioridad sobre la conversión.
  paid_currency_code?: string | null
  paid_amount?: number | null
  // Pago cancelado por colaborador (nómina pagada con conciliación por colaborador).
  payment_cancelled?: boolean
  }

const commissionTypeLabels: Record<string, string> = {
  appointment: "Por Cita",
  client: "Por Cliente",
  project: "Proyecto",
  sale: "Venta",
  retention: "Retención",
  referral: "Referido",
  other: "Otro",
}

const statusLabels: Record<string, string> = {
  draft: "Borrador",
  calculating: "Calculada",
  approved: "Aprobada",
  paid: "Pagada",
  cancelled: "Cancelada",
}

const statusColors: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  draft: "secondary",
  calculating: "outline",
  approved: "default",
  paid: "default",
  cancelled: "destructive",
}

export default function PayrollDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ download?: string; vista?: string }>
}) {
  const resolvedParams = use(params)
  const resolvedSearch = use(searchParams)
  const autoDownload = resolvedSearch.download === "xls"
  // ?vista=previa: recalcula en pantalla con el código actual, sin guardar, y
  // lo compara contra el cálculo guardado. Solo para nóminas no pagadas.
  const previewRequested = resolvedSearch.vista === "previa"
  const [savedSnapshot, setSavedSnapshot] = useState<PayrollEntry[] | null>(null)
  const router = useRouter()
  const supabase = createClient()
  // Solo super administrador y director general pueden aprobar nóminas.
  const { roleName } = usePermissions()
  const canApprovePayroll = roleName === "superadmin" || roleName === "direccion_general"
  const [period, setPeriod] = useState<PayrollPeriod | null>(null)
  const [entries, setEntries] = useState<PayrollEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [calculating, setCalculating] = useState(false)
  // Recálculo armado pero aún sin guardar: se revisa contra lo guardado y se confirma.
  const [recalcReview, setRecalcReview] = useState<{
    fresh: PayrollEntry[]
    saved: PayrollEntry[]
    manualEdits: ManualEdit[]
    rate: RateChange
  } | null>(null)
  // Paso previo a calcular/recalcular: confirmar el tipo de cambio del día.
  const [rateDialog, setRateDialog] = useState<{
    value: string
    reason: string
    previous: PreviousExchangeRate | null
  } | null>(null)
  const [acceptManualLoss, setAcceptManualLoss] = useState(false)
  // Una nómina "Calculada" queda bloqueada; solo se puede editar si el usuario
  // activa el modo de modificación con el botón "Modificar". Una vez aprobada,
  // no hay modo de modificación: solo visualización (más comprobantes de pago).
  const [modifyMode, setModifyMode] = useState(false)
  const [editingEntry, setEditingEntry] = useState<PayrollEntry | null>(null)
  const [showEditDialog, setShowEditDialog] = useState(false)
  const [commissionDetailEntry, setCommissionDetailEntry] = useState<PayrollEntry | null>(null)
  const [commissionDetailKind, setCommissionDetailKind] = useState<CommissionKind>("appointments")
  const [loanDetailEntry, setLoanDetailEntry] = useState<PayrollEntry | null>(null)
  const [includeGlobalStaff, setIncludeGlobalStaff] = useState(false)
  const [showConfigDialog, setShowConfigDialog] = useState(false)
  const [payrollConfig, setPayrollConfig] = useState({
    taxRate: 0, // Percentage
    imssRate: 0, // IMSS percentage
    isrRate: 0, // ISR percentage (calculated separately)
    otherDeductions: 0, // Fixed amount
  })
  const [configReason, setConfigReason] = useState("")
  const [savingConfig, setSavingConfig] = useState(false)
  // Comprobantes de pago por empleado (staff_id -> { file_path, file_name }).
  const [receipts, setReceipts] = useState<Record<string, { file_path: string; file_name: string | null }>>({})
  // staff_id que está subiendo actualmente su comprobante.
  const [uploadingStaffId, setUploadingStaffId] = useState<string | null>(null)
  const receiptInputRef = useRef<HTMLInputElement>(null)
  // staff_id objetivo del input de archivo (se establece antes de abrir el selector).
  const [receiptTargetStaffId, setReceiptTargetStaffId] = useState<string | null>(null)
  // Descarga de la tabla del periodo en Excel (comisiones, bonos y notas).
  const [downloadingXls, setDownloadingXls] = useState(false)
  // Catálogo de monedas (id -> código) para mostrar la moneda de pago.
  const [currencies, setCurrencies] = useState<{ id: string; code: string }[]>([])
  // Corrección única: salidas de nómina registradas en bancos que no son MXN.
  const [usdMovements, setUsdMovements] = useState<UsdPayrollMovement[]>([])
  const [usdCorrectionOpen, setUsdCorrectionOpen] = useState(false)
  const [usdCorrectionAmounts, setUsdCorrectionAmounts] = useState<Record<string, string>>({})
  const [savingUsdCorrection, setSavingUsdCorrection] = useState(false)
  // Evita el doble clic en "Marcar como Pagada" (el ref bloquea antes del re-render).
  const [markingPaid, setMarkingPaid] = useState(false)
  const markingPaidRef = useRef(false)
  const [editReason, setEditReason] = useState("")
  const [savingEntry, setSavingEntry] = useState(false)
  const [cancelStaffId, setCancelStaffId] = useState<string | null>(null)
  const [savingDateStaffId, setSavingDateStaffId] = useState<string | null>(null)
  const [staffStatusById, setStaffStatusById] = useState<Record<string, TerminationStaffLike>>({})
  const [periodDateOpen, setPeriodDateOpen] = useState(false)
  const recon = usePayrollReconciliation(
    resolvedParams.id,
    period?.status === "paid" || period?.status === "cancelled",
  )
  const paymentByStaff = new Map((recon.data?.payments || []).map((p) => [p.staff_id, p]))

  const refreshAfterReconChange = async () => {
    await recon.mutate()
    await fetchData()
  }

  // Tras subir o quitar un comprobante se crea o revierte el movimiento bancario.
  const syncReceiptMovement = async (staffId: string) => {
    if (period?.status !== "paid" || recon.data?.legacy) return
    try {
      const r = await postReconciliation(resolvedParams.id, { action: "sync", staffId })
      if (r.warning) toast.warning(r.warning)
      else if (r.status === "reconciled") toast.success("Pago conciliado con el banco")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo actualizar la conciliación")
    }
    await recon.mutate()
  }

  const handleRowDate = async (staffId: string, date: string) => {
    if (!date) return
    const current = paymentByStaff.get(staffId)?.actual_payment_date
    if (current === date) return
    if (current) {
      toast.info('Para cambiar una fecha ya capturada usa "Corregir pago" en Fechas de pago por colaborador.')
      return
    }
    setSavingDateStaffId(staffId)
    try {
      const { results } = await postReconciliation(resolvedParams.id, {
        action: "set_date",
        date,
        staffIds: [staffId],
      })
      const r = results?.[0]
      if (r?.error) throw new Error(r.error)
      if (r?.warning) toast.warning(r.warning)
      else
        toast.success(
          r?.status === "reconciled" ? "Pago conciliado con el banco" : "Fecha guardada. Falta el comprobante para conciliar.",
        )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar la fecha")
    } finally {
      setSavingDateStaffId(null)
      await recon.mutate()
    }
  }

  useEffect(() => {
    fetchData()
  }, [resolvedParams.id, includeGlobalStaff])

  // Carga los comprobantes de pago guardados para este periodo.
  const fetchReceipts = async () => {
    const { data, error } = await supabase
      .from("payroll_payment_receipts")
      .select("staff_id, file_path, file_name")
      .eq("period_id", resolvedParams.id)
    if (error) {
      console.error("Error fetching payroll receipts:", error)
      return
    }
    const map: Record<string, { file_path: string; file_name: string | null }> = {}
    ;(data || []).forEach((r) => {
      map[r.staff_id] = { file_path: r.file_path, file_name: r.file_name }
    })
    setReceipts(map)
  }

  useEffect(() => {
    fetchReceipts()
  }, [resolvedParams.id])

  // Catálogo de monedas para mostrar el código (MXN/USD) de la moneda de pago.
  useEffect(() => {
    supabase
      .from("currencies")
      .select("id, code")
      .then(({ data }) => {
        if (data) setCurrencies(data as { id: string; code: string }[])
      })
  }, [supabase])

  const staffNameById = (staffId: string) => {
    const staff = entries.find((e) => e.staff_id === staffId)?.staff
    return staff ? `${staff.first_name} ${staff.last_name}`.trim() : "colaborador"
  }

  const statusLabel = (status: string) => statusLabels[status] || status

  const money = (amount: number) =>
    new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" }).format(amount || 0)

  // Abre el selector de archivos para el empleado indicado.
  const openReceiptPicker = (staffId: string) => {
    setReceiptTargetStaffId(staffId)
    receiptInputRef.current?.click()
  }

  // Sube el comprobante a Blob (privado) y lo guarda por empleado/periodo.
  const handleReceiptSelected = async (file: File) => {
    const staffId = receiptTargetStaffId
    if (!staffId) return
    setUploadingStaffId(staffId)
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9.-]/g, "_")
      const blob = await upload(`payroll-receipts/${resolvedParams.id}/${staffId}-${Date.now()}-${safeName}`, file, {
        access: "private",
        handleUploadUrl: "/api/payroll/receipt/upload",
        contentType: file.type,
      })
      // Store privado: guardamos el pathname para servirlo vía /api/file.
      const pathname = blob.url.split(".vercel-storage.com/")[1] || blob.url
      // Upsert por (period_id, staff_id).
      const { error } = await supabase
        .from("payroll_payment_receipts")
        .upsert(
          { period_id: resolvedParams.id, staff_id: staffId, file_path: pathname, file_name: file.name },
          { onConflict: "period_id,staff_id" },
        )
      if (error) throw error
      setReceipts((prev) => ({ ...prev, [staffId]: { file_path: pathname, file_name: file.name } }))
      toast.success("Comprobante adjuntado")
      logPayrollHistory(
        supabase,
        resolvedParams.id,
        "receipt_attached",
        `Comprobante de pago adjuntado para ${staffNameById(staffId)} (${file.name})`,
      )
      await syncReceiptMovement(staffId)
    } catch (error) {
      console.error("Error uploading payroll receipt:", error)
      toast.error("Error al subir el comprobante. Verifica que sea PDF o imagen (máx 25MB).")
    } finally {
      setUploadingStaffId(null)
      setReceiptTargetStaffId(null)
      if (receiptInputRef.current) receiptInputRef.current.value = ""
    }
  }

  // Elimina el comprobante adjunto de un empleado.
  const handleRemoveReceipt = async (staffId: string) => {
    const removedFileName = receipts[staffId]?.file_name
    try {
      const { error } = await supabase
        .from("payroll_payment_receipts")
        .delete()
        .eq("period_id", resolvedParams.id)
        .eq("staff_id", staffId)
      if (error) throw error
      setReceipts((prev) => {
        const next = { ...prev }
        delete next[staffId]
        return next
      })
      toast.success("Comprobante eliminado")
      logPayrollHistory(
        supabase,
        resolvedParams.id,
        "receipt_removed",
        `Comprobante de pago eliminado para ${staffNameById(staffId)}${removedFileName ? ` (${removedFileName})` : ""}`,
      )
      await syncReceiptMovement(staffId)
    } catch (error) {
      console.error("Error removing payroll receipt:", error)
      toast.error("Error al eliminar el comprobante")
    }
  }

  const fetchData = async () => {
    try {
      // Fetch period
      const { data: periodData, error: periodError } = await supabase
        .from("payroll_periods")
        .select(`
          *,
          agency:agencies(id, name)
        `)
        .eq("id", resolvedParams.id)
        .single()

      if (periodError) throw periodError
      setPeriod(periodData)
      if (periodData.status === "paid" && !periodData.usd_correction_at) {
        void loadUsdPayrollMovements(periodData.id)
      } else {
        setUsdMovements([])
      }

      // Config de impuestos guardada para este periodo. Si existe, se usa tal cual
      // (para que quien apruebe vea lo previamente configurado); si no, se usan
      // los valores por defecto.
      const savedConfig = periodData.tax_config
      const config = {
        taxRate: savedConfig?.taxRate ?? 10,
        imssRate: savedConfig?.imssRate ?? 3,
        isrRate: savedConfig?.isrRate ?? 0,
        otherDeductions: savedConfig?.otherDeductions ?? 0,
      }
      setPayrollConfig(config)

      // Si la nómina ya fue calculada/aprobada y tiene un snapshot guardado,
      // se muestra EXACTAMENTE como estaba en ese momento (empleados, sueldos,
      // comisiones, bonos, etc.). No se reconstruye con datos actuales para que
      // el pasado no refleje altas de personal ni comisiones nuevas.
      const snapshot = periodData.entries_snapshot as PayrollEntry[] | null
      const livePreview =
        previewRequested && (periodData.status === "calculating" || periodData.status === "approved")
      setSavedSnapshot(livePreview && Array.isArray(snapshot) ? snapshot : null)
      if (!livePreview && periodData.status !== "draft" && Array.isArray(snapshot) && snapshot.length > 0) {
        // Los snapshots antiguos pueden no incluir payroll_bank_name (Banco
        // Origen). Es un dato informativo, así que lo completamos con el valor
        // actual del staff sin alterar los montos del snapshot.
        const snapshotStaffIds = Array.from(
          new Set(snapshot.map((e) => e.staff_id).filter(Boolean)),
        )
        if (snapshotStaffIds.length > 0) {
          const { data: staffRows } = await supabase
            .from("staff")
            .select(
              "id, payroll_bank_name, payroll_payment_currency_id, payroll_exchange_rate, currency_id, is_active, hire_date, status_change_date, employment_status",
            )
            .in("id", snapshotStaffIds)
          const staffById = new Map((staffRows || []).map((r: any) => [r.id, r]))
          setStaffStatusById(
            Object.fromEntries(
              (staffRows || []).map((r: any) => [
                r.id,
                {
                  is_active: r.is_active,
                  employment_status: r.employment_status,
                  status_change_date: r.status_change_date,
                },
              ]),
            ),
          )

          // Una nómina pagada queda congelada. Una por realizar (calculada o
          // aprobada) toma la moneda vigente de Sueldos y salarios y omite al
          // personal que no estuvo activo durante el periodo. El tipo de cambio
          // se conserva el del momento del cálculo (cambia en el tiempo); solo
          // se actualiza al recalcular el periodo.
          const isPendingPeriod = periodData.status !== "paid"
          const enriched = snapshot
            .map((e) => {
              const current = staffById.get(e.staff_id)
              if (isPendingPeriod && current) {
                return {
                  ...e,
                  staff: {
                    ...e.staff,
                    payroll_bank_name: current.payroll_bank_name ?? e.staff?.payroll_bank_name ?? null,
                    payroll_payment_currency_id: current.payroll_payment_currency_id,
                    payroll_exchange_rate: e.staff?.payroll_exchange_rate ?? current.payroll_exchange_rate,
                    currency_id: current.currency_id,
                    is_active: current.is_active,
                    hire_date: current.hire_date,
                    status_change_date: current.status_change_date,
                  },
                }
              }
              return {
                ...e,
                staff: {
                  ...e.staff,
                  payroll_bank_name: e.staff?.payroll_bank_name ?? current?.payroll_bank_name ?? null,
                },
              }
            })
            .filter(
              (e) =>
                !isPendingPeriod || isActiveDuringPeriod(e.staff, periodData.start_date, periodData.end_date),
            )
          setEntries(enriched)
        } else {
          setEntries(snapshot)
        }
        setPeriod(periodData)
        return
      }

      const payrollEntries = await computeLiveEntries(periodData, config)
      setEntries(payrollEntries)

      if (payrollEntries.length > 0) {
        const totalGross = payrollEntries.reduce((sum, e) => sum + e.gross_pay, 0)
        const totalDeductions = payrollEntries.reduce((sum, e) => sum + e.deductions + e.loanDeductions + e.taxes, 0)
        const totalNet = payrollEntries.reduce((sum, e) => sum + e.net_pay, 0)
        setPeriod({
          ...periodData,
          total_gross: totalGross,
          total_deductions: totalDeductions,
          total_net: totalNet,
        })
      }
    } catch (error) {
      console.error("Error fetching data:", error)
      toast.error("Error al cargar los datos")
    } finally {
      setLoading(false)
    }
  }

  // Arma los renglones con datos actuales. La usan el borrador, la vista previa y
  // Recalcular, para que lo guardado sea exactamente lo que muestra la vista previa.
  const computeLiveEntries = async (
    periodData: PayrollPeriod,
    config: typeof payrollConfig,
    rateOverride?: number,
  ): Promise<PayrollEntry[]> => {
      // Tipo de cambio de la nómina para todos los pagos en dólares. Sin él (aún no
      // capturado) se muestra con el de cada colaborador, pero no se deja calcular.
      const periodRate = rateOverride ?? (periodData.exchange_rate != null ? Number(periodData.exchange_rate) : null)
      // Un periodo GLOBAL no tiene agencia (agency_id null) => incluye a todo el personal
      const isGlobalPeriod = !periodData.agency_id

      // Fetch staff for this agency (and optionally global staff).
      // No filtramos por is_active en la consulta: incluimos también a las
      // bajas para poder liquidar su finiquito pendiente (se filtra en JS).
      let staffQuery = supabase
        .from("staff")
        .select("*")
        .order("first_name")

      if (isGlobalPeriod) {
        // Periodo global: todo el personal de todas las agencias (sin filtrar)
      } else if (includeGlobalStaff) {
        // Include agency staff AND global staff (agency_id is null)
        staffQuery = staffQuery.or(`agency_id.eq.${periodData.agency_id},agency_id.is.null`)
      } else {
        // Only agency staff
        staffQuery = staffQuery.eq("agency_id", periodData.agency_id)
      }

      const { data: staffRaw, error: staffError } = await staffQuery

      if (staffError) throw staffError

      // Solo personal activo durante el periodo: activos, o bajas ocurridas
      // dentro/después del periodo (se les paga lo proporcional). Las bajas
      // anteriores al periodo y los ingresos posteriores al cierre se omiten.
      const staffData = (staffRaw || [])
        .filter((s) => isActiveDuringPeriod(s, periodData.start_date, periodData.end_date))
        .map((s) => (periodRate != null ? { ...s, payroll_exchange_rate: periodRate } : s))

      // Obtener bonos y comisiones (del apartado Comercial) aplicables al periodo.
      // Se consideran solo los aprobados o pagados cuya fecha cae dentro del periodo.
      // Nota: usamos la fecha efectiva y, si es nula, la fecha de creación como
      // respaldo, y filtramos en JS para no excluir registros con fecha nula.
      const staffIds = (staffData || []).map((s) => s.id)
      const bonusesByStaff: Record<string, number> = {}
      const bonusItemsByStaff: Record<string, BonusItem[]> = {}
      const commissionsByStaff: Record<string, number> = {}
      const commissionItemsByStaff: Record<string, CommissionItem[]> = {}
      // Descuentos de préstamos activos (del apartado Préstamos) por colaborador.
      const loanDeductionsByStaff: Record<string, number> = {}
      const loanItemsByStaff: Record<string, LoanDeductionItem[]> = {}
      const loanDisbursementsByStaff: Record<string, number> = {}
      const loanDisbursementItemsByStaff: Record<string, LoanDisbursementItem[]> = {}

      const start = periodData.start_date // YYYY-MM-DD
      const end = periodData.end_date // YYYY-MM-DD
      const inPeriod = (dateStr: string | null | undefined, fallback: string | null | undefined) => {
        const raw = dateStr || fallback
        if (!raw) return false
        const d = String(raw).slice(0, 10) // normaliza date/timestamp a YYYY-MM-DD
        return d >= start && d <= end
      }

      // Periodicidad de las comisiones de citas para colaboradores MENSUALES:
      // no se muestran en cada quincena; se acumulan y se pagan una sola vez,
      // cuando le toca el pago mensual (misma regla que el sueldo base).
      const freqByStaff: Record<string, string> = {}
      for (const s of staffData || []) freqByStaff[s.id] = s.payment_frequency || "biweekly"

      // ¿Este periodo es el de pago de un colaborador mensual?
      //  - mensual: siempre.
      //  - quincenal: solo la segunda quincena (día de inicio > 15).
      //  - semanal u otro: se conserva el comportamiento por periodo.
      const monthlyPayingPeriod =
        periodData.period_type === "mensual" ||
        (periodData.period_type === "quincenal" ? Number(start.slice(8, 10)) > 15 : true)

      // Rango del MES del periodo, para acumular las comisiones de todo el mes
      // (primera y segunda quincena juntas) en el pago del colaborador mensual.
      const monthStartStr = `${start.slice(0, 7)}-01`
      const lastDayOfMonth = new Date(
        Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)), 0),
      ).getUTCDate()
      const monthEndStr = `${start.slice(0, 7)}-${String(lastDayOfMonth).padStart(2, "0")}`
      const inMonth = (dateStr: string | null | undefined, fallback: string | null | undefined) => {
        const raw = dateStr || fallback
        if (!raw) return false
        const d = String(raw).slice(0, 10)
        return d >= monthStartStr && d <= monthEndStr
      }
      // Bonos y comisiones se atribuyen al periodo en que se GENERARON (su fecha
      // efectiva/registro), por lo que cada uno cae en un único periodo.
      // Si la nómina ya está PAGADA (finalizada), solo se muestran los conceptos
      // que realmente se pagaron (status "paid"); los que siguen pendientes o
      // aprobados nunca formaron parte de ese pago y no deben aparecer.
      const isPaidPeriod = periodData.status === "paid"

      if (staffIds.length > 0) {
        const [bonusesRes, commissionsRes, loansRes, incentivesRes, currenciesRes] = await Promise.all([
          supabase
            .from("bonuses")
            .select("id, staff_id, amount, currency_id, bonus_type, description, benefit_type, status, effective_date, created_at, paid_at")
            .in("staff_id", staffIds)
            .in("status", ["approved", "paid"]),
          supabase
            .from("commissions")
            // "*" para tolerar columnas nuevas (payment_id, paid_outside_payroll) antes de aplicar su SQL.
            .select(
              "*, client:clients(company_name), payment:payments(payment_number, invoice:invoices(invoice_number)), account_service:account_services(custom_name, service:services(name))",
            )
            .in("staff_id", staffIds)
            .in("status", ["approved", "paid"]),
          // Préstamos vigentes (activos/aprobados): descuentos y entregas en nómina.
          supabase
            .from("loans")
            .select("*")
            .in("staff_id", staffIds)
            .in("status", ["active", "approved"]),
          supabase
            .from("incentives")
            .select("id, staff_id, incentive_number, incentive_type, amount, currency_id, description, status, pay_in_payroll_date, approved_at, receipt_pathname, payroll_period_id")
            .in("staff_id", staffIds)
            .in("status", ["approved", "paid"]),
          supabase.from("currencies").select("id, code"),
        ])

        const codeByCurrencyId = new Map(
          (currenciesRes.data || []).map((c: { id: string; code: string }) => [c.id, c.code]),
        )
        const staffById = new Map((staffData || []).map((s) => [s.id, s]))
        const toMxn = (staffId: string, amount: unknown, currencyId: string | null | undefined) => {
          const s = staffById.get(staffId)
          return convertItemToMxn(
            amount as number,
            currencyId ? codeByCurrencyId.get(currencyId) : "MXN",
            s?.payroll_payment_currency_id ? codeByCurrencyId.get(s.payroll_payment_currency_id) : "MXN",
            s?.payroll_exchange_rate,
          )
        }
        const conversionFields = (conv: ReturnType<typeof convertItemToMxn>) =>
          conv.code === "MXN"
            ? {}
            : {
                original_amount: conv.original,
                currency_code: conv.code,
                exchange_rate: conv.rate,
                missing_rate: conv.missingRate,
              }

        // Incentivos: cuentan en el periodo de "Pagar en la nómina de" en cuanto
        // se aprueban (aunque no tengan comprobante). Una vez pagados quedan
        // ligados a la nómina que los pagó y no vuelven a contarse en otra.
        for (const inc of incentivesRes.data || []) {
          const paidHere = inc.status === "paid" && inc.payroll_period_id === periodData.id
          const pendingHere =
            !isPaidPeriod && inc.status === "approved" && inPeriod(inc.pay_in_payroll_date, inc.approved_at)
          if (!paidHere && !pendingHere) continue
          const conv = toMxn(inc.staff_id, inc.amount, inc.currency_id)
          const amount = conv.mxn
          bonusesByStaff[inc.staff_id] = (bonusesByStaff[inc.staff_id] || 0) + amount
          if (!bonusItemsByStaff[inc.staff_id]) bonusItemsByStaff[inc.staff_id] = []
          bonusItemsByStaff[inc.staff_id].push({
            id: inc.id,
            amount,
            status: inc.status,
            bonus_type: "Incentivo",
            description: inc.description ?? null,
            effective_date: inc.pay_in_payroll_date ?? null,
            created_at: inc.approved_at ?? null,
            source: "incentive",
            has_receipt: !!inc.receipt_pathname,
            incentive_number: inc.incentive_number ?? null,
            ...conversionFields(conv),
          })
        }

        for (const b of bonusesRes.data || []) {
          // Los bonos de "días libres" no representan un monto en dinero
          if (b.benefit_type === "free_days") continue
          // Un bono pertenece al periodo en que se GENERÓ (effective_date, o en
          // su defecto la fecha de registro). En una nómina ya pagada solo se
          // incluye si el bono realmente se pagó; los pendientes/aprobados no
          // formaron parte de ese pago.
          if (isPaidPeriod && b.status !== "paid") continue
          const include = inPeriod(b.effective_date, b.created_at)
          if (!include) continue
          const conv = toMxn(b.staff_id, b.amount, b.currency_id)
          bonusesByStaff[b.staff_id] = (bonusesByStaff[b.staff_id] || 0) + conv.mxn
          if (!bonusItemsByStaff[b.staff_id]) bonusItemsByStaff[b.staff_id] = []
          bonusItemsByStaff[b.staff_id].push({
            id: b.id,
            amount: conv.mxn,
            status: b.status,
            bonus_type: b.bonus_type ?? null,
            description: b.description ?? null,
            effective_date: b.effective_date ?? null,
            created_at: b.created_at ?? null,
            ...conversionFields(conv),
          })
        }
        for (const c of commissionsRes.data || []) {
          // Una comisión (p. ej. de citas) pertenece al periodo en que se GENERÓ
          // —su period_date, o en su defecto la fecha de registro— SIN importar
          // si ya se pagó ni la fecha de pago (paid_at). Así:
          // - Cada comisión cae en un solo periodo: el de cuando se ganó.
          // - Las nóminas pasadas muestran exactamente lo que se ganó en ese
          //   periodo (aparecen como "Pagadas" si esa nómina ya se pagó).
          // - Un pago registrado en otra fecha no arrastra la comisión a un
          //   periodo ajeno (evita que comisiones de julio caigan en agosto).
          // En una nómina ya pagada solo se incluye si la comisión realmente se
          // pagó; las pendientes/aprobadas no formaron parte de ese pago.
          if (isPaidPeriod && c.status !== "paid") continue
          // Pagada fuera de la nómina (RH → Comisiones): ya no entra en ninguna nómina.
          if (c.paid_outside_payroll) continue
          // Colaborador mensual: la comisión de citas se acumula al pago mensual
          // (todo el mes) y no aparece en cada quincena. Los demás (quincenal/
          // semanal) mantienen la atribución por periodo.
          const isMonthly = (freqByStaff[c.staff_id] || "biweekly") === "monthly"
          const include = isMonthly
            ? monthlyPayingPeriod && inMonth(c.period_date, c.created_at)
            : inPeriod(c.period_date, c.created_at)
          if (!include) continue
          const commConv = toMxn(c.staff_id, c.commission_amount, c.currency_id)
          commissionsByStaff[c.staff_id] = (commissionsByStaff[c.staff_id] || 0) + commConv.mxn
          if (!commissionItemsByStaff[c.staff_id]) commissionItemsByStaff[c.staff_id] = []
          commissionItemsByStaff[c.staff_id].push({
            id: c.id,
            commission_type: c.commission_type,
            description: c.description,
            base_amount: c.base_amount != null ? Number(c.base_amount) : null,
            commission_percentage: c.commission_percentage != null ? Number(c.commission_percentage) : null,
            commission_amount: commConv.mxn,
            period_date: c.period_date,
            created_at: c.created_at,
            status: c.status,
            payment_id: c.payment_id ?? null,
            client_name: c.client?.company_name ?? null,
            invoice_number: c.payment?.invoice?.invoice_number ?? null,
            payment_number: c.payment?.payment_number ?? c.source_payment_number ?? null,
            service_name: c.account_service?.custom_name || c.account_service?.service?.name || null,
            ...conversionFields(commConv),
          })
        }

        for (const l of loansRes.data || []) {
          // Entrega: en la nómina cuyo periodo incluye "Entregar en la nómina de".
          // Una nómina pagada solo muestra la entrega que ella misma registró.
          const disbursedHere = !!l.disbursed_payroll_period_id && l.disbursed_payroll_period_id === periodData.id
          const pendingDisbursement =
            !isPaidPeriod && !l.disbursed_at && !!l.disburse_in_payroll_date && inPeriod(l.disburse_in_payroll_date, null)
          const disbursedAmount = Number(l.principal_amount || 0)
          if ((disbursedHere || pendingDisbursement) && disbursedAmount > 0) {
            loanDisbursementsByStaff[l.staff_id] = (loanDisbursementsByStaff[l.staff_id] || 0) + disbursedAmount
            if (!loanDisbursementItemsByStaff[l.staff_id]) loanDisbursementItemsByStaff[l.staff_id] = []
            loanDisbursementItemsByStaff[l.staff_id].push({
              loan_id: l.id,
              loan_number: l.loan_number,
              loan_type: l.loan_type,
              amount: disbursedAmount,
              disburse_date: l.disburse_in_payroll_date ?? null,
            })
          }

          if (!loanStartedByPeriodEnd(l.start_date, end)) continue
          if (!loanDueInPeriod(l.payment_frequency, periodData.period_type, start)) continue
          const remaining = Number(l.remaining_balance ?? 0)
          if (remaining <= 0) continue
          // La parcialidad a descontar; nunca más que el saldo restante.
          const amount = Math.min(Number(l.payment_amount || 0), remaining)
          if (amount <= 0) continue
          loanDeductionsByStaff[l.staff_id] = (loanDeductionsByStaff[l.staff_id] || 0) + amount
          if (!loanItemsByStaff[l.staff_id]) loanItemsByStaff[l.staff_id] = []
          loanItemsByStaff[l.staff_id].push({
            loan_id: l.id,
            loan_number: l.loan_number,
            loan_type: l.loan_type,
            amount,
            payment_number: Number(l.payments_made || 0) + 1,
            remaining_balance: remaining,
            amount_paid: Number(l.amount_paid || 0),
            number_of_payments: Number(l.number_of_payments || 0),
            payments_made: Number(l.payments_made || 0),
            start_date: l.start_date ?? null,
          })
        }
      }

      // Create entries from staff data
      const payrollEntries: PayrollEntry[] = (staffData || []).map(staff => {
        const baseSalary = calculateBaseSalary(staff, periodData.period_type, periodData.start_date, periodData.end_date)
        const bonuses = bonusesByStaff[staff.id] || 0
        const commissions = commissionsByStaff[staff.id] || 0
        // Finiquito pendiente de la baja (��ltimo pago). Se liquida una sola vez.
        const finiquito =
          staff.employment_status === "terminated" && !staff.finiquito_paid_at
            ? Number(staff.finiquito || 0)
            : 0
        // Deducciones fijas configuradas para el periodo (aplicadas a cada entrada).
        const deductions = config.otherDeductions
        const loanDeductions = loanDeductionsByStaff[staff.id] || 0
        const loanDisbursements = loanDisbursementsByStaff[staff.id] || 0
        const grossPay = baseSalary + bonuses + commissions + finiquito
        // Impuestos según la config guardada del periodo.
        const taxes = grossPay * ((config.taxRate + config.imssRate + config.isrRate) / 100)
        // La entrega de un préstamo no es ingreso: no va al bruto ni a impuestos, solo al neto.
        const netPay = grossPay - deductions - loanDeductions + loanDisbursements - taxes

        return {
          staff_id: staff.id,
          staff: staff,
          base_salary: baseSalary,
          bonuses: bonuses,
          bonusItems: bonusItemsByStaff[staff.id] || [],
          commissions: commissions,
          commissionItems: commissionItemsByStaff[staff.id] || [],
          finiquito: finiquito,
          loanDeductions: loanDeductions,
          loanItems: loanItemsByStaff[staff.id] || [],
          loanDisbursements,
          loanDisbursementItems: loanDisbursementItemsByStaff[staff.id] || [],
          deductions: deductions,
          taxes: taxes,
          gross_pay: grossPay,
          net_pay: netPay,
        }
      })

      return payrollEntries
  }

  const calculateBaseSalary = (
    staff: Staff,
    periodType: string,
    startDate?: string | null,
    endDate?: string | null,
  ): number => {
    const monthlySalary = staff.monthly_salary || 0
    // Frecuencia de pago del colaborador (por defecto quincenal).
    const frequency = staff.payment_frequency || "biweekly"
    // Tarifa diaria según la regla del negocio: sueldo mensual / 30.5.
    const dailyRate = monthlySalary / 30.5

    const parseDate = (s?: string | null) => (s ? new Date(s + "T00:00:00Z") : null)
    const daysInclusive = (a: Date, b: Date) =>
      Math.floor((b.getTime() - a.getTime()) / 86400000) + 1

    const periodStart = parseDate(startDate)
    const periodEnd = parseDate(endDate)
    const hire = parseDate(staff.hire_date)
    // Fecha de salida: solo si la persona ya no está activa y tiene fecha de cambio de estado.
    const exit = !staff.is_active && staff.status_change_date ? parseDate(staff.status_change_date) : null

    // Sueldo estándar de periodo completo (comportamiento original).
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

    // A los mensuales se les paga el mes completo en una sola exhibición (fin de mes).
    // Su prorrateo se calcula sobre los días trabajados en TODO el mes.
    if (frequency === "monthly") {
      if (periodType === "quincenal" && periodStart && periodStart.getUTCDate() <= 15) {
        // Primera quincena: el pago del mensual va en la segunda quincena.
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

    // Semanal / quincenal: se prorratea por los días trabajados DENTRO del periodo
    // cuando la persona entró o salió a mitad del periodo.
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

  // Guarda el ajuste de impuestos/deducciones en el periodo para que se conserve
  // (no se reinicia) y quien apruebe vea lo previamente configurado.
  const handleSaveConfig = async () => {
    if (!period) return
    const savedConfig = normalizeTaxConfig(period.tax_config)
    if (sameTaxConfig(savedConfig, payrollConfig)) {
      setShowConfigDialog(false)
      return
    }
    const reason = configReason.trim()
    if (savedConfig && reason.length < 5) {
      toast.error("Escribe el motivo del cambio de tasas (mínimo 5 caracteres)")
      return
    }
    setSavingConfig(true)
    try {
      const { audited } = await saveTaxConfig(supabase, {
        periodId: period.id,
        config: payrollConfig,
        kind: savedConfig ? "changed" : "inherited",
        reason: reason || undefined,
      })
      if (!audited) {
        toast.warning("Tasas guardadas, pero falta aplicar la migración de la bitácora detallada")
      }
      const previousConfig = (period.tax_config ?? {}) as Partial<typeof payrollConfig>
      const configLabels: Record<keyof typeof payrollConfig, string> = {
        taxRate: "Impuesto (%)",
        imssRate: "IMSS (%)",
        isrRate: "ISR (%)",
        otherDeductions: "Otras deducciones",
      }
      const configChanges = (Object.keys(configLabels) as (keyof typeof payrollConfig)[])
        .filter((k) => previousConfig[k] !== payrollConfig[k])
        .map((k) => ({
          field: configLabels[k],
          from: previousConfig[k] === undefined ? "" : String(previousConfig[k]),
          to: String(payrollConfig[k]),
        }))
      setPeriod({ ...period, tax_config: payrollConfig })
      setShowConfigDialog(false)
      setConfigReason("")
      toast.success("Configuración guardada. Recalcula la nómina para aplicar los cambios.")
      logPayrollHistory(
        supabase,
        period.id,
        "config_updated",
        `Tasas de impuestos actualizadas a ${totalTaxPercent(payrollConfig)}%${reason ? `: ${reason}` : ""}`,
        { changes: configChanges, reason: reason || null },
      )
    } catch (error) {
      console.error("Error saving payroll config:", error)
      toast.error(error instanceof Error ? error.message : "Error al guardar la configuración")
    } finally {
      setSavingConfig(false)
    }
  }

  const handleCalculatePayroll = async () => {
    if (!period) return
    if (!period.tax_config) {
      toast.error("Esta nómina no tiene tasas guardadas. Confírmalas antes de calcular.")
      setShowConfigDialog(true)
      return
    }
    let previous: PreviousExchangeRate | null = null
    try {
      previous = await fetchPreviousExchangeRate(supabase, { excludeId: period.id, beforeDate: period.end_date })
    } catch (error) {
      console.error("Error loading previous exchange rate:", error)
    }
    const proposed = period.exchange_rate ?? previous?.rate ?? null
    setRateDialog({ value: proposed != null ? String(Number(proposed)) : "", reason: "", previous })
  }

  const currentRate = period?.exchange_rate != null ? Number(period.exchange_rate) : null
  const dialogRate = rateDialog ? parseExchangeRate(rateDialog.value) : null
  const dialogRateChanged = currentRate != null && dialogRate != null && dialogRate !== currentRate

  const confirmRateAndCalculate = () => {
    if (!rateDialog) return
    if (dialogRate == null) {
      toast.error("Captura un tipo de cambio válido (MXN por USD)")
      return
    }
    const reason = rateDialog.reason.trim()
    if (dialogRateChanged && reason.length < 5) {
      toast.error("Escribe el motivo del cambio de tipo de cambio (mínimo 5 caracteres)")
      return
    }
    setRateDialog(null)
    runCalculation({ from: currentRate, to: dialogRate, reason })
  }

  // Guarda el tipo de cambio solo si cambió (la ruta lo registra en la bitácora).
  const persistRate = async (rate: RateChange) => {
    if (!period || rate.from === rate.to) return
    await saveExchangeRate(period.id, rate.to, rate.reason)
  }

  const runCalculation = async (rate: RateChange) => {
    if (!period) return
    setCalculating(true)
    try {
      // Se rearman los renglones desde cero (misma lógica que la vista previa):
      // bonos, incentivos, comisiones, préstamos y bajas vigentes. Las comisiones
      // pagadas fuera de nómina y los préstamos entregados en otra nómina quedan
      // fuera por las mismas reglas de computeLiveEntries.
      const fresh = await computeLiveEntries(period, payrollConfig, rate.to)
      const saved = Array.isArray(period.entries_snapshot) ? period.entries_snapshot : []
      if (period.status === "draft" || saved.length === 0) {
        await persistRate(rate)
        await saveCalculatedEntries(fresh, saved, [])
        setPeriod((p) => (p ? { ...p, exchange_rate: rate.to } : p))
        return
      }
      const manualEdits = await findManualEdits(period.id, saved)
      setAcceptManualLoss(false)
      setRecalcReview({ fresh, saved, manualEdits, rate })
    } catch (error) {
      console.error("Error calculating payroll:", error)
      toast.error(error instanceof Error ? error.message : "Error al calcular la nómina")
    } finally {
      setCalculating(false)
    }
  }

  // Ediciones manuales que el recálculo reemplazaría: totales que no cuadran con
  // su propio detalle (p. ej. comisiones editadas a mano) y renglones editados
  // registrados en el histórico.
  const findManualEdits = async (periodId: string, saved: PayrollEntry[]): Promise<ManualEdit[]> => {
    const edits: ManualEdit[] = []
    const sumOf = <T,>(items: T[] | undefined, pick: (i: T) => unknown) =>
      (items || []).reduce((t, i) => t + Number(pick(i) || 0), 0)
    for (const e of saved) {
      const who = `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim() || e.staff_id
      const checks: [string, number, unknown[] | undefined, number][] = [
        ["Bonos", Number(e.bonuses || 0), e.bonusItems, sumOf(e.bonusItems, (i) => i.amount)],
        ["Comisiones", Number(e.commissions || 0), e.commissionItems, sumOf(e.commissionItems, (i) => i.commission_amount)],
        ["Préstamos", Number(e.loanDeductions || 0), e.loanItems, sumOf(e.loanItems, (i) => i.amount)],
      ]
      for (const [label, total, items, detail] of checks) {
        if (!Array.isArray(items) || Math.abs(total - detail) < 0.01) continue
        edits.push({ who, detail: `${label}: ${money(total)} guardado, ${money(detail)} según su detalle` })
      }
    }
    const { data: history } = await supabase
      .from("payroll_history")
      .select("description, details, created_at")
      .eq("payroll_period_id", periodId)
      .eq("action", "entry_edited")
      .order("created_at")
    for (const h of history || []) {
      const changes = ((h.details?.changes as { field: string; from: string; to: string }[]) || [])
        .map((c) => `${c.field}: ${c.from} → ${c.to}`)
        .join(" · ")
      edits.push({
        who: String(h.description || "").replace(/^Renglón modificado:\s*/, ""),
        detail: `Editado el ${formatDate(h.created_at)}${changes ? ` · ${changes}` : ""}`,
      })
    }
    return edits
  }

  const confirmRecalculation = async () => {
    if (!recalcReview) return
    setCalculating(true)
    try {
      await persistRate(recalcReview.rate)
      await saveCalculatedEntries(
        recalcReview.fresh,
        recalcReview.saved,
        recalcReview.manualEdits.map((m) => `${m.who}: ${m.detail}`),
      )
      const savedRate = recalcReview.rate.to
      setPeriod((p) => (p ? { ...p, exchange_rate: savedRate } : p))
      setRecalcReview(null)
    } catch (error) {
      console.error("Error saving recalculation:", error)
      toast.error(error instanceof Error ? error.message : "Error al guardar el recálculo")
    } finally {
      setCalculating(false)
    }
  }

  const saveCalculatedEntries = async (
    updatedEntries: PayrollEntry[],
    saved: PayrollEntry[],
    manualEditsReplaced: string[],
  ) => {
    if (!period) return
    const freshIds = new Set(updatedEntries.map((e) => e.staff_id))
    const excluded = saved
      .filter((e) => !freshIds.has(e.staff_id))
      .map((e) => `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim())
    // Bajas dentro del periodo: se incluyen con prorrateo y se avisan para revisar el monto.
    const withinPeriod = updatedEntries
      .filter((e) => terminationTiming(e.staff, period.start_date, period.end_date) === "within")
      .map((e) => `${e.staff.first_name} ${e.staff.last_name} (baja ${formatDay(e.staff.status_change_date)})`)

    setStaffStatusById((prev) => ({
      ...prev,
      ...Object.fromEntries(
        updatedEntries.map((e) => [
          e.staff_id,
          {
            is_active: e.staff.is_active,
            employment_status: e.staff.employment_status,
            status_change_date: e.staff.status_change_date,
          },
        ]),
      ),
    }))

    setEntries(updatedEntries)

      // Calculate totals
      const totalGross = updatedEntries.reduce((sum, e) => sum + e.gross_pay, 0)
      const totalDeductions = updatedEntries.reduce((sum, e) => sum + e.deductions + e.loanDeductions + e.taxes, 0)
      const totalNet = updatedEntries.reduce((sum, e) => sum + e.net_pay, 0)

      // Fecha de cálculo: se registra la primera vez que se calcula y se
      // conserva en recálculos posteriores (es un dato de auditoría).
      const calculatedAt = period.calculated_at ?? new Date().toISOString()

      // Al recalcular una nómina ya aprobada se conserva su estado "approved"
      // (no se degrada a "calculating"); solo un borrador pasa a "calculating".
      const nextStatus = period.status === "approved" ? "approved" : "calculating"

      // Update period totals + snapshot inmutable de los renglones calculados.
      const { error } = await supabase
        .from("payroll_periods")
        .update({
          total_gross: totalGross,
          total_deductions: totalDeductions,
          total_net: totalNet,
          status: nextStatus,
          calculated_at: calculatedAt,
          // Congelar los renglones tal como quedaron en este cálculo.
          entries_snapshot: updatedEntries,
          // Conservar el ajuste usado para este cálculo.
          tax_config: payrollConfig,
        })
        .eq("id", period.id)

      if (error) throw error

      // Si el periodo estaba "pagado" y al recalcular se degrada, se revierten
      // los movimientos bancarios generados para devolver el dinero a los bancos.
      if (period.status === "paid") {
        await revertPayrollBankMovements(period.id)
      }

      setPeriod({
        ...period,
        total_gross: totalGross,
        total_deductions: totalDeductions,
        total_net: totalNet,
        status: nextStatus,
        calculated_at: calculatedAt,
        entries_snapshot: updatedEntries,
        tax_config: payrollConfig,
      })

      // Al terminar de (re)calcular, la nómina vuelve a quedar bloqueada.
      setModifyMode(false)

      toast.success("Nómina calculada exitosamente")
      if (excluded.length > 0) {
        toast.warning(`Ya no entran en la nómina: ${excluded.join(", ")}`, { duration: 10000 })
      }
      if (withinPeriod.length > 0) {
        toast.warning(`Baja dentro del periodo, revisa el monto: ${withinPeriod.join(", ")}`, { duration: 10000 })
      }
      logPayrollHistory(
        supabase,
        period.id,
        "calculated",
        `${period.calculated_at ? "Nómina recalculada" : "Nómina calculada"} · ${updatedEntries.length} colaborador(es) · Neto ${money(totalNet)}`,
        {
          changes: [
            { field: "Total bruto", from: money(period.total_gross), to: money(totalGross) },
            { field: "Total deducciones", from: money(period.total_deductions), to: money(totalDeductions) },
            { field: "Total neto", from: money(period.total_net), to: money(totalNet) },
            ...(period.status !== nextStatus
              ? [{ field: "Estado", from: statusLabel(period.status), to: statusLabel(nextStatus) }]
              : []),
            ...(excluded.length > 0
              ? [{ field: "Ya no entran en la nómina", from: "", to: excluded.join(", ") }]
              : []),
            ...(withinPeriod.length > 0
              ? [{ field: "Bajas dentro del periodo (revisar monto)", from: "", to: withinPeriod.join(", ") }]
              : []),
            ...(manualEditsReplaced.length > 0
              ? [{ field: "Ediciones manuales reemplazadas", from: manualEditsReplaced.join(" | "), to: "Cálculo actual" }]
              : []),
          ],
        },
      )
  }

  const handleApprovePayroll = async () => {
    if (!period) return

    // Solo super administrador o director general pueden aprobar.
    if (!canApprovePayroll) {
      toast.error("No tienes permiso para aprobar nóminas")
      return
    }

    try {
      // Registrar quién autoriza junto con la aprobación.
      const {
        data: { user },
      } = await supabase.auth.getUser()

      const approvedAt = new Date().toISOString()

      const { error } = await supabase
        .from("payroll_periods")
        .update({
          status: "approved",
          approved_by: user?.id ?? null,
          approved_at: approvedAt,
        })
        .eq("id", period.id)

      if (error) throw error

      // Una vez aprobada no se puede modificar: se cierra el modo modificación.
      setModifyMode(false)
      setPeriod({ ...period, status: "approved", approved_at: approvedAt })
      toast.success("Nómina aprobada")
      logPayrollHistory(supabase, period.id, "approved", `Nómina aprobada · Neto ${money(period.total_net)}`, {
        changes: [{ field: "Estado", from: statusLabel(period.status), to: statusLabel("approved") }],
      })
    } catch (error) {
      console.error("Error approving payroll:", error)
      toast.error("Error al aprobar la nómina")
    }
  }

  // Registra la salida de dinero de cada banco de origen al pagar la nómina.
  // Agrupa el neto por nombre de banco del empleado (payroll_bank_name) y lo
  // descuenta de la cuenta primaria/activa de ese banco. Es idempotente:
  // elimina los movimientos previos de este periodo antes de insertar.
  const registerPayrollBankMovements = async (periodId: string) => {
    const entriesByBankName = new Map<string, PayrollEntry[]>()
    for (const e of entries) {
      const bankName = (e.staff.payroll_bank_name || "").trim()
      if (!bankName || (Number(e.net_pay) || 0) <= 0) continue
      entriesByBankName.set(bankName, [...(entriesByBankName.get(bankName) || []), e])
    }

    // Limpiar movimientos previos de nómina de este periodo (idempotencia).
    await supabase
      .from("bank_movements")
      .delete()
      .eq("source_type", "payroll_period")
      .eq("source_id", periodId)

    if (entriesByBankName.size === 0) return { registered: 0, unmatched: [] as string[] }

    const { data: accounts } = await supabase
      .from("bank_accounts")
      .select("id, bank_name, agency_id, is_primary, is_active, currency_id")
      .eq("is_active", true)

    // Elige la cuenta de un banco por nombre: prioriza la primaria, si no la
    // primera cuenta activa con ese nombre.
    const pickAccount = (bankName: string) => {
      const matches = (accounts || []).filter(
        (a: Record<string, unknown>) =>
          String(a.bank_name || "").trim().toLowerCase() === bankName.toLowerCase(),
      )
      if (matches.length === 0) return null
      return matches.find((a: Record<string, unknown>) => a.is_primary) || matches[0]
    }

    const {
      data: { user },
    } = await supabase.auth.getUser()

    const rows: Record<string, unknown>[] = []
    const unmatched: string[] = []
    for (const [bankName, bankEntries] of entriesByBankName.entries()) {
      const acct = pickAccount(bankName) as Record<string, unknown> | null
      if (!acct) {
        unmatched.push(bankName)
        continue
      }
      const bankCode = currencyCodeById(acct.currency_id as string | null)
      const items = buildPayrollBreakdownItems(bankEntries, bankCode, currencyCodeById)
      const amount = sumBreakdown(items)
      if (amount <= 0) continue
      rows.push({
        bank_account_id: acct.id,
        agency_id: acct.agency_id ?? null,
        movement_type: "salida",
        category: "nomina",
        amount,
        description: `Pago de nómina ${period?.period_name ?? ""} · ${bankName}`.trim(),
        reference: period?.period_name ?? null,
        movement_date: new Date().toISOString().split("T")[0],
        source_type: "payroll_period",
        source_id: periodId,
        created_by: user?.id ?? null,
        breakdown: { source: "registro", bank_code: bankCode, items },
      })
    }

    if (rows.length > 0) {
      const { error } = await supabase.from("bank_movements").insert(rows)
      if (error) {
        console.error("Error registrando movimientos de nómina:", error)
        throw error
      }
    }
    return { registered: rows.length, unmatched }
  }

  // Salidas de nómina de este periodo registradas en bancos que no son MXN
  // (candidatas a la corrección única de pagos en dólares).
  const loadUsdPayrollMovements = async (periodId: string) => {
    const { data, error } = await supabase
      .from("bank_movements")
      .select("id, amount, movement_date, bank_account:bank_accounts(bank_name, account_name, currency:currencies(code))")
      .eq("source_type", "payroll_period")
      .eq("source_id", periodId)
    if (error) {
      console.error("Error cargando movimientos de nómina:", error)
      setUsdMovements([])
      return
    }
    const rows: UsdPayrollMovement[] = (data || [])
      .map((m: any) => {
        const acct = Array.isArray(m.bank_account) ? m.bank_account[0] : m.bank_account
        const cur = Array.isArray(acct?.currency) ? acct.currency[0] : acct?.currency
        return {
          id: m.id,
          amount: Number(m.amount) || 0,
          movement_date: m.movement_date,
          bank_name: String(acct?.bank_name || "").trim(),
          account_name: acct?.account_name ?? "",
          currency_code: cur?.code || "MXN",
        }
      })
      .filter((r) => r.currency_code !== "MXN")
    setUsdMovements(rows)
  }

  const entriesForBank = (bankName: string) =>
    entries.filter(
      (e) =>
        (e.staff.payroll_bank_name || "").trim().toLowerCase() === bankName.toLowerCase() &&
        e.net_pay > 0,
    )

  const openUsdCorrection = () => {
    const initial: Record<string, string> = {}
    for (const m of usdMovements) {
      for (const e of entriesForBank(m.bank_name)) {
        initial[e.staff_id] = e.paid_amount != null ? String(e.paid_amount) : ""
      }
    }
    setUsdCorrectionAmounts(initial)
    setUsdCorrectionOpen(true)
  }

  const usdCorrectionTotal = (m: UsdPayrollMovement) =>
    entriesForBank(m.bank_name).reduce(
      (sum, e) => sum + (Number(usdCorrectionAmounts[e.staff_id]) || 0),
      0,
    )

  // Corrección única: ajusta cada salida en dólares al monto real (la suma de lo
  // pagado a cada colaborador en la moneda del banco). Al actualizar el
  // movimiento existente se regresa el monto en pesos y se descuenta el real,
  // conservando la fecha original. Los bancos en MXN no se tocan.
  const handleSaveUsdCorrection = async () => {
    if (!period) return

    const corrections = new Map<string, { code: string; amount: number }>()
    for (const m of usdMovements) {
      const staffEntries = entriesForBank(m.bank_name)
      if (staffEntries.length === 0) {
        toast.error(`No hay colaboradores asociados a ${m.bank_name} en este periodo`)
        return
      }
      for (const e of staffEntries) {
        const amount = Number(usdCorrectionAmounts[e.staff_id])
        if (!Number.isFinite(amount) || amount <= 0) {
          toast.error(`Captura el monto real pagado a ${e.staff.first_name} ${e.staff.last_name}`)
          return
        }
        corrections.set(e.staff_id, { code: m.currency_code, amount: Math.round(amount * 100) / 100 })
      }
    }

    setSavingUsdCorrection(true)
    try {
      for (const m of usdMovements) {
        const correctedEntries = entriesForBank(m.bank_name).map((e) => {
          const c = corrections.get(e.staff_id)
          return c ? { ...e, paid_currency_code: c.code, paid_amount: c.amount } : e
        })
        const items = buildPayrollBreakdownItems(correctedEntries, m.currency_code, currencyCodeById)
        const total = sumBreakdown(items)
        const { error } = await supabase
          .from("bank_movements")
          .update({
            amount: total,
            breakdown: { source: "registro", bank_code: m.currency_code, items },
            description: `Pago de nómina ${period.period_name} · ${m.bank_name} (corregido a ${m.currency_code})`,
          })
          .eq("id", m.id)
        if (error) throw error
      }

      const updatedEntries = entries.map((e) => {
        const c = corrections.get(e.staff_id)
        return c ? { ...e, paid_currency_code: c.code, paid_amount: c.amount } : e
      })
      const {
        data: { user },
      } = await supabase.auth.getUser()
      const correctedAt = new Date().toISOString()
      const { error: periodError } = await supabase
        .from("payroll_periods")
        .update({
          entries_snapshot: updatedEntries,
          usd_correction_at: correctedAt,
          usd_correction_by: user?.id ?? null,
        })
        .eq("id", period.id)
        .is("usd_correction_at", null)
      if (periodError) throw periodError

      setEntries(updatedEntries)
      setPeriod({ ...period, usd_correction_at: correctedAt })
      setUsdMovements([])
      setUsdCorrectionOpen(false)
      toast.success("Pagos en dólares corregidos. Los bancos reflejan el monto real.")
      logPayrollHistory(
        supabase,
        period.id,
        "usd_corrected",
        `Pagos en moneda extranjera corregidos para ${corrections.size} colaborador(es)`,
        {
          changes: Array.from(corrections.entries()).map(([staffId, c]) => ({
            field: staffNameById(staffId),
            from: "",
            to: `${c.amount.toFixed(2)} ${c.code}`,
          })),
        },
      )
    } catch (error) {
      console.error("Error corrigiendo pagos en dólares:", error)
      toast.error("No se pudo completar la corrección. Puedes intentarlo de nuevo.")
    } finally {
      setSavingUsdCorrection(false)
    }
  }

  // Revierte (elimina) los movimientos bancarios generados por el pago de un
  // periodo, devolviendo el dinero al saldo de cada banco.
  const revertPayrollBankMovements = async (periodId: string) => {
    await supabase
      .from("bank_movements")
      .delete()
      .eq("source_type", "payroll_period")
      .eq("source_id", periodId)
  }

  const handleMarkAsPaid = async () => {
    if (!period || markingPaidRef.current) return
    markingPaidRef.current = true
    setMarkingPaid(true)

    try {
      // Solo cambia si sigue "approved": un segundo clic o pestaña no hace nada.
      const { data: updated, error } = await supabase
        .from("payroll_periods")
        .update({ status: "paid" })
        .eq("id", period.id)
        .eq("status", "approved")
        .select("id")

      if (error) throw error
      if (!updated || updated.length === 0) {
        toast.info("La nómina ya estaba marcada como pagada")
        await fetchData()
        return
      }

      // Marcar como pagadas las comisiones incluidas en este periodo que
      // aún no lo estén, registrando su fecha de pago. Así no se vuelven a
      // incluir (como "aprobadas") en la siguiente nómina.
      const commissionIdsToPay = entries
        .flatMap((e) => e.commissionItems)
        .filter((c) => c.status !== "paid")
        .map((c) => c.id)

      let paidCommissionsCount = 0
      if (commissionIdsToPay.length > 0) {
        const { error: commError } = await supabase
          .from("commissions")
          .update({ status: "paid", paid_at: new Date().toISOString() })
          .in("id", commissionIdsToPay)

        if (commError) {
          console.error("Error updating commissions:", commError)
          toast.error("La nómina se marcó como pagada, pero no se pudieron actualizar las comisiones")
        } else {
          paidCommissionsCount = commissionIdsToPay.length
        }
      }

      // Marcar como pagados los bonos incluidos en este periodo que aún no lo
      // estén, registrando su fecha de pago. El bono pasa a "pagado" solo aquí,
      // cuando la nómina que lo incluye se marca como pagada.
      const bonusIdsToPay = entries
        .flatMap((e) => e.bonusItems)
        .filter((b) => b.status !== "paid" && b.source !== "incentive")
        .map((b) => b.id)

      const incentiveIdsToPay = entries
        .flatMap((e) => e.bonusItems)
        .filter((b) => b.status !== "paid" && b.source === "incentive")
        .map((b) => b.id)
      let paidIncentiveIds: string[] = []
      if (incentiveIdsToPay.length > 0) {
        try {
          const res = await fetch("/api/incentives/mark-paid", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ periodId: period.id, incentiveIds: incentiveIdsToPay }),
          })
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Error")
          paidIncentiveIds = incentiveIdsToPay
        } catch (incentiveError) {
          console.error("Error updating incentives:", incentiveError)
          toast.error("La nómina se marcó como pagada, pero no se pudieron actualizar los incentivos")
        }
      }

      let paidBonusesCount = 0
      if (bonusIdsToPay.length > 0) {
        const { error: bonusError } = await supabase
          .from("bonuses")
          .update({ status: "paid", paid_at: new Date().toISOString(), workflow_stage: "paid" })
          .in("id", bonusIdsToPay)

        if (bonusError) {
          console.error("Error updating bonuses:", bonusError)
          toast.error("La nómina se marcó como pagada, pero no se pudieron actualizar los bonos")
        } else {
          paidBonusesCount = bonusIdsToPay.length
        }
      }

      // Marcar como liquidados los finiquitos incluidos en este periodo, para
      // que no se vuelvan a considerar en nóminas futuras.
      const finiquitoStaffIds = entries
        .filter((e) => e.finiquito > 0 && !e.staff.finiquito_paid_at)
        .map((e) => e.staff_id)

      let paidFiniquitosCount = 0
      if (finiquitoStaffIds.length > 0) {
        const { error: finError } = await supabase
          .from("staff")
          .update({ finiquito_paid_at: new Date().toISOString() })
          .in("id", finiquitoStaffIds)

        if (finError) {
          console.error("Error updating finiquitos:", finError)
          toast.error("La nómina se marcó como pagada, pero no se pudieron actualizar los finiquitos")
        } else {
          paidFiniquitosCount = finiquitoStaffIds.length
        }
      }

      // Registrar en "Préstamos" los pagos descontados en esta nómina: se crea
      // un registro en loan_payments por cada parcialidad y se actualiza el
      // saldo del préstamo (parcialidades hechas, monto pagado y saldo restante).
      const loanItemsToPay = entries.flatMap((e) => e.loanItems).filter((l) => l.amount > 0)
      let paidLoansCount = 0
      if (loanItemsToPay.length > 0) {
        const payrollPayday = snapToPayday(period.end_date)
        for (const l of loanItemsToPay) {
          // El snapshot de la nómina puede tener saldos desactualizados: se usa
          // siempre el estado actual del préstamo para no perder parcialidades.
          const { data: current } = await supabase
            .from("loans")
            .select("payments_made, amount_paid, remaining_balance, number_of_payments, total_amount")
            .eq("id", l.loan_id)
            .maybeSingle()
          if (!current) continue

          const { data: existing } = await supabase
            .from("loan_payments")
            .select("id")
            .eq("loan_id", l.loan_id)
            .eq("payroll_period_id", period.id)
            .maybeSingle()
          if (existing) continue

          const paymentsMade = Number(current.payments_made || 0)
          const amountPaid = Number(current.amount_paid || 0)
          const newPaymentsMade = paymentsMade + 1
          const newAmountPaid = amountPaid + l.amount
          const newRemaining = Math.max(0, Number(current.total_amount || 0) - newAmountPaid)
          const isSettled = newRemaining <= 0 || newPaymentsMade >= Number(current.number_of_payments || 0)

          const { error: payError } = await supabase.from("loan_payments").insert({
            loan_id: l.loan_id,
            payroll_period_id: period.id,
            payment_number: newPaymentsMade,
            payment_date: payrollPayday,
            scheduled_date: payrollPayday,
            amount: l.amount,
            principal_amount: l.amount,
            status: "paid",
            notes: `Descontado en nómina ${period.period_name}`,
          })
          if (payError) {
            // 23505 = ya registrado para esta nómina (doble clic / reintento).
            if (payError.code !== "23505") console.error("Error inserting loan_payment:", payError)
            continue
          }

          const { error: loanError } = await supabase
            .from("loans")
            .update({
              payments_made: newPaymentsMade,
              amount_paid: newAmountPaid,
              remaining_balance: newRemaining,
              status: isSettled ? "paid" : "active",
              updated_at: new Date().toISOString(),
            })
            .eq("id", l.loan_id)
          if (loanError) {
            console.error("Error updating loan:", loanError)
            continue
          }
          paidLoansCount++
        }
      }

      // Préstamos entregados en esta nómina: quedan registrados como entregados
      // con la fecha de pago de la nómina. Cancelar la nómina o el pago del
      // colaborador lo revierte (_payroll_release_staff_items).
      const disbursementsToRecord = entries.flatMap((e) => e.loanDisbursementItems || []).filter((d) => d.amount > 0)
      if (disbursementsToRecord.length > 0) {
        const disbursedOn = snapToPayday(period.end_date)
        for (const d of disbursementsToRecord) {
          const { error: disbError } = await supabase
            .from("loans")
            .update({
              disbursed_at: disbursedOn,
              disbursed_payroll_period_id: period.id,
              updated_at: new Date().toISOString(),
            })
            .eq("id", d.loan_id)
            .is("disbursed_at", null)
          if (disbError) console.error("Error registering loan disbursement:", disbError)
        }
      }

      // Los movimientos bancarios ya no se crean aquí: se crean por colaborador
      // cuando tiene comprobante y fecha real de pago (conciliación).
      setPeriod({ ...period, status: "paid" })
      // Reflejar el nuevo estado de las comisiones y finiquitos en la vista.
      const paidAt = new Date().toISOString()
      setEntries((prev) =>
        prev.map((e) => ({
          ...e,
          commissionItems: e.commissionItems.map((c) =>
            commissionIdsToPay.includes(c.id) ? { ...c, status: "paid" } : c,
          ),
          bonusItems: e.bonusItems.map((b) =>
            bonusIdsToPay.includes(b.id) || paidIncentiveIds.includes(b.id) ? { ...b, status: "paid" } : b,
          ),
          staff: finiquitoStaffIds.includes(e.staff_id)
            ? { ...e.staff, finiquito_paid_at: paidAt }
            : e.staff,
        })),
      )

      const extras = [
        paidCommissionsCount > 0 ? `${paidCommissionsCount} comisión(es)` : null,
        paidBonusesCount > 0 ? `${paidBonusesCount} bono(s)` : null,
        paidFiniquitosCount > 0 ? `${paidFiniquitosCount} finiquito(s)` : null,
        paidLoansCount > 0 ? `${paidLoansCount} pago(s) de préstamo` : null,
      ].filter(Boolean)
      toast.success(
        extras.length > 0
          ? `Nómina marcada como pagada · ${extras.join(" y ")} registrada(s)`
          : "Nómina marcada como pagada",
      )
      logPayrollHistory(
        supabase,
        period.id,
        "paid",
        extras.length > 0
          ? `Nómina marcada como pagada · ${extras.join(", ")}`
          : "Nómina marcada como pagada",
        {
          changes: [
            { field: "Estado", from: statusLabel(period.status), to: statusLabel("paid") },
            { field: "Total neto pagado", from: "", to: money(period.total_net) },
          ],
        },
      )
      toast.info("Captura la fecha real de pago y el comprobante de cada colaborador para conciliar con el banco.")
    } catch (error) {
      console.error("Error marking as paid:", error)
      toast.error("Error al marcar como pagada")
    } finally {
      markingPaidRef.current = false
      setMarkingPaid(false)
    }
  }

  const handleEditEntry = (entry: PayrollEntry) => {
    setEditingEntry({ ...entry })
    setEditReason("")
    setShowEditDialog(true)
  }

  const handleSaveEntry = async () => {
    if (!editingEntry || !period) return

    // Nómina pagada: se edita en el servidor (permiso, motivo y bitácora) y se
    // recalcula el movimiento bancario del colaborador.
    if (period.status === "paid") {
      if (editReason.trim().length < 5) {
        toast.error("Escribe el motivo (mínimo 5 caracteres)")
        return
      }
      setSavingEntry(true)
      try {
        const { entry } = await postReconciliation(period.id, {
          action: "edit_entry",
          staffId: editingEntry.staff_id,
          reason: editReason.trim(),
          values: {
            base_salary: editingEntry.base_salary,
            bonuses: editingEntry.bonuses,
            commissions: editingEntry.commissions,
            deductions: editingEntry.deductions,
          },
        })
        setEntries((prev) => prev.map((e) => (e.staff_id === entry.staff_id ? { ...e, ...entry, staff: e.staff } : e)))
        setShowEditDialog(false)
        setEditingEntry(null)
        toast.success("Pago actualizado y registrado en la bitácora")
        await refreshAfterReconChange()
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "No se pudo guardar")
      } finally {
        setSavingEntry(false)
      }
      return
    }

    // Salvaguarda: una nómina "Pagada" nunca se modifica. Una "Calculada" o
    // "Aprobada" solo si el modo de modificación está activo.
    const editable =
      period.status === "draft" ||
      ((period.status === "calculating" || period.status === "approved") && modifyMode)
    if (!editable) {
      toast.error("La nómina está bloqueada. Activa 'Modificar' para editar.")
      setShowEditDialog(false)
      return
    }

    // Recalculate entry totals with configured tax rates
    const totalTaxRate = (payrollConfig.taxRate + payrollConfig.imssRate + payrollConfig.isrRate) / 100
    const grossPay = editingEntry.base_salary + editingEntry.bonuses + editingEntry.commissions + editingEntry.finiquito
    const taxes = grossPay * totalTaxRate
    const netPay =
      grossPay - editingEntry.deductions - editingEntry.loanDeductions + loanDisbursementsOf(editingEntry) - taxes

    const updatedEntry = {
      ...editingEntry,
      gross_pay: grossPay,
      taxes: taxes,
      net_pay: netPay,
    }

    const newEntries = entries.map(e =>
      e.staff_id === updatedEntry.staff_id ? updatedEntry : e
    )
    setEntries(newEntries)

    // Si la nómina ya está calculada o aprobada, la edición manual se persiste
    // en el snapshot inmutable (y sus totales) para que quede congelada.
    if (period.status === "calculating" || period.status === "approved") {
      const totalGross = newEntries.reduce((sum, e) => sum + e.gross_pay, 0)
      const totalDeductions = newEntries.reduce((sum, e) => sum + e.deductions + e.loanDeductions + e.taxes, 0)
      const totalNet = newEntries.reduce((sum, e) => sum + e.net_pay, 0)
      const { error } = await supabase
        .from("payroll_periods")
        .update({
          entries_snapshot: newEntries,
          total_gross: totalGross,
          total_deductions: totalDeductions,
          total_net: totalNet,
        })
        .eq("id", period.id)
      if (error) {
        console.error("Error saving entry snapshot:", error)
        toast.error("Error al guardar la modificación")
        return
      }
      setPeriod({
        ...period,
        entries_snapshot: newEntries,
        total_gross: totalGross,
        total_deductions: totalDeductions,
        total_net: totalNet,
      })

      const original = entries.find((e) => e.staff_id === updatedEntry.staff_id)
      const entryFields: [keyof PayrollEntry, string][] = [
        ["base_salary", "Salario base"],
        ["bonuses", "Bonos"],
        ["commissions", "Comisiones"],
        ["finiquito", "Finiquito"],
        ["deductions", "Deducciones"],
        ["taxes", "Impuestos"],
        ["net_pay", "Neto"],
      ]
      const entryChanges = entryFields
        .filter(([key]) => Number(original?.[key] ?? 0) !== Number(updatedEntry[key] ?? 0))
        .map(([key, label]) => ({
          field: label,
          from: money(Number(original?.[key] ?? 0)),
          to: money(Number(updatedEntry[key] ?? 0)),
        }))
      logPayrollHistory(
        supabase,
        period.id,
        "entry_edited",
        `Renglón modificado: ${updatedEntry.staff.first_name} ${updatedEntry.staff.last_name}`,
        { staff_id: updatedEntry.staff_id, changes: entryChanges },
      )
    }

    setShowEditDialog(false)
    setEditingEntry(null)
    toast.success("Entrada actualizada")
  }

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat("es-MX", {
      style: "currency",
      currency: "MXN",
    }).format(amount)
  }

  const formatDate = (dateString: string) => {
    const date = new Date(dateString)
    return date.toLocaleDateString("es-MX", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC"
    })
  }

  // Código de moneda (MXN/USD) a partir de su id.
  const currencyCodeById = (id: string | null | undefined) =>
    currencies.find((c) => c.id === id)?.code || "MXN"

  // Moneda y monto en que REALMENTE se paga al colaborador. El neto se calcula
  // en la moneda del sueldo (normalmente MXN); si el colaborador se paga en otra
  // moneda (definida en Sueldos y salarios), se convierte dividiendo el neto
  // entre el tipo de cambio capturado (mismo criterio que Sueldos: monto ÷ TC).
  const getPaymentInfo = (entry: PayrollEntry) => getEntryPayment(entry, currencyCodeById)

  // Formatea un monto con el código de moneda indicado (ej. $10.00 USD).
  const formatMoneyCode = (amount: number, code: string) =>
    new Intl.NumberFormat("es-MX", {
      style: "currency",
      currency: code || "MXN",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount || 0)

  // Descarga un Excel con TODO lo registrado en el periodo: resumen por
  // colaborador, el detalle de comisiones y de bonos, y las notas del periodo
  // (con su registro de autor/fecha). Toma los renglones tal como se muestran
  // (respetando el snapshot inmutable en nóminas ya calculadas/pagadas).
  const handleDownloadXls = async () => {
    if (!period) return
    setDownloadingXls(true)
    try {
      const fmtDay = (v: string | null | undefined) =>
        v ? new Date(v).toLocaleDateString("es-MX", { timeZone: "UTC" }) : ""
      const fmtDateTime = (v: string | null | undefined) =>
        v ? new Date(v).toLocaleString("es-MX") : ""
      const staffName = (e: PayrollEntry) =>
        `${e.staff.first_name} ${e.staff.last_name}`.trim()

      const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
      const showReceipts = period.status === "approved" || period.status === "paid"

      // Comprobantes vigentes (se consultan al momento para no depender de que
      // el estado local ya haya cargado).
      const { data: receiptRows } = await supabase
        .from("payroll_payment_receipts")
        .select("staff_id, file_name")
        .eq("period_id", period.id)
      const receiptByStaff = new Map(
        (receiptRows || []).map((r: { staff_id: string; file_name: string | null }) => [
          r.staff_id,
          r.file_name || "Comprobante",
        ]),
      )

      const staffTypeLabel = (e: PayrollEntry) => {
        const labels: string[] = []
        if (e.staff.agency_id === null) labels.push("Global")
        if (e.staff.employment_status === "terminated") labels.push("Baja")
        else labels.push(e.staff.payment_frequency === "monthly" ? "Mensual" : "Quincenal")
        return labels.join(" / ")
      }

      const wb = XLSX.utils.book_new()

      // 1) Nómina: mismas columnas y renglones que la tabla "Detalle de Nómina".
      const nomina: Record<string, unknown>[] = entries.map((e) => {
        const pay = getPaymentInfo(e)
        const row: Record<string, unknown> = {
          Empleado: staffName(e),
          Tipo: staffTypeLabel(e),
          Puesto: e.staff.position || "",
          "Salario Base": round2(e.base_salary),
          Bonos: round2(e.bonuses),
          "Comisiones citas": round2(commissionTotalOfKind(e, "appointments")),
          "Comisiones servicios": round2(commissionTotalOfKind(e, "services")),
          Finiquito: round2(e.finiquito),
          "Préstamo entregado": round2(loanDisbursementsOf(e)),
          Préstamos: round2(-e.loanDeductions),
          Deducciones: round2(e.deductions),
          Impuestos: round2(e.taxes),
          Bruto: round2(e.gross_pay),
          Neto: round2(e.net_pay),
          Moneda: pay.code,
          "Monto a Pagar": round2(pay.amount),
          Banco: e.staff.bank_name || "",
          "CLABE Interbancaria": e.staff.bank_clabe || "",
          "Banco Origen": e.staff.payroll_bank_name || "",
          Concepto: period.payment_concept || "",
        }
        if (showReceipts) row.Comprobante = receiptByStaff.get(e.staff_id) || ""
        return row
      })
      if (entries.length > 0) {
        const sum = (fn: (e: PayrollEntry) => number) => round2(entries.reduce((s, e) => s + (Number(fn(e)) || 0), 0))
        const totalsByCurrency = sumByCurrency(entries, currencyCodeById)
        const totalRow: Record<string, unknown> = {
          Empleado: "TOTAL",
          Tipo: "",
          Puesto: "",
          "Salario Base": sum((e) => e.base_salary),
          Bonos: sum((e) => e.bonuses),
          "Comisiones citas": sum((e) => commissionTotalOfKind(e, "appointments")),
          "Comisiones servicios": sum((e) => commissionTotalOfKind(e, "services")),
          Finiquito: sum((e) => e.finiquito),
          "Préstamo entregado": sum((e) => loanDisbursementsOf(e)),
          Préstamos: sum((e) => -e.loanDeductions),
          Deducciones: sum((e) => e.deductions),
          Impuestos: sum((e) => e.taxes),
          Bruto: sum((e) => e.gross_pay),
          Neto: sum((e) => e.net_pay),
          Moneda: Object.keys(totalsByCurrency).join(" / "),
          "Monto a Pagar": Object.entries(totalsByCurrency)
            .map(([code, t]) => formatMoneyCode(t.net, code))
            .join(" / "),
          Banco: "",
          "CLABE Interbancaria": "",
          "Banco Origen": "",
          Concepto: "",
        }
        if (showReceipts) totalRow.Comprobante = ""
        nomina.push(totalRow)
      }
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(nomina.length ? nomina : [{ Aviso: "Sin colaboradores en el periodo" }]),
        "Nómina",
      )

      // 2) Datos generales del periodo.
      const periodoInfo = [
        { Campo: "Periodo", Valor: period.period_name || "" },
        { Campo: "Agencia", Valor: period.agency?.name || "Global" },
        { Campo: "Tipo de periodo", Valor: period.period_type || "" },
        { Campo: "Tipo de cambio (MXN por USD)", Valor: formatRate(period.exchange_rate) },
        { Campo: "Fecha inicio", Valor: fmtDay(period.start_date) },
        { Campo: "Fecha fin", Valor: fmtDay(period.end_date) },
        { Campo: "Fecha de pago", Valor: fmtDay(period.payment_date) },
        { Campo: "Estado", Valor: statusLabels[period.status] || period.status },
        { Campo: "Concepto de pago", Valor: period.payment_concept || "" },
        { Campo: "Colaboradores", Valor: entries.length },
        { Campo: "Total bruto", Valor: round2(entries.reduce((s, e) => s + e.gross_pay, 0)) },
        {
          Campo: "Total deducciones",
          Valor: round2(entries.reduce((s, e) => s + e.deductions + e.loanDeductions + e.taxes, 0)),
        },
        { Campo: "Total neto", Valor: round2(entries.reduce((s, e) => s + e.net_pay, 0)) },
        { Campo: "Calculada el", Valor: fmtDateTime(period.calculated_at) },
        { Campo: "Aprobada el", Valor: fmtDateTime(period.approved_at) },
      ]
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(periodoInfo), "Periodo")

      // 2) Comisiones (citas y demás) con el desglose de cómo se calcularon
      const comisiones: Record<string, unknown>[] = []
      for (const e of entries) {
        const items = e.commissionItems || []
        if (items.length > 0) {
          for (const c of items) {
            comisiones.push({
              Colaborador: staffName(e),
              Grupo: commissionKindLabels[isServiceCommission(c) ? "services" : "appointments"],
              Tipo: commissionTypeLabels[c.commission_type] || c.commission_type,
              Descripción: c.description || "",
              Cliente: c.client_name || "",
              Factura: c.invoice_number || "",
              "Folio pago": c.payment_number || "",
              Servicio: c.service_name || "",
              "Monto original": c.currency_code ? `${c.currency_code} ${(c.original_amount ?? 0).toFixed(2)}` : "",
              Base: c.base_amount ?? "",
              "Porcentaje (%)": c.commission_percentage ?? "",
              Monto: c.commission_amount,
              Estado: c.status === "paid" ? "Pagada" : "Aprobada",
              Fecha: fmtDay(c.period_date || c.created_at),
            })
          }
        } else if (Number(e.commissions) > 0) {
          // Respaldo: snapshot congelado sin detalle de comisiones. Emitimos el
          // total aplicado para no perder el registro en el XLS.
          comisiones.push({
            Colaborador: staffName(e),
            Grupo: "",
            Tipo: "",
            Descripción: "Comisión aplicada en el periodo",
            Base: "",
            "Porcentaje (%)": "",
            Monto: Number(e.commissions),
            Estado: "",
            Fecha: "",
          })
        }
      }
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(comisiones.length ? comisiones : [{ Aviso: "Sin comisiones en el periodo" }]),
        "Comisiones",
      )

      // 3) Bonos
      const bonos: Record<string, unknown>[] = []
      for (const e of entries) {
        const items = e.bonusItems || []
        if (items.length > 0) {
          for (const b of items) {
            bonos.push({
              Colaborador: staffName(e),
              Tipo: b.source === "incentive" ? "Incentivo" : b.bonus_type || "",
              Descripción:
                b.source === "incentive"
                  ? [b.incentive_number, b.description].filter(Boolean).join(" - ")
                  : b.description || "",
              Monto: b.amount,
              "Monto original":
                b.currency_code && b.currency_code !== "MXN"
                  ? `${b.currency_code} ${(b.original_amount ?? 0).toFixed(2)}`
                  : "",
              Estado: b.status === "paid" ? "Pagado" : "Aprobado",
              Fecha: fmtDay(b.effective_date || b.created_at),
            })
          }
        } else if (Number(e.bonuses) > 0) {
          // Respaldo: la nómina puede venir de un snapshot congelado que guardó
          // el total de bonos pero no el detalle. Emitimos el monto aplicado
          // para que el XLS siempre refleje lo que se pagó en el periodo.
          bonos.push({
            Colaborador: staffName(e),
            Tipo: "",
            Descripción: "Bono aplicado en el periodo",
            Monto: Number(e.bonuses),
            Estado: "",
            Fecha: "",
          })
        }
      }
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(bonos.length ? bonos : [{ Aviso: "Sin bonos en el periodo" }]),
        "Bonos",
      )

      // Préstamos descontados en el periodo (mismo detalle del diálogo).
      const prestamos: Record<string, unknown>[] = []
      for (const e of entries) {
        for (const d of e.loanDisbursementItems || []) {
          prestamos.push({
            Colaborador: staffName(e),
            "No. préstamo": d.loan_number || "",
            Movimiento: "Entrega",
            Tipo: "",
            Parcialidad: "",
            "Descuento del periodo": "",
            Entregado: round2(d.amount),
            "Pagado a la fecha": "",
            "Saldo pendiente": "",
          })
        }
        for (const l of e.loanItems || []) {
          prestamos.push({
            Colaborador: staffName(e),
            "No. préstamo": l.loan_number || "",
            Movimiento: "Descuento",
            Tipo: l.loan_type || "",
            Parcialidad: `${l.payment_number} de ${l.number_of_payments}`,
            "Descuento del periodo": round2(l.amount),
            "Pagado a la fecha": round2(l.amount_paid),
            "Saldo pendiente": round2(l.remaining_balance),
          })
        }
        if ((e.loanItems || []).length === 0 && Number(e.loanDeductions) > 0) {
          prestamos.push({
            Colaborador: staffName(e),
            "No. préstamo": "",
            Tipo: "",
            Parcialidad: "",
            "Descuento del periodo": round2(e.loanDeductions),
            "Pagado a la fecha": "",
            "Saldo pendiente": "",
          })
        }
      }
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(prestamos.length ? prestamos : [{ Aviso: "Sin préstamos en el periodo" }]),
        "Préstamos",
      )

      // 4) Notas del periodo (con su registro de autor/fecha de creación,
      //    edición y eliminación).
      const { data: notesData } = await supabase
        .from("payroll_notes")
        .select(
          "content, created_at, updated_at, deleted_at, " +
            "created_by_user:users!created_by(first_name, last_name, email), " +
            "updated_by_user:users!updated_by(first_name, last_name, email), " +
            "deleted_by_user:users!deleted_by(first_name, last_name, email)",
        )
        .eq("payroll_period_id", period.id)
        .order("created_at", { ascending: true })

      const userLabel = (u: { first_name?: string | null; last_name?: string | null; email?: string | null } | null) => {
        if (!u) return ""
        const name = `${u.first_name || ""} ${u.last_name || ""}`.trim()
        return name || u.email || ""
      }
      const notas = (notesData || []).map((n: Record<string, any>) => ({
        Nota: n.content,
        "Creada por": userLabel(n.created_by_user),
        "Creada el": fmtDateTime(n.created_at),
        "Editada por": userLabel(n.updated_by_user),
        "Editada el": fmtDateTime(n.updated_at),
        "Eliminada por": userLabel(n.deleted_by_user),
        "Eliminada el": fmtDateTime(n.deleted_at),
        Estado: n.deleted_at ? "Eliminada" : n.updated_at ? "Editada" : "Activa",
      }))
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(notas.length ? notas : [{ Aviso: "Sin notas en el periodo" }]),
        "Notas",
      )

      const safeName = (period.period_name || "nomina").replace(/[^\w\-]+/g, "_")
      XLSX.writeFile(wb, `${safeName}.xlsx`)
      toast.success("Nómina descargada en Excel")
      logPayrollHistory(supabase, period.id, "exported", `Nómina descargada en Excel (${safeName}.xlsx)`)
    } catch (error) {
      console.error("Error exporting payroll xls:", error)
      toast.error("Error al descargar la nómina")
    } finally {
      setDownloadingXls(false)
    }
  }

  // "Descargar XLS" desde la lista de periodos abre este detalle con
  // ?download=xls para generar exactamente el mismo archivo que este botón.
  const autoDownloadDone = useRef(false)
  useEffect(() => {
    if (!autoDownload || autoDownloadDone.current) return
    if (loading || !period || currencies.length === 0) return
    autoDownloadDone.current = true
    void handleDownloadXls().finally(() => {
      router.replace(`/dashboard/hr/payroll/${resolvedParams.id}`)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoDownload, loading, period, currencies.length])

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Spinner className="h-8 w-8" />
      </div>
    )
  }

  if (!period) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
        <AlertCircle className="h-12 w-12 text-muted-foreground" />
        <p className="text-muted-foreground">Periodo no encontrado</p>
        <Button asChild>
          <Link href="/dashboard/hr/payroll">Volver a Nómina</Link>
        </Button>
      </div>
    )
  }

  // Calculate totals from entries
  const calculatedTotals = {
    gross: entries.reduce((sum, e) => sum + e.gross_pay, 0),
    deductions: entries.reduce((sum, e) => sum + e.deductions + e.loanDeductions + e.taxes, 0),
    net: entries.reduce((sum, e) => sum + e.net_pay, 0),
  }
  const currencyTotals = sumByCurrency(entries, (id) => currencies.find((c) => c.id === id)?.code || "MXN")
  const mxnTotals = currencyTotals.MXN ?? { gross: 0, net: 0 }
  const usdTotals = currencyTotals.USD ?? { gross: 0, net: 0 }
  const employeesWithoutSalary = entries.filter(e => !e.staff.monthly_salary || e.staff.monthly_salary === 0)
  const incentivesWithoutReceipt = entries.flatMap((entry) =>
    (entry.bonusItems || [])
      .filter((item) => item.source === "incentive" && item.status === "approved" && !item.has_receipt)
      .map((item) => ({ entry, item })),
  )

  // Estado de la nómina para controlar la edición:
  // - draft: siempre editable.
  // - calculating ("Calculada") y approved ("Aprobada"): bloqueadas por defecto,
  //   pero se pueden modificar activando el modo de modificación (y eliminar
  //   desde el listado).
  // - paid ("Pagada"): totalmente bloqueada; solo lectura (excepto comprobantes).
  const isCalculated = period.status === "calculating"
  const isApproved = period.status === "approved"
  const isPaid = period.status === "paid"
  // Estados en los que la nómina puede modificarse (con modo modificación).
  // En la vista previa no se puede modificar, recalcular, aprobar ni pagar.
  const isLivePreview = previewRequested && (isCalculated || isApproved)
  const isModifiable = (isCalculated || isApproved) && !isLivePreview
  const canEdit = period.status === "draft" || (isModifiable && modifyMode)
  const reconData = recon.data
  const showRecon = isPaid && !!reconData && !reconData.legacy
  const staffNameForAudit = (staffId: string) => {
    const e = entries.find((x) => x.staff_id === staffId)
    return e ? `${e.staff.first_name} ${e.staff.last_name}` : "Colaborador"
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" asChild>
            <Link href="/dashboard/hr/payroll">
              <ArrowLeft className="h-5 w-5" />
            </Link>
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-bold tracking-tight">{period.period_name}</h1>
              <Badge variant={statusColors[period.status]}>
                {statusLabels[period.status]}
              </Badge>
            </div>
            <p className="text-muted-foreground">
              {period.agency?.name || "Global (todas las agencias)"} • {formatDate(period.start_date)} - {formatDate(period.end_date)}
            </p>
            <p className={`mt-1 text-sm ${currentRate == null ? "font-medium text-destructive" : "text-muted-foreground"}`}>
              {currentRate == null
                ? isPaid
                  ? "Tipo de cambio: sin dato (nómina anterior al cambio)"
                  : "Sin tipo de cambio: se pedirá al calcular"
                : `Tipo de cambio: ${formatRate(currentRate)} MXN por USD`}
            </p>
            {(period.calculated_at || period.approved_at) && (
              <p className="mt-1 text-xs text-muted-foreground">
                {period.calculated_at && (
                  <span>
                    Calculada el{" "}
                    {new Date(period.calculated_at).toLocaleString("es-MX", {
                      day: "2-digit",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                )}
                {period.calculated_at && period.approved_at && <span> • </span>}
                {period.approved_at && (
                  <span>
                    Aprobada el{" "}
                    {new Date(period.approved_at).toLocaleString("es-MX", {
                      day: "2-digit",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                )}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* Descargar la nómina en Excel: disponible en aprobada y pagada.
              Incluye resumen, comisiones, bonos y notas del periodo. */}
          {(isApproved || isPaid) && (
            <Button variant="outline" onClick={handleDownloadXls} disabled={downloadingXls}>
              {downloadingXls ? (
                <Spinner className="mr-2 h-4 w-4" />
              ) : (
                <Download className="mr-2 h-4 w-4" />
              )}
              Descargar XLS
            </Button>
          )}
          {(period.status === "draft" || (isModifiable && modifyMode)) && (
            <Button variant="outline" onClick={() => setShowConfigDialog(true)}>
              <Settings className="mr-2 h-4 w-4" />
              Configurar Impuestos
            </Button>
          )}
          {period.status === "draft" && (
            <Button onClick={handleCalculatePayroll} disabled={calculating}>
              {calculating ? (
                <Spinner className="mr-2 h-4 w-4" />
              ) : (
                <Calculator className="mr-2 h-4 w-4" />
              )}
              Calcular Nómina
            </Button>
          )}
          {isModifiable && !modifyMode && (
            <>
              {/* Nómina Calculada o Aprobada: bloqueada por defecto. Para cambiar
                  algo hay que activar explícitamente el modo de modificación. */}
              <Button
                variant="outline"
                onClick={() => {
                  setModifyMode(true)
                  logPayrollHistory(
                    supabase,
                    period.id,
                    "modify_enabled",
                    `Modo de modificación activado (nómina ${statusLabel(period.status).toLowerCase()})`,
                  )
                }}
              >
                <Pencil className="mr-2 h-4 w-4" />
                Modificar
              </Button>
              {isCalculated &&
                (canApprovePayroll ? (
                  <Button onClick={handleApprovePayroll}>
                    <CheckCircle className="mr-2 h-4 w-4" />
                    Aprobar
                  </Button>
                ) : (
                  <p className="text-sm text-muted-foreground max-w-[220px] text-pretty">
                    Solo el super administrador o el director general pueden aprobar la nómina.
                  </p>
                ))}
              {isApproved && (
                <Button onClick={handleMarkAsPaid} disabled={markingPaid} aria-busy={markingPaid}>
                  {markingPaid ? <Spinner className="mr-2 h-4 w-4" /> : <Wallet className="mr-2 h-4 w-4" />}
                  {markingPaid ? "Procesando…" : "Marcar como Pagada"}
                </Button>
              )}
            </>
          )}
          {isModifiable && modifyMode && (
            <>
              <Button variant="ghost" onClick={() => setModifyMode(false)}>
                Listo
              </Button>
              <Button variant="outline" onClick={handleCalculatePayroll} disabled={calculating}>
                {calculating ? (
                  <Spinner className="mr-2 h-4 w-4" />
                ) : (
                  <Calculator className="mr-2 h-4 w-4" />
                )}
                Recalcular
              </Button>
              {isCalculated &&
                (canApprovePayroll ? (
                  <Button onClick={handleApprovePayroll}>
                    <CheckCircle className="mr-2 h-4 w-4" />
                    Aprobar
                  </Button>
                ) : (
                  <p className="text-sm text-muted-foreground max-w-[220px] text-pretty">
                    Solo el super administrador o el director general pueden aprobar la nómina.
                  </p>
                ))}
              {isApproved && (
                <Button onClick={handleMarkAsPaid} disabled={markingPaid} aria-busy={markingPaid}>
                  {markingPaid ? <Spinner className="mr-2 h-4 w-4" /> : <Wallet className="mr-2 h-4 w-4" />}
                  {markingPaid ? "Procesando…" : "Marcar como Pagada"}
                </Button>
              )}
            </>
          )}
          {period.status === "paid" && !period.usd_correction_at && usdMovements.length > 0 && canApprovePayroll && (
            <Button variant="outline" onClick={openUsdCorrection}>
              <Wallet className="mr-2 h-4 w-4" />
              Corregir pago en dólares
            </Button>
          )}
        </div>
      </div>

      {(period.status === "draft" || (isModifiable && modifyMode)) && (
        <PayrollTaxRatesSummary
          config={payrollConfig}
          warning={!period.tax_config}
          origin={
            period.tax_config
              ? "Tasas guardadas en esta nómina. Para cambiarlas usa Configurar Impuestos (se pide motivo y queda en la bitácora)."
              : "Esta nómina no tiene tasas guardadas: se muestran en 0%. Confírmalas en Configurar Impuestos antes de calcular."
          }
        />
      )}

      {isLivePreview && (
        <div className="flex flex-col gap-4">
          <div
            role="status"
            className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-pretty">
              Vista previa: los montos se recalculan con las reglas actuales y no se guarda nada. Para aplicarlos, sal
              de la vista previa y usa Modificar → Recalcular.
            </p>
            <Button variant="outline" size="sm" asChild>
              <Link href={`/dashboard/hr/payroll/${resolvedParams.id}`}>Salir de la vista previa</Link>
            </Button>
          </div>
          {savedSnapshot && <PayrollPreviewDiff saved={savedSnapshot} preview={entries} />}
        </div>
      )}

      <Dialog
        open={!!recalcReview}
        onOpenChange={(open) => {
          if (!open && !calculating) setRecalcReview(null)
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Revisar recálculo</DialogTitle>
            <DialogDescription>
              Los renglones se rearmaron con los datos actuales, igual que en la vista previa. No se guarda nada hasta
              que confirmes.
            </DialogDescription>
          </DialogHeader>
          {recalcReview && (
            <div className="flex flex-col gap-4">
              {recalcReview.manualEdits.length > 0 && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm"
                >
                  <p className="font-medium">Se perderán estas ediciones manuales</p>
                  <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {recalcReview.manualEdits.map((m, i) => (
                      <li key={`${m.who}-${i}`}>
                        <span className="font-medium text-foreground">{m.who}</span>
                        {`: ${m.detail}`}
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-center gap-2 pt-1">
                    <Checkbox
                      id="accept-manual-loss"
                      checked={acceptManualLoss}
                      onCheckedChange={(v) => setAcceptManualLoss(v === true)}
                    />
                    <Label htmlFor="accept-manual-loss" className="text-sm font-normal">
                      Entiendo que se reemplazarán por el cálculo actual
                    </Label>
                  </div>
                </div>
              )}
              <ExchangeRateImpact
                rate={recalcReview.rate}
                saved={recalcReview.saved}
                fresh={recalcReview.fresh}
                paymentOf={getPaymentInfo}
              />
              <PayrollPreviewDiff saved={recalcReview.saved} preview={recalcReview.fresh} />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRecalcReview(null)} disabled={calculating}>
              Cancelar
            </Button>
            <Button
              onClick={confirmRecalculation}
              disabled={calculating || (!!recalcReview?.manualEdits.length && !acceptManualLoss)}
            >
              {calculating && <Spinner className="mr-2 h-4 w-4" />}
              Guardar recálculo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!rateDialog}
        onOpenChange={(open) => {
          if (!open) setRateDialog(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Tipo de cambio del día</DialogTitle>
            <DialogDescription>
              Se aplica a todos los colaboradores que cobran en dólares y a bonos, incentivos y comisiones en USD. No se
              guarda nada hasta que confirmes el cálculo.
            </DialogDescription>
          </DialogHeader>
          {rateDialog && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="payroll-exchange-rate">MXN por 1 USD</Label>
                <Input
                  id="payroll-exchange-rate"
                  inputMode="decimal"
                  autoFocus
                  value={rateDialog.value}
                  onChange={(e) =>
                    setRateDialog({ ...rateDialog, value: e.target.value.replace(/[^0-9.,]/g, "") })
                  }
                  aria-invalid={rateDialog.value !== "" && dialogRate == null}
                />
                <p className="text-xs text-muted-foreground">
                  {currentRate != null ? `Guardado en esta nómina: ${formatRate(currentRate)}` : "Esta nómina aún no tiene tipo de cambio."}
                  {rateDialog.previous
                    ? ` · Nómina anterior (${rateDialog.previous.periodName}): ${formatRate(rateDialog.previous.rate)}`
                    : ""}
                </p>
              </div>
              {dialogRateChanged && (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="payroll-exchange-rate-reason">Motivo del cambio</Label>
                  <Textarea
                    id="payroll-exchange-rate-reason"
                    value={rateDialog.reason}
                    onChange={(e) => setRateDialog({ ...rateDialog, reason: e.target.value })}
                    placeholder="Ej: tipo de cambio del banco del día de pago"
                    rows={2}
                  />
                  <p className="text-xs text-muted-foreground">
                    {`Cambia de ${formatRate(currentRate)} a ${formatRate(dialogRate)}. Queda en la bitácora al guardar.`}
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRateDialog(null)}>
              Cancelar
            </Button>
            <Button onClick={confirmRateAndCalculate} disabled={dialogRate == null}>
              Continuar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TerminationAlert
        startDate={period.start_date}
        endDate={period.end_date}
        statusById={staffStatusById}
        entries={entries.filter((e) => !e.payment_cancelled) as any}
      />

      <Dialog open={usdCorrectionOpen} onOpenChange={(open) => !savingUsdCorrection && setUsdCorrectionOpen(open)}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Corregir pago en dólares</DialogTitle>
            <DialogDescription>
              Captura el monto real que salió para cada colaborador. Se regresa a cada banco el monto registrado en
              pesos y se descuenta el monto real, con la fecha original. Esta corrección solo se puede hacer una vez.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-6">
            {usdMovements.map((m) => {
              const staffEntries = entriesForBank(m.bank_name)
              const newTotal = usdCorrectionTotal(m)
              return (
                <section key={m.id} className="flex flex-col gap-3 rounded-lg border p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h3 className="font-medium">{m.bank_name}</h3>
                      <p className="text-xs text-muted-foreground">
                        {m.account_name} · Moneda {m.currency_code} · Fecha{" "}
                        {new Date(m.movement_date).toLocaleDateString("es-MX", { timeZone: "UTC" })}
                      </p>
                    </div>
                    <Badge variant="secondary">{m.currency_code}</Badge>
                  </div>
                  {staffEntries.length === 0 ? (
                    <p className="text-sm text-destructive">
                      No hay colaboradores de este periodo con este banco de pago.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {staffEntries.map((e) => (
                        <div key={e.staff_id} className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <Label htmlFor={`usd-${e.staff_id}`} className="font-normal">
                              {e.staff.first_name} {e.staff.last_name}
                            </Label>
                            <p className="text-xs text-muted-foreground">
                              Neto registrado: {formatMoneyCode(e.net_pay, "MXN")}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <Input
                              id={`usd-${e.staff_id}`}
                              type="number"
                              inputMode="decimal"
                              min="0"
                              step="0.01"
                              className="w-36 text-right"
                              placeholder="0.00"
                              value={usdCorrectionAmounts[e.staff_id] ?? ""}
                              onChange={(ev) =>
                                setUsdCorrectionAmounts((prev) => ({ ...prev, [e.staff_id]: ev.target.value }))
                              }
                            />
                            <span className="w-10 text-sm text-muted-foreground">{m.currency_code}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex flex-col gap-1 border-t pt-3 text-sm">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Registrado actualmente (en pesos)</span>
                      <span>{formatMoneyCode(m.amount, "MXN")}</span>
                    </div>
                    <div className="flex justify-between font-medium">
                      <span>Nueva salida real</span>
                      <span>{formatMoneyCode(newTotal, m.currency_code)}</span>
                    </div>
                  </div>
                </section>
              )
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUsdCorrectionOpen(false)} disabled={savingUsdCorrection}>
              Cancelar
            </Button>
            <Button onClick={handleSaveUsdCorrection} disabled={savingUsdCorrection}>
              {savingUsdCorrection && <Spinner className="mr-2 h-4 w-4" />}
              Aplicar corrección
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Stats Cards */}
      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Empleados</CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{entries.length}</div>
            <p className="text-xs text-muted-foreground">En este periodo</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Bruto</CardTitle>
            <DollarSign className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatMoneyCode(mxnTotals.gross, "MXN")}</div>
            <div className="text-lg font-semibold">{formatMoneyCode(usdTotals.gross, "USD")}</div>
            <p className="text-xs text-muted-foreground">Antes de deducciones, por moneda de pago</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Deducciones</CardTitle>
            <FileText className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatCurrency(calculatedTotals.deductions)}</div>
            <p className="text-xs text-muted-foreground">Impuestos y descuentos</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Neto</CardTitle>
            <Wallet className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-green-600">{formatMoneyCode(mxnTotals.net, "MXN")}</div>
            <div className="text-lg font-semibold text-green-600">{formatMoneyCode(usdTotals.net, "USD")}</div>
            <p className="text-xs text-muted-foreground">A pagar, por moneda de pago</p>
          </CardContent>
        </Card>
      </div>

      {/* Warning for employees without salary */}
      {employeesWithoutSalary.length > 0 && (
        <Card className="border-yellow-500 bg-yellow-50 dark:bg-yellow-950/20">
          <CardContent className="flex items-center gap-4 py-4">
            <AlertCircle className="h-5 w-5 text-yellow-600" />
            <div>
              <p className="font-medium text-yellow-800 dark:text-yellow-200">
                {employeesWithoutSalary.length} empleado(s) sin salario configurado
              </p>
              <p className="text-sm text-yellow-700 dark:text-yellow-300">
                Los siguientes empleados no tienen salario mensual: {employeesWithoutSalary.map(e => `${e.staff.first_name} ${e.staff.last_name}`).join(", ")}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {incentivesWithoutReceipt.length > 0 && (
        <Card className="border-yellow-500 bg-yellow-50 dark:bg-yellow-950/20" role="status">
          <CardContent className="flex items-start gap-4 py-4">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-yellow-600" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <p className="font-medium text-yellow-800 dark:text-yellow-200">
                {incentivesWithoutReceipt.length} incentivo(s) aprobado(s) sin comprobante
              </p>
              <ul className="text-sm text-yellow-700 dark:text-yellow-300">
                {incentivesWithoutReceipt.map(({ entry, item }) => (
                  <li key={item.id}>
                    <a href={`/dashboard/hr/bonuses/incentives/${item.id}`} className="underline underline-offset-2">
                      {item.incentive_number || "Incentivo"}
                    </a>
                    {` · ${entry.staff.first_name} ${entry.staff.last_name} · ${formatCurrency(item.amount)}`}
                  </li>
                ))}
              </ul>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Payroll Table */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>Detalle de Nómina</CardTitle>
              <CardDescription>
                Revisa y ajusta los pagos de cada empleado
              </CardDescription>
            </div>
            {period.agency_id ? (
              <div className="flex items-center gap-2">
                <Switch
                  id="include-global"
                  checked={includeGlobalStaff}
                  onCheckedChange={setIncludeGlobalStaff}
                />
                <Label htmlFor="include-global" className="text-sm">
                  Incluir personal global
                </Label>
              </div>
            ) : (
              <Badge variant="secondary">Todas las agencias</Badge>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {entries.some((e) => e.commissionItems.length > 0) && (
            <div className="mb-4 flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 dark:border-blue-900 dark:bg-blue-950/20">
              <DollarSign className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
              <p className="text-sm text-blue-800 dark:text-blue-200">
                Se incluyen{" "}
                <span className="font-semibold">
                  {formatCurrency(entries.reduce((sum, e) => sum + e.commissions, 0))}
                </span>{" "}
                en comisiones (aprobadas o pagadas) que caen dentro de este periodo, separadas en{" "}
                <span className="font-medium">Comisiones citas</span> y{" "}
                <span className="font-medium">Comisiones servicios</span> (pagos de clientes). Haz clic en el monto de
                un colaborador para ver el desglose.
              </p>
            </div>
          )}
          {entries.some((e) => (e.loanDisbursementItems || []).length > 0) && (
            <div className="mb-4 flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 p-3 dark:border-green-900 dark:bg-green-950/20">
              <DollarSign className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
              <p className="text-sm text-green-800 dark:text-green-200">
                Se entregan{" "}
                <span className="font-semibold">
                  {formatCurrency(entries.reduce((sum, e) => sum + loanDisbursementsOf(e), 0))}
                </span>{" "}
                en <span className="font-medium">Préstamos</span> a través de esta nómina. Se suman al neto a pagar,
                no al bruto. Al marcar la nómina como pagada quedan registrados como entregados.
              </p>
            </div>
          )}
          {entries.some((e) => e.loanItems.length > 0) && (
            <div className="mb-4 flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/20">
              <DollarSign className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
              <p className="text-sm text-red-800 dark:text-red-200">
                Se descuentan{" "}
                <span className="font-semibold">
                  {formatCurrency(entries.reduce((sum, e) => sum + e.loanDeductions, 0))}
                </span>{" "}
                en parcialidades de <span className="font-medium">Préstamos</span> vigentes. Al marcar la
                nómina como pagada, estos pagos se registran automáticamente en el apartado de{" "}
                <span className="font-medium">Préstamos</span>.
              </p>
            </div>
          )}
          {entries.length === 0 ? (
            <div className="text-center py-8">
              <Users className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
              <p className="text-muted-foreground">No hay empleados activos en esta agencia</p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Empleado</TableHead>
                  <TableHead>Puesto</TableHead>
                  <TableHead className="text-right">Salario Base</TableHead>
                  <TableHead className="text-right">Bonos</TableHead>
                  <TableHead className="text-right">Comisiones citas</TableHead>
                  <TableHead className="text-right">Comisiones servicios</TableHead>
                  <TableHead className="text-right">Finiquito</TableHead>
                  <TableHead className="text-right">Préstamos</TableHead>
                  <TableHead className="text-right">Deducciones</TableHead>
                  <TableHead className="text-right">Impuestos</TableHead>
                  <TableHead className="text-right">Bruto</TableHead>
                  <TableHead className="text-right">Neto</TableHead>
                  <TableHead>Moneda</TableHead>
                  <TableHead className="text-right">Monto a Pagar</TableHead>
                    <TableHead>Banco</TableHead>
                    <TableHead>CLABE Interbancaria</TableHead>
                    <TableHead>Banco Origen</TableHead>
                  <TableHead>Concepto</TableHead>
                  {(period.status === "approved" || period.status === "paid") && (
                    <TableHead>Comprobante</TableHead>
                  )}
                  {showRecon && (
                    <>
                      <TableHead>Fecha real de pago</TableHead>
                      <TableHead>Conciliación</TableHead>
                    </>
                  )}
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => (
                  <TableRow key={entry.staff_id}>
                    <TableCell className="font-medium">
                      {entry.staff.first_name} {entry.staff.last_name}
                      {entry.staff.agency_id === null && (
                        <Badge variant="outline" className="ml-2 text-xs">Global</Badge>
                      )}
                      {entry.staff.employment_status === "terminated" ? (
                        <Badge variant="destructive" className="ml-2 text-xs">Baja</Badge>
                      ) : entry.staff.payment_frequency === "monthly" ? (
                        <Badge
                          variant="secondary"
                          className="ml-2 text-xs bg-green-100 text-green-800 hover:bg-green-100 dark:bg-green-900/40 dark:text-green-300"
                        >
                          Mensual
                        </Badge>
                      ) : (
                        <Badge variant="secondary" className="ml-2 text-xs">
                          Quincenal
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{entry.staff.position}</TableCell>
                    <TableCell className="text-right">{formatCurrency(entry.base_salary)}</TableCell>
                    <TableCell className="text-right">
                      {formatCurrency(entry.bonuses)}
                      {(() => {
                        const incentiveTotal = (entry.bonusItems || [])
                          .filter((b) => b.source === "incentive")
                          .reduce((sum, b) => sum + b.amount, 0)
                        return incentiveTotal > 0 ? (
                          <span className="block text-xs text-muted-foreground">
                            {`Incentivo: ${formatCurrency(incentiveTotal)}`}
                          </span>
                        ) : null
                      })()}
                      {(entry.bonusItems || [])
                        .filter((b) => b.currency_code && b.currency_code !== "MXN")
                        .map((b) => {
                          const original = `${b.currency_code} ${(b.original_amount ?? 0).toFixed(2)}`
                          return b.missing_rate ? (
                            <span key={b.id} className="block text-xs text-red-600">
                              {`${original} sin tipo de cambio: no se sumó`}
                            </span>
                          ) : (
                            <span key={b.id} className="block text-xs text-muted-foreground">
                              {`${original} → ${formatCurrency(b.amount)}`}
                            </span>
                          )
                        })}
                    </TableCell>
                    {(["appointments", "services"] as const).map((kind) => {
                      const items = commissionsOfKind(entry, kind)
                      const total = commissionTotalOfKind(entry, kind)
                      return (
                        <TableCell key={kind} className="text-right text-blue-600">
                          {items.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                setCommissionDetailKind(kind)
                                setCommissionDetailEntry(entry)
                              }}
                              className="inline-flex items-center gap-1 underline decoration-dotted underline-offset-2 hover:text-blue-800"
                              title={`Ver detalle de ${commissionKindLabels[kind].toLowerCase()}`}
                            >
                              {formatCurrency(total)}
                              <Badge variant="secondary" className="text-[10px]">
                                {items.length}
                              </Badge>
                            </button>
                          ) : (
                            formatCurrency(total)
                          )}
                        </TableCell>
                      )
                    })}
                    <TableCell className="text-right">
                      {entry.finiquito > 0 ? (
                        <span className="font-medium text-amber-600">{formatCurrency(entry.finiquito)}</span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {(entry.loanDisbursementItems || []).map((d) => (
                        <button
                          key={`d-${d.loan_id}`}
                          type="button"
                          onClick={() => setLoanDetailEntry(entry)}
                          className="block w-full text-right text-green-600 underline decoration-dotted underline-offset-2 hover:text-green-800"
                          title="Préstamo entregado en esta nómina (se suma al neto, no al bruto)"
                        >
                          +{formatCurrency(d.amount)}
                          <span className="ml-1 text-xs text-muted-foreground">{d.loan_number || "Préstamo"}</span>
                        </button>
                      ))}
                      {entry.loanItems.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => setLoanDetailEntry(entry)}
                          className="inline-flex items-center gap-1 text-red-600 underline decoration-dotted underline-offset-2 hover:text-red-800"
                          title="Ver detalle de préstamos"
                        >
                          -{formatCurrency(entry.loanDeductions)}
                          <Badge variant="secondary" className="text-[10px]">
                            {entry.loanItems.length}
                          </Badge>
                        </button>
                      ) : entry.loanDeductions > 0 ? (
                        <span className="text-red-600">{`-${formatCurrency(entry.loanDeductions)}`}</span>
                      ) : (entry.loanDisbursementItems || []).length === 0 ? (
                        <span className="text-muted-foreground">—</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right text-red-600">-{formatCurrency(entry.deductions)}</TableCell>
                    <TableCell className="text-right text-red-600">-{formatCurrency(entry.taxes)}</TableCell>
                    <TableCell className="text-right font-medium">{formatCurrency(entry.gross_pay)}</TableCell>
                    <TableCell className="text-right font-bold text-green-600">{formatCurrency(entry.net_pay)}</TableCell>
                    {(() => {
                      const pay = getPaymentInfo(entry)
                      return (
                        <>
                          <TableCell>
                            <Badge variant="outline">{pay.code}</Badge>
                          </TableCell>
                          <TableCell className="text-right font-bold text-green-600">
                            {formatMoneyCode(pay.amount, pay.code)}
                          </TableCell>
                        </>
                      )
                    })()}
                    <TableCell>
                      {entry.staff.bank_name || <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {entry.staff.bank_clabe || <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell>
                      {entry.staff.payroll_bank_name || <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {period.payment_concept || <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    {(period.status === "approved" || period.status === "paid") && (
                      <TableCell>
                        {receipts[entry.staff_id] ? (
                          <div className="flex items-center gap-1">
                            <a
                              href={`/api/file?pathname=${encodeURIComponent(receipts[entry.staff_id].file_path)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-sm text-blue-600 underline decoration-dotted underline-offset-2 hover:text-blue-800 max-w-[160px] truncate"
                              title={receipts[entry.staff_id].file_name || "Ver comprobante"}
                            >
                              <Paperclip className="h-3.5 w-3.5 shrink-0" />
                              <span className="truncate">{receipts[entry.staff_id].file_name || "Comprobante"}</span>
                            </a>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => handleRemoveReceipt(entry.staff_id)}
                              title="Eliminar comprobante"
                            >
                              <X className="h-3.5 w-3.5 text-destructive" />
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openReceiptPicker(entry.staff_id)}
                            disabled={uploadingStaffId === entry.staff_id}
                          >
                            {uploadingStaffId === entry.staff_id ? (
                              <Spinner className="mr-1 h-3.5 w-3.5" />
                            ) : (
                              <Upload className="mr-1 h-3.5 w-3.5" />
                            )}
                            Adjuntar
                          </Button>
                        )}
                      </TableCell>
                    )}
                    {showRecon &&
                      (() => {
                        const pay = paymentByStaff.get(entry.staff_id)
                        const cancelled = pay?.status === "cancelled" || entry.payment_cancelled
                        const name = `${entry.staff.first_name} ${entry.staff.last_name}`
                        return (
                          <>
                            <TableCell>
                              <Input
                                type="date"
                                className="h-8 w-36"
                                min={MIN_RECORD_DATE}
                                value={pay?.actual_payment_date ?? ""}
                                max={todayInMexico()}
                                disabled={cancelled || savingDateStaffId === entry.staff_id}
                                aria-label={`Fecha real de pago de ${name}`}
                                onChange={(e) => handleRowDate(entry.staff_id, e.target.value)}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-1">
                                <ReconciliationBadge payment={cancelled ? { ...(pay ?? { staff_id: entry.staff_id, actual_payment_date: null, bank_movement_id: null, cancelled_at: null, cancel_reason: null }), status: "cancelled" } : pay} />
                                {reconData?.permissions.cancel && !cancelled && (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7"
                                    title="Cancelar pago del colaborador"
                                    aria-label={`Cancelar pago de ${name}`}
                                    onClick={() => setCancelStaffId(entry.staff_id)}
                                  >
                                    <Ban className="h-3.5 w-3.5 text-destructive" />
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                          </>
                        )
                      })()}
                    <TableCell>
                      {(canEdit ||
                        (showRecon &&
                          reconData?.permissions.editPaid &&
                          !entry.payment_cancelled &&
                          paymentByStaff.get(entry.staff_id)?.status !== "cancelled")) && (
                        <Button 
                          variant="ghost" 
                          size="icon"
                          aria-label={`Editar pago de ${entry.staff.first_name} ${entry.staff.last_name}`}
                          onClick={() => handleEditEntry(entry)}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {isPaid && reconData && (
        <ReconciliationToolbar
          periodId={period.id}
          data={reconData}
          activeStaffIds={entries.filter((e) => !e.payment_cancelled).map((e) => e.staff_id)}
          onChanged={refreshAfterReconChange}
        />
      )}

      {isPaid && reconData?.legacy && (reconData.permissions.editPaymentDate || reconData.permissions.editPaid) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
          <div className="flex flex-col gap-0.5">
            <p className="text-sm font-medium">Fecha de pago de la nómina</p>
            <p className="text-sm text-muted-foreground">
              {period.payment_date ? formatDate(period.payment_date) : "Sin fecha registrada"}
            </p>
          </div>
          <Button variant="outline" onClick={() => setPeriodDateOpen(true)}>
            Corregir fecha de pago
          </Button>
          <PeriodPaymentDateDialog
            key={period.payment_date ?? "none"}
            periodId={period.id}
            currentDate={period.payment_date ?? null}
            open={periodDateOpen}
            onOpenChange={setPeriodDateOpen}
            onChanged={refreshAfterReconChange}
          />
        </div>
      )}

      {isPaid && reconData?.permissions.correctPayment && (
        <StaffDateCorrections
          periodId={period.id}
          legacy={reconData.legacy}
          rows={reconData.staffDates ?? []}
          missingLineBanks={reconData.missingLineBanks ?? []}
          bankAccounts={reconData.bankAccounts ?? []}
          onChanged={refreshAfterReconChange}
        />
      )}

      {reconData && reconData.audit.length > 0 && (
        <PayrollAuditLog audit={reconData.audit} staffName={staffNameForAudit} />
      )}

      <ReasonDialog
        open={!!cancelStaffId}
        onOpenChange={(open) => !open && setCancelStaffId(null)}
        destructive
        title="Cancelar pago del colaborador"
        description={`Se borra el movimiento bancario de ${cancelStaffId ? staffNameForAudit(cancelStaffId) : ""}, se regresan sus préstamos y sus incentivos, bonos y comisiones quedan disponibles para otra nómina.`}
        confirmLabel="Cancelar pago"
        onConfirm={async (reason) => {
          if (!cancelStaffId) return
          try {
            await postReconciliation(period.id, { action: "cancel_staff", staffId: cancelStaffId, reason })
            toast.success("Pago del colaborador cancelado")
            await refreshAfterReconChange()
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "No se pudo cancelar")
            throw error
          }
        }}
      />

      {/* Notas del periodo de nómina, al mismo nivel que el Detalle de Nómina */}
      <PayrollNotes periodId={period.id} />

      {/* Histórico de movimientos del periodo (auditoría: qué, quién y cuándo) */}
      <PayrollHistory periodId={period.id} />

      {/* Input oculto para adjuntar comprobantes de pago (PDF o imagen) */}
      <input
        ref={receiptInputRef}
        type="file"
        accept="application/pdf,image/png,image/jpeg,image/jpg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) handleReceiptSelected(file)
        }}
      />

      {/* Edit Entry Dialog */}
      <Dialog open={showEditDialog} onOpenChange={setShowEditDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Editar Pago</DialogTitle>
            <DialogDescription>
              {editingEntry?.staff.first_name} {editingEntry?.staff.last_name}
            </DialogDescription>
          </DialogHeader>
          {editingEntry && (
            <div className="grid gap-4 py-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Salario Base</Label>
                  <Input
                    type="number"
                    value={editingEntry.base_salary}
                    onChange={(e) => setEditingEntry({
                      ...editingEntry,
                      base_salary: parseFloat(e.target.value) || 0
                    })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Bonos</Label>
                  <Input
                    type="number"
                    value={editingEntry.bonuses}
                    onChange={(e) => setEditingEntry({
                      ...editingEntry,
                      bonuses: parseFloat(e.target.value) || 0
                    })}
                  />
                </div>
                <div className="space-y-2">
                  <Label>Comisiones</Label>
                  <Input
                    type="number"
                    value={editingEntry.commissions}
                    onChange={(e) => setEditingEntry({
                      ...editingEntry,
                      commissions: parseFloat(e.target.value) || 0
                    })}
                  />
                  <p className="text-xs text-muted-foreground">Citas y ventas</p>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-4">
                <div className="space-y-2">
                  <Label>Deducciones</Label>
                  <Input
                    type="number"
                    value={editingEntry.deductions}
                    onChange={(e) => setEditingEntry({
                      ...editingEntry,
                      deductions: parseFloat(e.target.value) || 0
                    })}
                  />
                </div>
              </div>
              {editingEntry.finiquito > 0 && (
                <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/20">
                  <Wallet className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div className="text-sm text-amber-800 dark:text-amber-200">
                    <p className="font-medium">Finiquito: {formatCurrency(editingEntry.finiquito)}</p>
                    <p className="text-xs">
                      Último pago del colaborador (baja). Se define en Sueldos y Salarios y se liquida en esta nómina.
                    </p>
                  </div>
                </div>
              )}
              <div className="pt-4 border-t space-y-2">
                <div className="flex justify-between text-sm">
                  <span>Bruto Estimado:</span>
                  <span className="font-medium">
                    {formatCurrency(editingEntry.base_salary + editingEntry.bonuses + editingEntry.commissions + editingEntry.finiquito)}
                  </span>
                </div>
                <div className="flex justify-between text-sm">
                  <span>Impuestos ({payrollConfig.taxRate + payrollConfig.imssRate + payrollConfig.isrRate}%):</span>
                  <span className="text-red-600">
                    -{formatCurrency((editingEntry.base_salary + editingEntry.bonuses + editingEntry.commissions + editingEntry.finiquito) * ((payrollConfig.taxRate + payrollConfig.imssRate + payrollConfig.isrRate) / 100))}
                  </span>
                </div>
                {editingEntry.loanDeductions > 0 && (
                  <div className="flex justify-between text-sm">
                    <span>Préstamos:</span>
                    <span className="text-red-600">-{formatCurrency(editingEntry.loanDeductions)}</span>
                  </div>
                )}
                {loanDisbursementsOf(editingEntry) > 0 && (
                  <div className="flex justify-between text-sm">
                    <span>Préstamo entregado:</span>
                    <span className="text-green-600">+{formatCurrency(loanDisbursementsOf(editingEntry))}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span>Deducciones:</span>
                  <span className="text-red-600">-{formatCurrency(editingEntry.deductions)}</span>
                </div>
                <div className="flex justify-between font-bold pt-2 border-t">
                  <span>Neto a Pagar:</span>
                  <span className="text-green-600">
                    {formatCurrency(
                      (editingEntry.base_salary + editingEntry.bonuses + editingEntry.commissions + editingEntry.finiquito) * (1 - (payrollConfig.taxRate + payrollConfig.imssRate + payrollConfig.isrRate) / 100) 
                      - editingEntry.deductions
                      - editingEntry.loanDeductions
                      + loanDisbursementsOf(editingEntry)
                    )}
                  </span>
                </div>
              </div>
              {period.status === "paid" && (
                <div className="space-y-2">
                  <Label htmlFor="edit-paid-reason">Motivo del cambio</Label>
                  <Textarea
                    id="edit-paid-reason"
                    value={editReason}
                    onChange={(e) => setEditReason(e.target.value)}
                    placeholder="Ej. Se pagó un bono que faltaba"
                    rows={2}
                    maxLength={1000}
                  />
                  <p className="text-xs text-muted-foreground">
                    La nómina ya está pagada: el cambio queda en la bitácora y se recalcula el movimiento bancario.
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowEditDialog(false)} disabled={savingEntry}>
              Cancelar
            </Button>
            <Button
              onClick={handleSaveEntry}
              disabled={savingEntry || (period.status === "paid" && editReason.trim().length < 5)}
            >
              {savingEntry ? <Spinner className="mr-2 h-4 w-4" /> : <Save className="mr-2 h-4 w-4" />}
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Commission Detail Dialog */}
      <Dialog open={!!commissionDetailEntry} onOpenChange={(open) => !open && setCommissionDetailEntry(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Detalle de {commissionKindLabels[commissionDetailKind].toLowerCase()}</DialogTitle>
            <DialogDescription>
              {commissionDetailEntry?.staff.first_name} {commissionDetailEntry?.staff.last_name} ·{" "}
              {commissionDetailKind === "services"
                ? "Comisiones generadas por pagos de clientes incluidas en este periodo"
                : "Comisiones de citas incluidas en este periodo"}
            </DialogDescription>
          </DialogHeader>
          {commissionDetailEntry && (
            <div className="space-y-3">
              <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                {commissionsOfKind(commissionDetailEntry, commissionDetailKind).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border p-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className="text-xs">
                          {commissionTypeLabels[item.commission_type] || item.commission_type}
                        </Badge>
                        <Badge
                          variant={item.status === "paid" ? "default" : "secondary"}
                          className="text-[10px]"
                        >
                          {item.status === "paid" ? "Pagada" : "Aprobada"}
                        </Badge>
                      </div>
                      {item.description && (
                        <p className="mt-1 truncate text-sm text-muted-foreground">{item.description}</p>
                      )}
                      {isServiceCommission(item) && (
                        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 text-xs text-muted-foreground">
                          <dt>Cliente</dt>
                          <dd className="truncate text-foreground">{item.client_name || "—"}</dd>
                          <dt>Factura</dt>
                          <dd className="truncate text-foreground">
                            {item.invoice_number || "—"}
                            {item.payment_number ? ` · ${item.payment_number}` : ""}
                          </dd>
                          <dt>Servicio</dt>
                          <dd className="truncate text-foreground">{item.service_name || "—"}</dd>
                          <dt>Original</dt>
                          <dd className="text-foreground">
                            {item.currency_code
                              ? `${item.currency_code} ${(item.original_amount ?? 0).toFixed(2)} × ${
                                  item.missing_rate ? "sin tipo de cambio" : `TC ${item.exchange_rate}`
                                }`
                              : `MXN ${Number(item.commission_amount).toFixed(2)}`}
                          </dd>
                        </dl>
                      )}
                      {/* Registro de cómo se llegó al monto: base × porcentaje. */}
                      {item.base_amount != null && item.commission_percentage != null ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {formatCurrency(item.base_amount)} × {item.commission_percentage}% ={" "}
                          <span className="font-medium text-foreground">
                            {formatCurrency(item.commission_amount)}
                          </span>
                        </p>
                      ) : item.base_amount != null ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Base: {formatCurrency(item.base_amount)}
                        </p>
                      ) : null}
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {formatDate(item.period_date || item.created_at)}
                      </p>
                    </div>
                    <span className="shrink-0 font-medium text-blue-600">
                      {formatCurrency(item.commission_amount)}
                    </span>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between border-t pt-3 font-bold">
                <span>Total {commissionKindLabels[commissionDetailKind].toLowerCase()}</span>
                <span className="text-blue-600">
                  {formatCurrency(commissionTotalOfKind(commissionDetailEntry, commissionDetailKind))}
                </span>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCommissionDetailEntry(null)}>
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Loan Detail Dialog */}
      <Dialog open={!!loanDetailEntry} onOpenChange={(open) => !open && setLoanDetailEntry(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Detalle de préstamos</DialogTitle>
            <DialogDescription>
              {loanDetailEntry?.staff.first_name} {loanDetailEntry?.staff.last_name} · Préstamos entregados y
              parcialidades a descontar en este periodo
            </DialogDescription>
          </DialogHeader>
          {loanDetailEntry && (
            <div className="space-y-3">
              <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                {(loanDetailEntry.loanDisbursementItems || []).map((d) => (
                  <div
                    key={`d-${d.loan_id}`}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border p-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className="text-xs">
                          {d.loan_number || "Préstamo"}
                        </Badge>
                        <Badge variant="secondary" className="text-[10px]">
                          Entrega
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Se suma al neto a pagar; no cuenta como ingreso en el bruto.
                      </p>
                    </div>
                    <span className="shrink-0 font-medium text-green-600">+{formatCurrency(d.amount)}</span>
                  </div>
                ))}
                {loanDetailEntry.loanItems.map((item) => (
                  <div
                    key={item.loan_id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border p-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className="text-xs">
                          {item.loan_number || "Préstamo"}
                        </Badge>
                        <Badge variant="secondary" className="text-[10px]">
                          Pago {item.payment_number}/{item.number_of_payments}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Saldo restante: {formatCurrency(item.remaining_balance)}
                      </p>
                    </div>
                    <span className="shrink-0 font-medium text-red-600">-{formatCurrency(item.amount)}</span>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between border-t pt-3 font-bold">
                <span>Total a descontar</span>
                <span className="text-red-600">-{formatCurrency(loanDetailEntry.loanDeductions)}</span>
              </div>
              {loanDisbursementsOf(loanDetailEntry) > 0 && (
                <div className="flex items-center justify-between font-bold">
                  <span>Total entregado</span>
                  <span className="text-green-600">+{formatCurrency(loanDisbursementsOf(loanDetailEntry))}</span>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setLoanDetailEntry(null)}>
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Config Dialog */}
      <Dialog open={showConfigDialog} onOpenChange={setShowConfigDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Configurar Impuestos y Deducciones</DialogTitle>
            <DialogDescription>
              Define las tasas de impuestos y deducciones generales para este periodo de nómina
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="taxRate">Impuesto General (%)</Label>
                <Input
                  id="taxRate"
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={payrollConfig.taxRate}
                  onChange={(e) => setPayrollConfig({
                    ...payrollConfig,
                    taxRate: parseFloat(e.target.value) || 0
                  })}
                />
                <p className="text-xs text-muted-foreground">Tasa de impuesto base</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="imssRate">IMSS (%)</Label>
                <Input
                  id="imssRate"
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={payrollConfig.imssRate}
                  onChange={(e) => setPayrollConfig({
                    ...payrollConfig,
                    imssRate: parseFloat(e.target.value) || 0
                  })}
                />
                <p className="text-xs text-muted-foreground">Seguro Social</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="isrRate">ISR (%)</Label>
                <Input
                  id="isrRate"
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={payrollConfig.isrRate}
                  onChange={(e) => setPayrollConfig({
                    ...payrollConfig,
                    isrRate: parseFloat(e.target.value) || 0
                  })}
                />
                <p className="text-xs text-muted-foreground">Impuesto Sobre la Renta</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="otherDeductions">Otras Deducciones Fijas ($)</Label>
                <Input
                  id="otherDeductions"
                  type="number"
                  min="0"
                  step="0.01"
                  value={payrollConfig.otherDeductions}
                  onChange={(e) => setPayrollConfig({
                    ...payrollConfig,
                    otherDeductions: parseFloat(e.target.value) || 0
                  })}
                />
                <p className="text-xs text-muted-foreground">Monto fijo por empleado</p>
              </div>
            </div>
            <div className="pt-4 border-t">
              <div className="flex justify-between items-center">
                <span className="font-medium">Total de Impuestos:</span>
                <Badge variant="secondary" className="text-lg">
                  {payrollConfig.taxRate + payrollConfig.imssRate + payrollConfig.isrRate}%
                </Badge>
              </div>
              <p className="text-sm text-muted-foreground mt-2">
                Este porcentaje se aplicará sobre el salario bruto de cada empleado
              </p>
            </div>
            {period?.tax_config && !sameTaxConfig(normalizeTaxConfig(period.tax_config), payrollConfig) && (
              <div className="space-y-2">
                <Label htmlFor="configReason">Motivo del cambio *</Label>
                <Textarea
                  id="configReason"
                  value={configReason}
                  onChange={(e) => setConfigReason(e.target.value)}
                  placeholder="Ej: Finanzas confirmó que esta quincena no lleva retención"
                  rows={2}
                />
                <p className="text-xs text-muted-foreground">
                  Queda en la bitácora de cambios junto con tu correo y las tasas anteriores.
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowConfigDialog(false)} disabled={savingConfig}>
              Cancelar
            </Button>
            <Button onClick={handleSaveConfig} disabled={savingConfig}>
              {savingConfig ? <Spinner className="mr-2 h-4 w-4" /> : <Save className="mr-2 h-4 w-4" />}
              Guardar Configuración
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
