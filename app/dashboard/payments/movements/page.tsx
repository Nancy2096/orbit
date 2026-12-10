"use client"

import { useEffect, useState, useCallback, Suspense } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { createClient } from "@/lib/supabase/client"
import { usePermissions } from "@/components/dashboard/permissions-provider"
import { ColumnVisibilityMenu, DataTable, useColumnVisibility, type DataTableColumn } from "@/components/data-table"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE, MAX_RECORD_DATE } from "@/lib/date-limits"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ArrowLeft,
  ArrowUpRight,
  ArrowDownRight,
  Plus,
  Landmark,
  Trash2,
  Download,
  FileSpreadsheet,
  FileCode,
  ArrowLeftRight,
  Undo2,
} from "lucide-react"
import { toast } from "sonner"
import { PayrollMovementDialog, type PayrollMovementTarget } from "@/components/finance/payroll-movement-dialog"
import { BankTransferDialog, VoidBankTransferDialog } from "@/components/finance/bank-transfer-dialog"
import * as XLSX from "xlsx"

const SOURCE_LABELS: Record<Movement["source"], string> = {
  bank: "Movimiento bancario",
  payment: "Cobro de factura",
  equity: "Capital",
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function downloadBlob(content: BlobPart, mime: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

interface BankAccountLite {
  id: string
  bank_name: string
  account_name: string | null
  agency_id: string | null
  is_primary: boolean
  initial_balance: number
  currency: { code: string; symbol: string } | null
  agency: { id: string; name: string } | null
}

interface MovementOrigin {
  kind: string
  label: string
  href: string | null
  missing: boolean
  agencyName?: string | null
  detail?: string | null
  secondaryLabel?: string | null
  secondaryHref?: string | null
}

function originText(origin: MovementOrigin | null | undefined) {
  if (!origin) return "Manual"
  const base = [origin.kind, origin.label, origin.agencyName].filter(Boolean).join(" · ")
  return origin.missing ? `Origen eliminado: ${base}` : base
}

function OriginCell({ origin }: { origin: MovementOrigin | null | undefined }) {
  if (!origin) return <span className="text-muted-foreground">Manual</span>
  if (origin.missing) {
    return (
      <div className="flex min-w-0 flex-col">
        <span className="font-medium text-red-600">Origen eliminado</span>
        <span className="truncate text-xs text-muted-foreground">
          {origin.kind} {origin.label}
        </span>
      </div>
    )
  }
  const main = (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate">{origin.label}</span>
      {origin.agencyName ? (
        <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[11px] font-normal">
          {origin.agencyName}
        </Badge>
      ) : null}
    </span>
  )
  return (
    <div className="flex min-w-0 flex-col">
      <span className="text-xs text-muted-foreground">{origin.kind}</span>
      {origin.href ? (
        <Link href={origin.href} className="min-w-0 font-medium text-primary underline-offset-4 hover:underline">
          {main}
        </Link>
      ) : (
        main
      )}
      {origin.detail ? <span className="truncate text-xs text-muted-foreground">{origin.detail}</span> : null}
      {origin.secondaryLabel && origin.secondaryHref ? (
        <Link
          href={origin.secondaryHref}
          className="truncate text-xs text-primary underline-offset-4 hover:underline"
        >
          {origin.secondaryLabel}
        </Link>
      ) : null}
    </div>
  )
}

interface Movement {
  origin?: MovementOrigin | null
  id: string
  bank_account_id: string
  movement_type: "ingreso" | "salida"
  category: string
  amount: number
  description: string | null
  reference: string | null
  movement_date: string
  source: "bank" | "payment" | "equity"
  deletable: boolean
  payrollPeriodId?: string | null
  agencyName?: string | null
  transferId?: string | null
}

const CATEGORY_LABELS: Record<string, string> = {
  nomina: "Nómina",
  gasto: "Gasto",
  manual: "Manual",
  transferencia: "Transferencia",
  traspaso: "Traspaso",
  comision_bancaria: "Comisión bancaria",
  cobro: "Cobro de factura",
  capital: "Capital",
  otro: "Otro",
}

// Rango del mes en curso (primer y último día), en formato YYYY-MM-DD usando la
// fecha local para evitar desfases por zona horaria.
function getMonthRange() {
  const now = new Date()
  const first = new Date(now.getFullYear(), now.getMonth(), 1)
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0)
  const toStr = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  return { from: toStr(first), to: toStr(last) }
}

function MovementsContent() {
  const supabase = createClient()
  const searchParams = useSearchParams()
  const bankNameParam = searchParams.get("bank") || ""

  const { roleName, fullAccess } = usePermissions()
  // Solo Finanzas/Administración, Dirección General y Super Administrador pueden
  // registrar o eliminar movimientos manuales. (superadmin => fullAccess).
  const canManage =
    fullAccess || roleName === "finanzas" || roleName === "direccion_general"

  const [loading, setLoading] = useState(true)
  const [accounts, setAccounts] = useState<BankAccountLite[]>([])
  const [movements, setMovements] = useState<Movement[]>([])
  const [selectedAccountId, setSelectedAccountId] = useState<string>("all")
  const [dateFrom, setDateFrom] = useState<string>(() => getMonthRange().from)
  const [dateTo, setDateTo] = useState<string>(() => getMonthRange().to)
  const [onlyMissingOrigin, setOnlyMissingOrigin] = useState(false)
  const [showDialog, setShowDialog] = useState(false)
  const [payrollTarget, setPayrollTarget] = useState<PayrollMovementTarget | null>(null)
  const [showTransfer, setShowTransfer] = useState(false)
  const [voidTransferId, setVoidTransferId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({
    bank_account_id: "",
    movement_type: "salida" as "ingreso" | "salida",
    category: "manual",
    amount: "",
    description: "",
    reference: "",
    movement_date: new Date().toISOString().split("T")[0],
  })

  const load = useCallback(async () => {
    setLoading(true)

    let accQuery = supabase
      .from("bank_accounts")
      .select(`
        id, bank_name, account_name, agency_id, is_primary, initial_balance,
        currency:currencies(code, symbol),
        agency:agencies(id, name)
      `)
      .eq("is_active", true)
      .order("bank_name")

    if (bankNameParam) {
      accQuery = accQuery.ilike("bank_name", bankNameParam)
    }

    const { data: accData, error: accError } = await accQuery
    if (accError) {
      console.error("Error cargando cuentas:", accError)
      setLoading(false)
      return
    }

    const normalized: BankAccountLite[] = (accData || []).map((a: Record<string, unknown>) => ({
      ...(a as unknown as BankAccountLite),
      currency: Array.isArray(a.currency) ? (a.currency[0] as BankAccountLite["currency"]) : (a.currency as BankAccountLite["currency"]),
      agency: Array.isArray(a.agency) ? (a.agency[0] as BankAccountLite["agency"]) : (a.agency as BankAccountLite["agency"]),
    }))
    setAccounts(normalized)

    const accountIds = normalized.map((a) => a.id)
    if (accountIds.length === 0) {
      setMovements([])
      setLoading(false)
      return
    }

    // Cada banco debe reflejar TODAS sus entradas y salidas. Estas viven en tres
    // tablas distintas, así que las combinamos aquí:
    //  - bank_movements: movimientos manuales y salidas de nómina
    //  - payments (cobrados): entradas de dinero por cobro de facturas
    //  - equity_transactions: aportaciones (entrada) y retiros (salida) de capital
    const [bmRes, payRes, eqRes] = await Promise.all([
      supabase.from("bank_movements").select("*").in("bank_account_id", accountIds),
      supabase
        .from("payments")
        .select(
          "id, bank_account_id, amount, payment_date, reference_number, payment_number, notes, invoice_id, invoice:invoices(id, invoice_number), agency:agencies(name)",
        )
        .eq("status", "completed")
        .in("bank_account_id", accountIds),
      supabase
        .from("equity_transactions")
        .select("id, bank_account_id, amount, transaction_date, transaction_type, description, reference_document")
        .in("bank_account_id", accountIds),
    ])

    if (bmRes.error) console.error("Error cargando movimientos:", bmRes.error)
    if (payRes.error) console.error("Error cargando cobros:", payRes.error)
    if (eqRes.error) console.error("Error cargando capital:", eqRes.error)

    const rawBank = (bmRes.data as Record<string, unknown>[]) || []
    const sourceIdsOf = (type: string) => [
      ...new Set(
        rawBank.filter((m) => m.source_type === type && m.source_id).map((m) => m.source_id as string),
      ),
    ]
    // A null result means the lookup failed, so the origin is unknown rather than deleted.
    const fetchByIds = async (table: string, columns: string, ids: string[]) => {
      const rows: Record<string, unknown>[] = []
      for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await supabase.from(table).select(columns).in("id", ids.slice(i, i + 100))
        if (error) {
          console.error(`Error verificando origen en ${table}:`, error)
          return null
        }
        rows.push(...((data as unknown as Record<string, unknown>[]) || []))
      }
      return rows
    }
    const transferAccount = (fk: string) => `bank_accounts!bank_transfers_${fk}_fkey(bank_name, agency:agencies(name))`
    const [expenseRows, payrollRows, transferRows] = await Promise.all([
      fetchByIds("expenses", "id, expense_number, third_party_payment_id, agency:agencies(name)", sourceIdsOf("expense")),
      fetchByIds("payroll_periods", "id, period_name", sourceIdsOf("payroll_period")),
      fetchByIds(
        "bank_transfers",
        `id, is_inter_agency, from_account_id, from_account:${transferAccount("from_account_id")}, to_account:${transferAccount("to_account_id")}`,
        sourceIdsOf("bank_transfer"),
      ),
    ])
    const transferById = transferRows ? new Map(transferRows.map((t) => [t.id as string, t])) : null
    const pctIds = [
      ...new Set((expenseRows || []).map((e) => e.third_party_payment_id as string | null).filter(Boolean)),
    ] as string[]
    const pctRows = await fetchByIds("third_party_payments", "id, payment_number", pctIds)
    const expenseById = expenseRows ? new Map(expenseRows.map((e) => [e.id as string, e])) : null
    const payrollById = payrollRows ? new Map(payrollRows.map((p) => [p.id as string, p])) : null
    const pctById = new Map((pctRows || []).map((p) => [p.id as string, p.payment_number as string]))

    const bankOrigin = (m: Record<string, unknown>): MovementOrigin | null => {
      const sourceType = m.source_type as string | null
      const sourceId = m.source_id as string | null
      const fallbackRef = (m.reference as string) || (m.description as string) || null
      if (sourceType === "expense" && sourceId) {
        if (!expenseById) return { kind: "Gasto", label: fallbackRef || "Gasto", href: null, missing: false }
        const expense = expenseById.get(sourceId)
        if (!expense) return { kind: "Gasto", label: fallbackRef || sourceId, href: null, missing: true }
        const agency = Array.isArray(expense.agency) ? expense.agency[0] : expense.agency
        const pctId = expense.third_party_payment_id as string | null
        return {
          kind: "Gasto",
          label: expense.expense_number as string,
          href: `/dashboard/expenses/${sourceId}`,
          missing: false,
          agencyName: (agency as { name?: string } | null)?.name ?? null,
          secondaryLabel: pctId ? pctById.get(pctId) || "Pago por cuenta de cliente" : null,
          secondaryHref: pctId ? "/dashboard/invoices/third-party" : null,
        }
      }
      if (sourceType === "payroll_period" && sourceId) {
        if (!payrollById) return { kind: "Nómina", label: fallbackRef || "Nómina", href: null, missing: false }
        const period = payrollById.get(sourceId)
        if (!period) return { kind: "Nómina", label: fallbackRef || sourceId, href: null, missing: true }
        return {
          kind: "Nómina",
          label: (period.period_name as string) || "Periodo de nómina",
          href: `/dashboard/hr/payroll/${sourceId}`,
          missing: false,
        }
      }
      if (sourceType === "bank_transfer" && sourceId) {
        const transfer = transferById?.get(sourceId)
        if (!transfer) return { kind: "Traspaso", label: fallbackRef || "Traspaso", href: null, missing: false }
        const isOrigin = transfer.from_account_id === m.bank_account_id
        const rawOther = isOrigin ? transfer.to_account : transfer.from_account
        const other = (Array.isArray(rawOther) ? rawOther[0] : rawOther) as
          | { bank_name?: string; agency?: { name?: string } | { name?: string }[] | null }
          | null
        const otherAgency = Array.isArray(other?.agency) ? other?.agency[0] : other?.agency
        return {
          kind: transfer.is_inter_agency ? "Traspaso entre agencias" : "Traspaso",
          label: `${isOrigin ? "Hacia" : "Desde"} ${other?.bank_name?.trim() || "otra cuenta"}`,
          href: null,
          missing: false,
          agencyName: otherAgency?.name ?? null,
          detail: m.category === "comision_bancaria" ? "Comisión bancaria del traspaso" : null,
        }
      }
      return null
    }

    const bankMovs: Movement[] = rawBank.map((m) => ({
      origin: bankOrigin(m),
      id: m.id as string,
      bank_account_id: m.bank_account_id as string,
      movement_type: m.movement_type as "ingreso" | "salida",
      category: m.category as string,
      amount: Number(m.amount),
      description: (m.description as string) ?? null,
      reference: (m.reference as string) ?? null,
      movement_date: m.movement_date as string,
      source: "bank",
      deletable:
        (m.category as string) !== "nomina" &&
        (m.source_type as string) !== "expense" &&
        (m.source_type as string) !== "bank_transfer",
      payrollPeriodId:
        (m.source_type as string) === "payroll_period" ? ((m.source_id as string) ?? null) : null,
      transferId: (m.source_type as string) === "bank_transfer" ? ((m.source_id as string) ?? null) : null,
    }))

    const paymentMovs: Movement[] = ((payRes.data as Record<string, unknown>[]) || []).map((p) => {
      const invoice = Array.isArray(p.invoice) ? p.invoice[0] : p.invoice
      const invoiceNumber = (invoice as { invoice_number?: string } | undefined)?.invoice_number
      const agency = Array.isArray(p.agency) ? p.agency[0] : p.agency
      const invoiceId = (invoice as { id?: string } | undefined)?.id
      const paymentLabel = (p.payment_number as string) || (p.reference_number as string) || "Abono"
      const origin: MovementOrigin = invoiceId
        ? {
            kind: "Factura",
            label: invoiceNumber || "Factura",
            href: `/dashboard/invoices/${invoiceId}`,
            missing: false,
            detail: `Abono ${paymentLabel}`,
          }
        : {
            kind: "Abono",
            label: paymentLabel,
            href: null,
            missing: Boolean(p.invoice_id),
          }
      return {
        origin,
        agencyName: (agency as { name?: string } | undefined)?.name ?? null,
        id: `pay-${p.id as string}`,
        bank_account_id: p.bank_account_id as string,
        movement_type: "ingreso",
        category: "cobro",
        amount: Number(p.amount),
        description: invoiceNumber
          ? `Cobro factura ${invoiceNumber}`
          : ((p.notes as string) || "Cobro recibido"),
        reference: (p.reference_number as string) || (p.payment_number as string) || null,
        movement_date: p.payment_date as string,
        source: "payment",
        deletable: false,
      }
    })

    const equityMovs: Movement[] = ((eqRes.data as Record<string, unknown>[]) || []).map((e) => {
      const type = e.transaction_type as string
      const isOut = type === "retiro" || type === "withdrawal" || type === "expense"
      return {
        origin: {
          kind: "Capital",
          label: isOut ? "Retiro de capital" : "Aportación de capital",
          href: `/dashboard/payments?capital=${e.bank_account_id as string}`,
          missing: false,
        },
        id: `eq-${e.id as string}`,
        bank_account_id: e.bank_account_id as string,
        movement_type: isOut ? "salida" : "ingreso",
        category: "capital",
        amount: Number(e.amount),
        description: (e.description as string) || (isOut ? "Retiro de capital" : "Aportación de capital"),
        reference: (e.reference_document as string) || null,
        movement_date: e.transaction_date as string,
        source: "equity",
        deletable: false,
      }
    })

    const all = [...bankMovs, ...paymentMovs, ...equityMovs].sort((a, b) =>
      a.movement_date === b.movement_date ? 0 : a.movement_date < b.movement_date ? 1 : -1,
    )
    setMovements(all)
    setLoading(false)
  }, [supabase, bankNameParam])

  useEffect(() => {
    load()
  }, [load])

  const openDialog = () => {
    setForm({
      bank_account_id: accounts[0]?.id || "",
      movement_type: "salida",
      category: "manual",
      amount: "",
      description: "",
      reference: "",
      movement_date: new Date().toISOString().split("T")[0],
    })
    setShowDialog(true)
  }

  const handleSave = async () => {
    if (!form.bank_account_id) {
      toast.error("Selecciona una cuenta bancaria")
      return
    }
    const amount = parseFloat(form.amount)
    if (!amount || amount <= 0) {
      toast.error("Ingresa un monto válido mayor a cero")
      return
    }

    setSaving(true)
    try {
      const response = await fetch("/api/bank-movements/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bank_account_id: form.bank_account_id,
          movement_type: form.movement_type,
          category: form.category,
          amount,
          description: form.description,
          reference: form.reference,
          movement_date: form.movement_date,
        }),
      })
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({ error: null }))
        toast.error(error || "Error al registrar el movimiento")
        return
      }
      toast.success("Movimiento registrado")
      setShowDialog(false)
      load()
    } catch (error) {
      console.error("Error guardando movimiento:", error)
      toast.error("Error al registrar el movimiento")
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (movement: Movement) => {
    if (movement.source === "payment") {
      toast.error("Los cobros se revierten desde la factura correspondiente en Facturas y Pagos.")
      return
    }
    if (movement.source === "equity") {
      toast.error("Los movimientos de capital se administran desde Capital / Aportaciones.")
      return
    }
    if (movement.category === "gasto") {
      toast.error("Las salidas por gastos se revierten desde el gasto en Finanzas > Gastos.")
      return
    }
    if (movement.category === "nomina") {
      toast.error("Los movimientos de nómina se revierten desde el periodo de nómina, no aquí.")
      return
    }
    if (!confirm("¿Eliminar este movimiento? El saldo del banco se ajustará.")) return

    const response = await fetch(`/api/bank-movements/manual/${movement.id}`, { method: "DELETE" })
    if (!response.ok) {
      const { error } = await response.json().catch(() => ({ error: null }))
      toast.error(error || "Error al eliminar el movimiento")
      return
    }
    toast.success("Movimiento eliminado")
    load()
  }

  const filteredMovements = movements.filter((m) => {
    if (selectedAccountId !== "all" && m.bank_account_id !== selectedAccountId) return false
    if (onlyMissingOrigin && !m.origin?.missing) return false
    if (dateFrom && m.movement_date < dateFrom) return false
    if (dateTo && m.movement_date > dateTo) return false
    return true
  })

  const missingOriginCount = movements.filter(
    (m) => m.origin?.missing && (selectedAccountId === "all" || m.bank_account_id === selectedAccountId),
  ).length

  const accountById = new Map(accounts.map((a) => [a.id, a]))
  const symbol = accounts[0]?.currency?.symbol || "$"

  const totalIngresos = filteredMovements
    .filter((m) => m.movement_type === "ingreso")
    .reduce((s, m) => s + Number(m.amount), 0)
  const totalSalidas = filteredMovements
    .filter((m) => m.movement_type === "salida")
    .reduce((s, m) => s + Number(m.amount), 0)

  const fmt = (n: number) =>
    n.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  const movementColumns: DataTableColumn<Movement>[] = [
    {
      key: "description",
      label: "Descripción",
      pinned: true,
      width: 240,
      fullText: (m) => m.description || (m.payrollPeriodId ? "Pago de nómina" : null),
      cell: (m) => {
        if (!m.payrollPeriodId) {
          return m.description || <span className="text-muted-foreground">—</span>
        }
        const acct = accountById.get(m.bank_account_id)
        return (
          <button
            type="button"
            className="max-w-full truncate text-left font-medium text-primary underline-offset-4 hover:underline"
            onClick={() =>
              setPayrollTarget({
                movementId: String(m.id),
                movementDate: m.movement_date ?? null,
                periodId: m.payrollPeriodId as string,
                bankName: acct?.bank_name || "",
                bankCurrencyCode: acct?.currency?.code || "MXN",
                movementAmount: Number(m.amount),
              })
            }
            title="Ver integración de la nómina"
          >
            {m.description || "Pago de nómina"}
          </button>
        )
      },
    },
    {
      key: "origin",
      label: "Origen",
      width: 210,
      fullText: (m) => originText(m.origin),
      cell: (m) => <OriginCell origin={m.origin} />,
    },
    {
      key: "date",
      label: "Fecha",
      width: 110,
      cell: (m) => new Date(m.movement_date + "T00:00:00").toLocaleDateString("es-MX"),
    },
    {
      key: "amount",
      label: "Monto",
      width: 140,
      align: "right",
      cell: (m) => {
        const isIngreso = m.movement_type === "ingreso"
        const acct = accountById.get(m.bank_account_id)
        return (
          <span className={`font-semibold tabular-nums ${isIngreso ? "text-emerald-600" : "text-red-600"}`}>
            {isIngreso ? "+" : "-"}
            {acct?.currency?.symbol || "$"}
            {fmt(Number(m.amount))}
          </span>
        )
      },
    },
    {
      key: "type",
      label: "Tipo",
      width: 110,
      cell: (m) => {
        const isIngreso = m.movement_type === "ingreso"
        return (
          <Badge
            variant="outline"
            className={
              isIngreso
                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                : "border-red-200 bg-red-50 text-red-700"
            }
          >
            {isIngreso ? <ArrowUpRight className="mr-1 h-3 w-3" /> : <ArrowDownRight className="mr-1 h-3 w-3" />}
            {isIngreso ? "Ingreso" : "Salida"}
          </Badge>
        )
      },
    },
    {
      key: "category",
      label: "Categoría",
      width: 130,
      cell: (m) => <Badge variant="secondary">{CATEGORY_LABELS[m.category] || m.category}</Badge>,
    },
    {
      key: "bank",
      label: "Banco / Cuenta",
      width: 180,
      fullText: (m) => {
        const acct = accountById.get(m.bank_account_id)
        return [acct?.bank_name, acct?.agency?.name].filter(Boolean).join(" · ")
      },
      cell: (m) => {
        const acct = accountById.get(m.bank_account_id)
        return (
          <div className="flex min-w-0 flex-col">
            <span className="truncate">{acct?.bank_name}</span>
            {acct?.agency?.name ? (
              <span className="truncate text-xs text-muted-foreground">{acct.agency.name}</span>
            ) : null}
          </div>
        )
      },
    },
    {
      key: "reference",
      label: "Referencia",
      width: 160,
      fullText: (m) =>
        selectedAccountId === "all" && m.source === "payment" && m.agencyName
          ? `${m.reference ?? ""} · ${m.agencyName}`
          : m.reference,
      cell: (m) => {
        if (!m.reference) return <span className="text-muted-foreground">—</span>
        if (selectedAccountId !== "all" || m.source !== "payment" || !m.agencyName) return m.reference
        return (
          <div className="flex min-w-0 flex-col">
            <span className="truncate">{m.reference}</span>
            <span className="truncate text-xs text-muted-foreground">{m.agencyName}</span>
          </div>
        )
      },
    },
  ]
  const movementVisibility = useColumnVisibility("bank-movements", movementColumns)

  const renderMovementActions = (m: Movement) =>
    m.transferId ? (
      <Button
        variant="ghost"
        size="icon"
        onClick={() => setVoidTransferId(m.transferId ?? null)}
        aria-label="Anular traspaso"
        title="Anular traspaso"
      >
        <Undo2 className="h-4 w-4 text-muted-foreground" />
      </Button>
    ) : m.deletable ? (
      <Button variant="ghost" size="icon" onClick={() => handleDelete(m)} aria-label="Eliminar movimiento">
        <Trash2 className="h-4 w-4 text-muted-foreground" />
      </Button>
    ) : null

  const bankTitle = bankNameParam || "Todos los bancos"

  const buildExportRows = () =>
    filteredMovements.map((m) => {
      const acct = accountById.get(m.bank_account_id)
      const isIngreso = m.movement_type === "ingreso"
      const amount = Number(m.amount)
      return {
        Fecha: m.movement_date,
        Tipo: isIngreso ? "Ingreso" : "Salida",
        Categoría: CATEGORY_LABELS[m.category] || m.category,
        Origen: SOURCE_LABELS[m.source],
        "Registro de origen": originText(m.origin),
        Banco: acct?.bank_name ?? "",
        Cuenta: acct?.account_name ?? "",
        Agencia: acct?.agency?.name ?? "",
        Moneda: acct?.currency?.code ?? "",
        Descripción: m.description ?? "",
        Referencia: m.reference ?? "",
        Ingreso: isIngreso ? amount : 0,
        Salida: isIngreso ? 0 : amount,
        "Monto neto": isIngreso ? amount : -amount,
      }
    })

  const exportFileBase = () => {
    const scope = (bankNameParam || "Todos_los_bancos").replace(/[^\p{L}\p{N}_-]+/gu, "_")
    const range = dateFrom || dateTo ? `_${dateFrom || "inicio"}_a_${dateTo || "hoy"}` : "_historico"
    return `Movimientos_${scope}${range}`
  }

  const selectedAccountLabel =
    selectedAccountId === "all"
      ? "Todas las cuentas"
      : (() => {
          const a = accountById.get(selectedAccountId)
          return a ? `${a.bank_name}${a.agency?.name ? ` · ${a.agency.name}` : ""}` : ""
        })()

  const handleExportExcel = () => {
    const rows = buildExportRows()
    if (rows.length === 0) {
      toast.error("No hay movimientos para exportar con los filtros actuales")
      return
    }
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), "Movimientos")
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.json_to_sheet([
        { Concepto: "Banco", Valor: bankTitle },
        { Concepto: "Cuenta", Valor: selectedAccountLabel },
        { Concepto: "Desde", Valor: dateFrom || "Sin límite" },
        { Concepto: "Hasta", Valor: dateTo || "Sin límite" },
        { Concepto: "Número de movimientos", Valor: rows.length },
        { Concepto: "Total ingresos", Valor: totalIngresos },
        { Concepto: "Total salidas", Valor: totalSalidas },
        { Concepto: "Neto", Valor: totalIngresos - totalSalidas },
      ]),
      "Resumen",
    )
    XLSX.writeFile(workbook, `${exportFileBase()}.xlsx`)
    toast.success(`${rows.length} movimientos exportados a Excel`)
  }

  const handleExportXml = () => {
    const rows = buildExportRows()
    if (rows.length === 0) {
      toast.error("No hay movimientos para exportar con los filtros actuales")
      return
    }
    const tags: Record<string, string> = {
      Fecha: "fecha",
      Tipo: "tipo",
      Categoría: "categoria",
      Origen: "origen",
      Banco: "banco",
      Cuenta: "cuenta",
      Agencia: "agencia",
      Moneda: "moneda",
      Descripción: "descripcion",
      Referencia: "referencia",
      Ingreso: "ingreso",
      Salida: "salida",
      "Monto neto": "monto_neto",
    }
    const attr = (v: string) => escapeXml(v)
    const body = rows
      .map((row) => {
        const fields = Object.entries(row)
          .map(([key, value]) => {
            const tag = tags[key]
            const text = typeof value === "number" ? value.toFixed(2) : escapeXml(value)
            return `    <${tag}>${text}</${tag}>`
          })
          .join("\n")
        return `  <movimiento>\n${fields}\n  </movimiento>`
      })
      .join("\n")
    const xml = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<movimientos banco="${attr(bankTitle)}" cuenta="${attr(selectedAccountLabel)}" desde="${attr(dateFrom)}" hasta="${attr(dateTo)}" total="${rows.length}" total_ingresos="${totalIngresos.toFixed(2)}" total_salidas="${totalSalidas.toFixed(2)}" neto="${(totalIngresos - totalSalidas).toFixed(2)}">`,
      body,
      `</movimientos>`,
    ].join("\n")
    downloadBlob(xml, "application/xml;charset=utf-8", `${exportFileBase()}.xml`)
    toast.success(`${rows.length} movimientos exportados a XML`)
  }

  return (
    <div className="flex flex-col gap-6 p-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" asChild>
          <Link href="/dashboard/payments">
            <ArrowLeft className="h-4 w-4" />
            Bancos
          </Link>
        </Button>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Landmark className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Movimientos · {bankTitle}</h1>
            <p className="text-sm text-muted-foreground">
              Ingresos y salidas de dinero de cada banco, con detalle.
            </p>
          </div>
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setShowTransfer(true)}>
              <ArrowLeftRight className="h-4 w-4" />
              Traspaso entre cuentas
            </Button>
            <Button onClick={openDialog}>
              <Plus className="h-4 w-4" />
              Registrar movimiento
            </Button>
          </div>
        )}
      </div>

      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 py-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="date_from">Desde</Label>
            <Input
              id="date_from"
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="w-40"
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="date_to">Hasta</Label>
            <Input
              id="date_to"
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-40"
            />
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const r = getMonthRange()
                setDateFrom(r.from)
                setDateTo(r.to)
              }}
            >
              Mes actual
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDateFrom("")
                setDateTo("")
              }}
            >
              Todo
            </Button>
          </div>
          <div className="flex items-center gap-2 pb-2">
            <Checkbox
              id="only_missing_origin"
              checked={onlyMissingOrigin}
              onCheckedChange={(checked) => {
                const enabled = checked === true
                setOnlyMissingOrigin(enabled)
                if (enabled) {
                  setDateFrom("")
                  setDateTo("")
                }
              }}
            />
            <Label htmlFor="only_missing_origin" className="font-normal">
              Solo movimientos con origen eliminado
              <span className={missingOriginCount > 0 ? "ml-1 font-medium text-red-600" : "ml-1 text-muted-foreground"}>
                ({missingOriginCount})
              </span>
            </Label>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" disabled={loading || filteredMovements.length === 0}>
                <Download className="h-4 w-4" />
                Descargar
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                {filteredMovements.length} movimientos visibles
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={handleExportExcel}>
                <FileSpreadsheet className="h-4 w-4" />
                Excel (.xlsx)
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={handleExportXml}>
                <FileCode className="h-4 w-4" />
                XML (.xml)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {accounts.length > 1 && (
            <div className="ml-auto flex flex-col gap-2">
              <Label>Cuenta</Label>
              <Select value={selectedAccountId} onValueChange={setSelectedAccountId}>
                <SelectTrigger className="w-64">
                  <SelectValue placeholder="Filtrar por cuenta" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas las cuentas</SelectItem>
                  {accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.bank_name}
                      {a.agency?.name ? ` · ${a.agency.name}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-2">
              <ArrowUpRight className="h-4 w-4 text-emerald-600" />
              Ingresos
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold text-emerald-600">
              {symbol}
              {fmt(totalIngresos)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-2">
              <ArrowDownRight className="h-4 w-4 text-red-600" />
              Salidas
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold text-red-600">
              {symbol}
              {fmt(totalSalidas)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Neto de movimientos</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold">
              {symbol}
              {fmt(totalIngresos - totalSalidas)}
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
          <CardTitle className="text-base">Detalle de movimientos</CardTitle>
          <ColumnVisibilityMenu visibility={movementVisibility} />
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : filteredMovements.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              No hay movimientos en el rango de fechas seleccionado. Ajusta las fechas o usa
              &quot;Todo&quot; para ver el historial completo.
            </p>
          ) : (
            <DataTable
              ariaLabel="Detalle de movimientos"
              rows={filteredMovements}
              columns={movementVisibility.visibleColumns}
              getRowKey={(m) => m.id}
              renderActions={canManage ? renderMovementActions : undefined}
              widthsStorageKey="bank-movements-column-widths"
              mobileFieldKeys={["date", "amount", "type", "bank"]}
            />
          )}
        </CardContent>
      </Card>

      <Dialog open={showDialog} onOpenChange={setShowDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Registrar movimiento</DialogTitle>
            <DialogDescription>
              Registra un ingreso o una salida de dinero en una cuenta bancaria.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>Cuenta bancaria</Label>
              <Select
                value={form.bank_account_id}
                onValueChange={(v) => setForm({ ...form, bank_account_id: v })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Selecciona la cuenta" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.bank_name}
                      {a.agency?.name ? ` · ${a.agency.name}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label>Tipo</Label>
                <Select
                  value={form.movement_type}
                  onValueChange={(v) => setForm({ ...form, movement_type: v as "ingreso" | "salida" })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ingreso">Ingreso</SelectItem>
                    <SelectItem value="salida">Salida</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label>Categoría</Label>
                <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="manual">Manual</SelectItem>
                    <SelectItem value="transferencia">Transferencia</SelectItem>
                    <SelectItem value="otro">Otro</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="amount">Monto</Label>
                <Input
                  id="amount"
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  placeholder="0.00"
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="movement_date">Fecha</Label>
                <Input
                  id="movement_date"
                  type="date"
                  min={MIN_RECORD_DATE}
                  max={MAX_RECORD_DATE}
                  value={form.movement_date}
                  onChange={(e) => setForm({ ...form, movement_date: e.target.value })}
                />
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="reference">Referencia</Label>
              <Input
                id="reference"
                value={form.reference}
                onChange={(e) => setForm({ ...form, reference: e.target.value })}
                placeholder="No. de transferencia, folio, etc."
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="description">Descripción</Label>
              <Textarea
                id="description"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Detalle del movimiento"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDialog(false)} disabled={saving}>
              Cancelar
            </Button>
            <Button onClick={handleSave} disabled={saving}>
              {saving ? <Spinner className="h-4 w-4" /> : "Guardar movimiento"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PayrollMovementDialog
        target={payrollTarget}
        onOpenChange={(open) => {
          if (!open) setPayrollTarget(null)
        }}
      />

      <BankTransferDialog open={showTransfer} onOpenChange={setShowTransfer} onSaved={load} />
      <VoidBankTransferDialog
        transferId={voidTransferId}
        onOpenChange={(open) => {
          if (!open) setVoidTransferId(null)
        }}
        onVoided={load}
      />
    </div>
  )
}

export default function BankMovementsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      }
    >
      <MovementsContent />
    </Suspense>
  )
}
