"use client"

import { useEffect, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import Link from "next/link"
import { toast } from "sonner"
import { createClient } from "@/lib/supabase/client"
import { usePermissions } from "@/components/dashboard/permissions-provider"
import { FinanceHistory, refreshFinanceHistory } from "@/components/finance/finance-history"
import { parseLocalDate } from "@/lib/utils"
import { getDocumentPalette } from "@/lib/document-colors"
import { InvoicePreviewDocument, InvoicePrintDocument } from "@/components/invoices/invoice-print-document"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableFooter,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Input } from "@/components/ui/input"
import {
  MIN_RECORD_DATE,
  MAX_RECORD_DATE,
  HISTORICAL_MIN_DATE,
  HISTORICAL_MAX_DATE,
  canManageHistorical,
  preOrbitLastDate,
} from "@/lib/date-limits"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { 
  ArrowLeft, 
  MoreVertical, 
  Send, 
  CreditCard, 
  FileText,
  XCircle,
  Pencil,
  Building2,
  Calendar,
  Clock,
  DollarSign,
  CheckCircle,
  AlertCircle,
  Printer,
  Eye,
  Trash2,
  Copy,
  History,
  Undo2,
} from "lucide-react"

interface InvoiceItem {
  id: string
  description: string
  quantity: number
  unit_price: number
  discount_percentage: number
  tax_rate: number
  subtotal: number
  tax_amount: number
  total: number
  service: { id: string; name: string } | null
}

interface Payment {
  id: string
  payment_number: string
  payment_date: string
  amount: number
  payment_method: string
  reference_number: string | null
  status: string
  bank_account_id: string | null
  is_historical?: boolean
  pre_orbit_bank_account_id?: string | null
  pre_orbit_marked_at?: string | null
}

interface BankAccountOption {
  id: string
  bank_name: string
  account_number: string
  initial_balance_date: string | null
}

interface PaymentCommission {
  id: string
  status: string
  commission_amount: number
  auto_generated: boolean
}

interface AgencyBranding {
  primary_color: string
  secondary_color: string
  accent_color: string
  text_color: string
  background_color: string
  font_family: string
  tagline: string
}

interface Invoice {
  id: string
  invoice_number: string
  invoice_type: string
  status: string
  issue_date: string
  due_date: string | null
  subtotal: number
  tax_amount: number
  tax_rate: number
  discount_amount: number
  total_amount: number
  paid_amount: number
  balance_due: number
  exchange_rate: number
  bank_account_id: string | null
  is_historical?: boolean
  sat_folio?: string | null
  payment_terms: number
  cfdi_use: string | null
  payment_method: string | null
  notes: string | null
  internal_notes: string | null
  created_at: string
  client: { id: string; company_name: string; rfc: string | null; email: string | null; address: string | null } | null
  account: { id: string; name: string; notes?: string | null } | null
  agency: { 
    id: string
    name: string
    legal_name: string | null
    tax_id: string | null
    address: string | null
    phone: string | null
    email: string | null
    website: string | null
    logo_url: string | null
    settings: { branding?: AgencyBranding } | null
  } | null
  currency: { id: string; code: string; symbol: string } | null
  project: { id: string; name: string; notes?: string | null } | null
}

function getSourceNotes(invoice: Pick<Invoice, "account" | "project">): string | null {
  return invoice.project?.notes?.trim() || invoice.account?.notes?.trim() || null
}

const statusConfig: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: React.ComponentType<{ className?: string }> }> = {
  draft: { label: "Borrador", variant: "secondary", icon: FileText },
  validated: { label: "Validado", variant: "outline", icon: CheckCircle },
  pending: { label: "Por Cobrar", variant: "default", icon: Clock },
  sent: { label: "Enviada", variant: "outline", icon: Send },
  paid: { label: "Pagado", variant: "default", icon: CheckCircle },
  partial: { label: "Pago Parcial", variant: "outline", icon: DollarSign },
  overdue: { label: "Vencido", variant: "destructive", icon: AlertCircle },
  cancelled: { label: "Cancelado", variant: "secondary", icon: XCircle },
}

const paymentMethods: Record<string, string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  check: "Cheque",
  credit_card: "Tarjeta de Crédito",
  debit_card: "Tarjeta de Débito",
  paypal: "PayPal",
  other: "Otro",
}

export default function InvoiceDetailPage() {
  const params = useParams()
  const router = useRouter()
  const id = params.id as string
  const supabase = createClient()
  const { roleName } = usePermissions()
  // La base (trigger payments_00_delete_guard) rechaza el borrado para los demás roles.
  const canDeletePayments = roleName === "superadmin" || roleName === "finanzas"
  const [isPreOrbit, setIsPreOrbit] = useState(false)

  const [invoice, setInvoice] = useState<Invoice | null>(null)
  const [items, setItems] = useState<InvoiceItem[]>([])
  const [payments, setPayments] = useState<Payment[]>([])
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(false)
  const [showPaymentDialog, setShowPaymentDialog] = useState(false)
  const [showStatusDialog, setShowStatusDialog] = useState(false)
  const [showPrintPreview, setShowPrintPreview] = useState(false)
  const [bankAccounts, setBankAccounts] = useState<BankAccountOption[]>([])
  const [preOrbitAccountId, setPreOrbitAccountId] = useState("")
  const [preOrbitAction, setPreOrbitAction] = useState<{ payment: Payment; mode: "mark" | "revert" } | null>(null)
  const [preOrbitReason, setPreOrbitReason] = useState("")
  const [preOrbitSaving, setPreOrbitSaving] = useState(false)
  const [paymentToDelete, setPaymentToDelete] = useState<Payment | null>(null)
  const [deleteCommissions, setDeleteCommissions] = useState<PaymentCommission[] | null>(null)
  const [deletingPayment, setDeletingPayment] = useState(false)

  const [newPayment, setNewPayment] = useState({
    payment_date: new Date().toISOString().split("T")[0],
    amount: 0,
    payment_method: "transfer",
    reference_number: "",
    bank_account_id: "",
    notes: "",
  })
  // Facturas históricas: regla de antes. Facturas normales: con la cuenta donde entró el dinero,
  // si la fecha es hasta su saldo inicial (la base lo vuelve a validar en trg_01_payment_historical).
  const canRegisterPreOrbit = canManageHistorical(roleName)

  const accountById = (accountId: string | null | undefined) =>
    accountId ? bankAccounts.find((a) => a.id === accountId) : undefined

  const accountLabel = (accountId: string | null | undefined) => {
    const account = accountById(accountId)
    if (!account) return "su cuenta"
    return `${account.bank_name}${account.account_number ? ` ****${account.account_number.slice(-4)}` : ""}`
  }

  const canMarkPreOrbit = (payment: Payment) =>
    canManageHistorical(roleName) &&
    !payment.is_historical &&
    !!payment.bank_account_id &&
    payment.status === "completed" &&
    payment.payment_date <= preOrbitLastDate(accountById(payment.bank_account_id)?.initial_balance_date)

  const canRevertPreOrbit = (payment: Payment) =>
    canManageHistorical(roleName) && !!payment.is_historical && !!payment.pre_orbit_marked_at

  const openPreOrbitAction = (payment: Payment, mode: "mark" | "revert") => {
    setPreOrbitReason("")
    setPreOrbitAction({ payment, mode })
  }

  const submitPreOrbitAction = async () => {
    if (!preOrbitAction) return
    const reason = preOrbitReason.trim()
    if (reason.length < 5) {
      toast.error("Escribe el motivo (mínimo 5 caracteres)")
      return
    }
    setPreOrbitSaving(true)
    try {
      const res = await fetch(`/api/payments/${preOrbitAction.payment.id}/pre-orbit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: preOrbitAction.mode, reason }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(json.error || "No se pudo guardar el cambio")
        return
      }
      toast.success(
        preOrbitAction.mode === "mark"
          ? `Abono ${preOrbitAction.payment.payment_number} marcado como previo a Orbit`
          : `Abono ${preOrbitAction.payment.payment_number} vuelve a sumar en su banco`,
      )
      setPreOrbitAction(null)
      setPreOrbitReason("")
      fetchInvoice()
      fetchPayments()
    } finally {
      setPreOrbitSaving(false)
    }
  }

  useEffect(() => {
    fetchInvoice()
    fetchItems()
    fetchPayments()
  }, [id])

  const fetchInvoice = async () => {
    const { data, error } = await supabase
      .from("invoices")
      .select(`
        *,
        client:clients(id, company_name, billing_email, primary_contact_email, address, city, state, country, payment_terms, credit_limit),
        account:accounts(id, account_name, notes),
        agency:agencies(id, name, legal_name, tax_id, address, phone, email, website, logo_url, settings),
        currency:currencies(id, code, symbol),
        project:projects(id, name, notes)
      `)
      .eq("id", id)
      .single()

    if (error) {
      console.error("Error fetching invoice:", error)
      router.push("/dashboard/invoices")
    } else {
      setInvoice(data)
      // Initialize bank_account_id from invoice if exists
      if (data.bank_account_id) {
        setNewPayment(prev => ({ ...prev, bank_account_id: data.bank_account_id }))
      }
      // Fetch bank accounts for this agency
      if (data.agency_id) {
        const { data: accounts } = await supabase
          .from("bank_accounts")
          .select("id, bank_name, account_number, initial_balance_date")
          .eq("agency_id", data.agency_id)
          .eq("is_active", true)
        if (accounts) setBankAccounts(accounts)
      }
    }
    setLoading(false)
    refreshFinanceHistory("invoice", id)
  }

  const fetchItems = async () => {
    const { data } = await supabase
      .from("invoice_items")
      .select(`
        *,
        service:services(id, name)
      `)
      .eq("invoice_id", id)
      .order("sort_order")
    if (data) setItems(data)
  }

  const fetchPayments = async () => {
    const { data } = await supabase
      .from("payments")
      .select("*")
      .eq("invoice_id", id)
      .order("payment_date", { ascending: false })
    if (data) setPayments(data)
  }

  const openDeletePayment = async (payment: Payment) => {
    setPaymentToDelete(payment)
    setDeleteCommissions(null)
    const { data } = await supabase
      .from("commissions")
      .select("id, status, commission_amount, auto_generated")
      .eq("payment_id", payment.id)
    setDeleteCommissions(data || [])
  }

  // La base cancela/marca la comisión, recalcula la factura y deja el registro en el historial.
  const handleDeletePayment = async () => {
    if (!paymentToDelete || !canDeletePayments) return
    setDeletingPayment(true)
    const isLastPayment = payments.length === 1
    const { error } = await supabase.from("payments").delete().eq("id", paymentToDelete.id)
    if (error) {
      setDeletingPayment(false)
      toast.error("No se pudo borrar el abono: " + error.message)
      return
    }
    if (isLastPayment) {
      await supabase
        .from("invoices")
        .update({
          payment_date: null,
          payment_reference: null,
          payment_notes: null,
          payment_receipt_url: null,
          payment_method: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id)
    }
    setDeletingPayment(false)
    setPaymentToDelete(null)
    toast.success(`Abono ${paymentToDelete.payment_number} borrado`)
    fetchInvoice()
    fetchPayments()
  }

  const saveBankAccount = async (bankAccountId: string) => {
    setNewPayment(prev => ({ ...prev, bank_account_id: bankAccountId }))
    
    const { error } = await supabase
      .from("invoices")
      .update({ bank_account_id: bankAccountId, updated_at: new Date().toISOString() })
      .eq("id", id)

    if (error) {
      toast.error("Error al guardar la cuenta bancaria")
    } else {
      toast.success("Cuenta bancaria guardada")
      setInvoice(prev => prev ? { ...prev, bank_account_id: bankAccountId } : null)
    }
  }

  const updateInvoiceStatus = async (newStatus: string) => {
    setActionLoading(true)
    
    const updateData: Record<string, unknown> = { 
      status: newStatus, 
      updated_at: new Date().toISOString() 
    }
    
    // Include bank_account_id if selected
    if (newPayment.bank_account_id) {
      updateData.bank_account_id = newPayment.bank_account_id
    }
    
    // Al marcar como pagada, salda el pendiente y aplica el pago al banco.
    const bankForPayment = newPayment.bank_account_id || invoice?.bank_account_id || ""
    const outstanding = invoice ? Number(invoice.balance_due ?? invoice.total_amount) : 0
    const willRegisterPayment =
      newStatus === "paid" && invoice?.status !== "paid" && outstanding > 0

    // El abono por el saldo se guarda primero; la base recalcula pagado, saldo y estado.
    if (willRegisterPayment && invoice) {
      if (!bankForPayment) {
        toast.error("Selecciona la cuenta bancaria donde se recibió el pago")
        setActionLoading(false)
        return
      }
      const paymentNumber = await generatePaymentNumber()
      if (!paymentNumber) {
        setActionLoading(false)
        return
      }
      const { error: paymentError } = await supabase.from("payments").insert({
        agency_id: invoice.agency?.id,
        invoice_id: invoice.id,
        client_id: invoice.client?.id,
        payment_number: paymentNumber,
        payment_date: newPayment.payment_date,
        amount: outstanding,
        currency_id: invoice.currency?.id,
        exchange_rate: invoice.exchange_rate,
        payment_method: newPayment.payment_method,
        reference_number: newPayment.reference_number || null,
        bank_account_id: bankForPayment,
        status: "completed",
        notes: newPayment.notes || null,
      })
      if (paymentError) {
        toast.error("No se pudo registrar el pago: " + paymentError.message)
        setActionLoading(false)
        return
      }
    }

    const { error } = await supabase
      .from("invoices")
      .update(updateData)
      .eq("id", id)

    if (error) {
      toast.error("Error al actualizar el estado: " + error.message)
    } else {
      toast.success(willRegisterPayment ? "Pago registrado y factura pagada" : "Estado actualizado correctamente")
    }
    fetchInvoice()
    if (willRegisterPayment) fetchPayments()
    setActionLoading(false)
    setShowStatusDialog(false)
  }

  const generatePaymentNumber = async () => {
    const agencyId = invoice?.agency?.id
    if (!agencyId) {
      toast.error("La factura no tiene una agencia asociada")
      return null
    }
    const { data, error } = await supabase.rpc("next_payment_folio", { p_agency_id: agencyId })
    if (error || !data) {
      toast.error("No se pudo generar el folio del pago")
      return null
    }
    return data as string
  }

  const registerPayment = async () => {
    if (!invoice || newPayment.amount <= 0) return
    const balance = Number(invoice.balance_due ?? invoice.total_amount)
    if (newPayment.amount > balance + 0.005) {
      toast.error(`El abono no puede exceder el saldo pendiente (${formatCurrency(balance)})`)
      return
    }
    const preOrbit = isPreOrbit && canRegisterPreOrbit
    const preOrbitAccount = preOrbit ? accountById(preOrbitAccountId) : undefined
    if (preOrbit) {
      if (preOrbitAccount) {
        const last = preOrbitLastDate(preOrbitAccount.initial_balance_date)
        if (newPayment.payment_date < HISTORICAL_MIN_DATE || newPayment.payment_date > last) {
          toast.error(`Un pago previo a Orbit en esta cuenta debe tener fecha hasta el ${formatDate(last)} (su saldo inicial)`)
          return
        }
      } else if (invoice.is_historical) {
        if (!(newPayment.payment_date >= invoice.issue_date && newPayment.payment_date <= HISTORICAL_MAX_DATE)) {
          toast.error(
            `Sin cuenta, un pago previo a Orbit debe tener fecha entre la emisión (${formatDate(invoice.issue_date)}) y el 31/12/2025`,
          )
          return
        }
      } else {
        toast.error("Elige la cuenta donde entró el dinero para validar la fecha contra su saldo inicial")
        return
      }
    }
    setActionLoading(true)

    const paymentNumber = await generatePaymentNumber()
    if (!paymentNumber) {
      setActionLoading(false)
      return
    }
    // La base (trg_01_payment_historical) exige sin banco, rol de finanzas, fecha válida y nunca genera comisión.
    const { error: paymentError } = await supabase
      .from("payments")
      .insert({
        agency_id: invoice.agency?.id,
        invoice_id: invoice.id,
        client_id: invoice.client?.id,
        payment_number: paymentNumber,
        payment_date: newPayment.payment_date,
        amount: newPayment.amount,
        currency_id: invoice.currency?.id,
        exchange_rate: invoice.exchange_rate,
        payment_method: preOrbit ? "other" : newPayment.payment_method,
        reference_number: newPayment.reference_number || null,
        bank_account_id: preOrbit ? null : newPayment.bank_account_id || null,
        status: "completed",
        notes: newPayment.notes || null,
        ...(preOrbit
          ? { is_historical: true, pre_orbit_bank_account_id: preOrbitAccount?.id ?? null }
          : {}),
      })

    if (paymentError) {
      toast.error("No se pudo registrar el pago: " + paymentError.message)
      setActionLoading(false)
      return
    }

    // La base recalcula pagado, saldo y estado de la factura con sus abonos.
    toast.success(preOrbit ? "Pago previo a Orbit registrado" : "Pago registrado")
    setShowPaymentDialog(false)
    setIsPreOrbit(false)
    setPreOrbitAccountId("")
    setNewPayment({
      payment_date: new Date().toISOString().split("T")[0],
      amount: 0,
      payment_method: "transfer",
      reference_number: "",
      bank_account_id: "",
      notes: "",
    })
    fetchInvoice()
    fetchPayments()
    setActionLoading(false)
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Spinner className="h-8 w-8" />
      </div>
    )
  }

  if (!invoice) {
    return (
      <div className="text-center py-12">
        <p>Factura no encontrada</p>
        <Button asChild className="mt-4">
          <Link href="/dashboard/invoices">Volver a Facturas</Link>
        </Button>
      </div>
    )
  }

  const status = statusConfig[invoice.status] || statusConfig.draft
  const canRegisterPayment =
    ["pending", "sent", "partial", "overdue"].includes(invoice.status) && Number(invoice.balance_due) > 0
  const paymentsTotal = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0)
  const StatusIcon = status.icon

  const formatCurrency = (amount: number) => {
    const symbol = invoice.currency?.symbol || "$"
    return `${symbol}${Number(amount).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  }

  const formatDate = (dateString: string | null) => {
  if (!dateString) return "-"
  return parseLocalDate(dateString).toLocaleDateString("es-MX", { day: "2-digit", month: "long", year: "numeric" })
  }

  // Fecha con hora, usada para la fecha de alta en el sistema (auditoría).
  const formatDateTime = (dateString: string | null) => {
    if (!dateString) return "-"
    return new Date(dateString).toLocaleString("es-MX", {
      day: "2-digit",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
  }

  // Branding helpers
  const branding = invoice.agency?.settings?.branding || {
    primary_color: "#3B82F6",
    secondary_color: "#10B981",
    accent_color: "#F59E0B",
    text_color: "#1F2937",
    background_color: "#FFFFFF",
    font_family: "Inter",
    tagline: "",
  }

  const docPalette = getDocumentPalette(branding)

  const getLogoUrl = (logoUrl: string | null) => {
    if (!logoUrl) return null
    if (logoUrl.includes('.vercel-storage.com/')) {
      const pathname = logoUrl.split('.vercel-storage.com/')[1]
      return `/api/file?pathname=${encodeURIComponent(pathname)}`
    }
    if (logoUrl.startsWith('logos/') || logoUrl.startsWith('staff-photos/')) {
      return `/api/file?pathname=${encodeURIComponent(logoUrl)}`
    }
    return logoUrl
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" asChild>
            <Link href="/dashboard/invoices">
              <ArrowLeft className="h-4 w-4" />
            </Link>
          </Button>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-bold tracking-tight">{invoice.invoice_number}</h1>
              <Badge variant={status.variant} className="gap-1">
                <StatusIcon className="h-3 w-3" />
                {status.label}
              </Badge>
              {invoice.is_historical && <Badge variant="outline">Histórica</Badge>}
            </div>
            <p className="text-muted-foreground">{invoice.client?.company_name}</p>
            {invoice.is_historical && invoice.sat_folio && (
              <p className="text-sm text-muted-foreground font-mono">Folio SAT: {invoice.sat_folio}</p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {invoice.status === "draft" && (
            <Button onClick={() => updateInvoiceStatus("sent")} disabled={actionLoading}>
              <Send className="mr-2 h-4 w-4" />
              Marcar como Enviada
            </Button>
          )}
          {canRegisterPayment && (
            <Button onClick={() => {
              setNewPayment(prev => ({ ...prev, amount: Number(invoice.balance_due) }))
              setShowPaymentDialog(true)
            }}>
              <CreditCard className="mr-2 h-4 w-4" />
              Registrar Pago
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon">
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem asChild>
                <Link href={`/dashboard/invoices/${id}/edit`}>
                  <Pencil className="mr-2 h-4 w-4" />
                  Editar
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href={`/dashboard/invoices/new?clone=${id}`}>
                  <Copy className="mr-2 h-4 w-4" />
                  Clonar
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setShowPrintPreview(true)}>
                <Eye className="mr-2 h-4 w-4" />
                Vista Previa / Imprimir
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setShowStatusDialog(true)}>
                Cambiar Estado
              </DropdownMenuItem>
              {invoice.status !== "cancelled" && (
                <DropdownMenuItem
                  onClick={() => updateInvoiceStatus("cancelled")}
                  className="text-destructive"
                >
                  <XCircle className="mr-2 h-4 w-4" />
                  Cancelar Factura
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Main Content */}
        <div className="lg:col-span-2 space-y-6">
          {/* Client & Agency Info */}
          <div className="grid gap-6 md:grid-cols-2">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-medium text-muted-foreground">Facturar a</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div>
                  <div className="font-semibold">{invoice.client?.company_name}</div>
                  {invoice.client?.address && (
                    <div className="text-sm text-muted-foreground mt-1">
                      {invoice.client.address}
                      {invoice.client.city && `, ${invoice.client.city}`}
                      {invoice.client.state && `, ${invoice.client.state}`}
                      {invoice.client.country && `, ${invoice.client.country}`}
                    </div>
                  )}
                </div>
                <div className="border-t pt-3 space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Correo de Facturación:</span>
                    <span className="font-medium">{invoice.client?.billing_email || invoice.client?.primary_contact_email || "No especificado"}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Términos de Pago:</span>
                    <span className="font-medium">{invoice.client?.payment_terms ? `${invoice.client.payment_terms} días` : "No especificado"}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Límite de Crédito:</span>
                    <span className="font-medium">
                      {invoice.client?.credit_limit 
                        ? formatCurrency(invoice.client.credit_limit, invoice.currency?.code || "MXN")
                        : "Sin límite"}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-medium text-muted-foreground">De</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="font-semibold">{invoice.agency?.name}</div>
                {invoice.agency?.address && <div className="text-sm text-muted-foreground mt-2">{invoice.agency.address}</div>}
                {invoice.agency?.phone && <div className="text-sm text-muted-foreground">{invoice.agency.phone}</div>}
              </CardContent>
            </Card>
          </div>

          {/* Invoice Details */}
          <Card>
            <CardHeader>
              <CardTitle>Detalles de la Factura</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid gap-4 md:grid-cols-4 text-sm">
                <div>
                  <div className="text-muted-foreground">Fecha de Emisión</div>
                  <div className="font-medium flex items-center gap-1">
                    <Calendar className="h-4 w-4" />
                    {formatDate(invoice.issue_date)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">Fecha de Vencimiento</div>
                  <div className="font-medium flex items-center gap-1">
                    <Clock className="h-4 w-4" />
                    {formatDate(invoice.due_date)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">Términos de Pago</div>
                  <div className="font-medium">{invoice.payment_terms} días</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Moneda</div>
                  <div className="font-medium">{invoice.currency?.code || "MXN"}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Fecha de Alta en el Sistema</div>
                  <div className="font-medium flex items-center gap-1" title="Fecha en que se registró la factura en el sistema (no editable)">
                    <Clock className="h-4 w-4" />
                    {formatDateTime(invoice.created_at)}
                  </div>
                </div>
              </div>
              {(invoice.cfdi_use || invoice.payment_method) && (
                <div className="grid gap-4 md:grid-cols-4 text-sm mt-4 pt-4 border-t">
                  {invoice.cfdi_use && (
                    <div>
                      <div className="text-muted-foreground">Uso de CFDI</div>
                      <div className="font-medium">{invoice.cfdi_use}</div>
                    </div>
                  )}
                  {invoice.payment_method && (
                    <div>
                      <div className="text-muted-foreground">Método de Pago</div>
                      <div className="font-medium">{invoice.payment_method}</div>
                    </div>
                  )}
                  {invoice.account && (
                    <div>
                      <div className="text-muted-foreground">Cuenta</div>
                      <div className="font-medium">{invoice.account?.account_name}</div>
                    </div>
                  )}
                  {invoice.project && (
                    <div>
                      <div className="text-muted-foreground">Proyecto</div>
                      <div className="font-medium">{invoice.project.name}</div>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Items */}
          <Card>
            <CardHeader>
              <CardTitle>Partidas</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[40%]">Descripción</TableHead>
                    <TableHead className="text-right">Cant.</TableHead>
                    <TableHead className="text-right">P. Unitario</TableHead>
                    <TableHead className="text-right">Desc.</TableHead>
                    <TableHead className="text-right">Subtotal</TableHead>
                    <TableHead className="text-right">IVA</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="font-medium">{item.description}</div>
                        {item.service && (
                          <div className="text-sm text-muted-foreground">{item.service.name}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">{item.quantity}</TableCell>
                      <TableCell className="text-right">{formatCurrency(item.unit_price)}</TableCell>
                      <TableCell className="text-right">{item.discount_percentage}%</TableCell>
                      <TableCell className="text-right">{formatCurrency(item.subtotal)}</TableCell>
                      <TableCell className="text-right">{formatCurrency(item.tax_amount)}</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(item.total)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* Notes */}
          {(getSourceNotes(invoice) || invoice.notes || invoice.internal_notes) && (
            <Card>
              <CardHeader>
                <CardTitle>Notas</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {getSourceNotes(invoice) && (
                  <div>
                    <div className="text-sm font-medium text-muted-foreground mb-1">
                      Notas {invoice.project?.notes?.trim() ? "del proyecto" : "de la cuenta"}
                    </div>
                    <p className="text-sm whitespace-pre-line">{getSourceNotes(invoice)}</p>
                  </div>
                )}
                {invoice.notes && (
                  <div>
                    <div className="text-sm font-medium text-muted-foreground mb-1">Notas para el Cliente</div>
                    <p className="text-sm">{invoice.notes}</p>
                  </div>
                )}
                {invoice.internal_notes && (
                  <div>
                    <div className="text-sm font-medium text-muted-foreground mb-1">Notas Internas</div>
                    <p className="text-sm">{invoice.internal_notes}</p>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Payments History */}
          {payments.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Historial de Pagos</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Número</TableHead>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Método</TableHead>
                      <TableHead>Referencia</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                      {canDeletePayments && (
                        <TableHead className="w-12">
                          <span className="sr-only">Acciones</span>
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {payments.map((payment) => (
                      <TableRow key={payment.id}>
                        <TableCell className="font-medium">
                          <div className="flex flex-wrap items-center gap-2">
                            {payment.payment_number}
                            {payment.is_historical && <Badge variant="outline">Previo a Orbit</Badge>}
                          </div>
                        </TableCell>
                        <TableCell>{formatDate(payment.payment_date)}</TableCell>
                        <TableCell>
                          {payment.is_historical ? (
                            <div className="flex flex-col">
                              <span>Sin banco</span>
                              {payment.pre_orbit_bank_account_id && (
                                <span className="text-xs text-muted-foreground">
                                  Entró en {accountLabel(payment.pre_orbit_bank_account_id)}
                                </span>
                              )}
                            </div>
                          ) : (
                            paymentMethods[payment.payment_method] || payment.payment_method
                          )}
                        </TableCell>
                        <TableCell>{payment.reference_number || "-"}</TableCell>
                        <TableCell className="text-right font-medium text-green-600">
                          {formatCurrency(payment.amount)}
                        </TableCell>
                        {canDeletePayments && (
                          <TableCell>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8 text-muted-foreground"
                                  aria-label={`Acciones del abono ${payment.payment_number}`}
                                >
                                  <MoreVertical className="h-4 w-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {canMarkPreOrbit(payment) && (
                                  <DropdownMenuItem onClick={() => openPreOrbitAction(payment, "mark")}>
                                    <History className="mr-2 h-4 w-4" />
                                    Marcar como previo a Orbit
                                  </DropdownMenuItem>
                                )}
                                {canRevertPreOrbit(payment) && (
                                  <DropdownMenuItem onClick={() => openPreOrbitAction(payment, "revert")}>
                                    <Undo2 className="mr-2 h-4 w-4" />
                                    Revertir: volver a sumar en banco
                                  </DropdownMenuItem>
                                )}
                                {(canMarkPreOrbit(payment) || canRevertPreOrbit(payment)) && <DropdownMenuSeparator />}
                                <DropdownMenuItem
                                  className="text-destructive focus:text-destructive"
                                  onClick={() => openDeletePayment(payment)}
                                >
                                  <Trash2 className="mr-2 h-4 w-4" />
                                  Borrar abono
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter>
                    <TableRow>
                      <TableCell colSpan={4}>Total abonado</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(paymentsTotal)}</TableCell>
                      <TableCell />
                    </TableRow>
                    <TableRow>
                      <TableCell colSpan={4}>Saldo pendiente</TableCell>
                      <TableCell className={`text-right font-semibold ${Number(invoice.balance_due) > 0 ? "text-amber-600" : "text-green-600"}`}>
                        {formatCurrency(invoice.balance_due)}
                      </TableCell>
                      <TableCell />
                    </TableRow>
                  </TableFooter>
                </Table>
              </CardContent>
            </Card>
          )}

          <AlertDialog
            open={!!paymentToDelete}
            onOpenChange={(open) => {
              if (!open && !deletingPayment) setPaymentToDelete(null)
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>¿Borrar el abono {paymentToDelete?.payment_number}?</AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="flex flex-col gap-3 text-sm text-muted-foreground">
                    {paymentToDelete && (
                      <ul className="flex list-disc flex-col gap-1 pl-5">
                        <li>
                          Se quitará el ingreso de {formatCurrency(paymentToDelete.amount)}
                          {(() => {
                            const bank = bankAccounts.find((a) => a.id === paymentToDelete.bank_account_id)
                            return bank ? ` de ${bank.bank_name} ${bank.account_number ? `****${bank.account_number.slice(-4)}` : ""}` : " de su cuenta bancaria"
                          })()}
                          .
                        </li>
                        <li>
                          El saldo de la factura subirá a {formatCurrency(Number(invoice.balance_due) + Number(paymentToDelete.amount))}.
                        </li>
                        <li>
                          {deleteCommissions === null
                            ? "Revisando comisiones..."
                            : deleteCommissions.length === 0
                              ? "Este abono no generó comisiones."
                              : deleteCommissions
                                  .map((c) =>
                                    c.status === "paid"
                                      ? `La comisión de ${formatCurrency(c.commission_amount)} ya se pagó: no se revierte sola, quedará marcada como pendiente de ajuste por -${formatCurrency(c.commission_amount)}.`
                                      : c.auto_generated && (c.status === "pending" || c.status === "approved")
                                        ? `Se cancelará la comisión de ${formatCurrency(c.commission_amount)}.`
                                        : `La comisión de ${formatCurrency(c.commission_amount)} se conserva, ligada al folio ${paymentToDelete.payment_number}.`,
                                  )
                                  .join(" ")}
                        </li>
                        <li>El borrado quedará en el historial de la factura.</li>
                      </ul>
                    )}
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deletingPayment}>Cancelar</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => {
                    e.preventDefault()
                    handleDeletePayment()
                  }}
                  disabled={deletingPayment || deleteCommissions === null}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  {deletingPayment ? <Spinner className="mr-2 h-4 w-4" /> : <Trash2 className="mr-2 h-4 w-4" />}
                  Borrar abono
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <Dialog
            open={!!preOrbitAction}
            onOpenChange={(open) => {
              if (!open && !preOrbitSaving) setPreOrbitAction(null)
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {preOrbitAction?.mode === "mark"
                    ? `Marcar ${preOrbitAction.payment.payment_number} como previo a Orbit`
                    : `Revertir ${preOrbitAction?.payment.payment_number ?? ""}`}
                </DialogTitle>
                <DialogDescription>
                  {preOrbitAction && `${formatDate(preOrbitAction.payment.payment_date)} · ${formatCurrency(preOrbitAction.payment.amount)}`}
                </DialogDescription>
              </DialogHeader>
              {preOrbitAction && (
                <div className="flex flex-col gap-4">
                  <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground leading-relaxed">
                    {preOrbitAction.mode === "mark" ? (
                      <>
                        <li>
                          Deja de sumar {formatCurrency(preOrbitAction.payment.amount)} en{" "}
                          {accountLabel(preOrbitAction.payment.bank_account_id)}, porque ya está dentro de su saldo inicial
                          (al{" "}
                          {formatDate(preOrbitLastDate(accountById(preOrbitAction.payment.bank_account_id)?.initial_balance_date))}
                          ).
                        </li>
                        <li>La factura conserva el abono: su saldo pendiente no cambia.</li>
                        <li>No genera comisión.</li>
                      </>
                    ) : (
                      <>
                        <li>
                          Vuelve a sumar {formatCurrency(preOrbitAction.payment.amount)} en{" "}
                          {accountLabel(preOrbitAction.payment.pre_orbit_bank_account_id)}.
                        </li>
                        <li>La factura conserva el abono: su saldo pendiente no cambia.</li>
                      </>
                    )}
                    <li>El cambio y el motivo quedan en el historial de la factura.</li>
                  </ul>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="pre-orbit-reason">Motivo</Label>
                    <Textarea
                      id="pre-orbit-reason"
                      value={preOrbitReason}
                      onChange={(e) => setPreOrbitReason(e.target.value)}
                      maxLength={1000}
                      rows={3}
                      placeholder={
                        preOrbitAction.mode === "mark"
                          ? "Ej: pago de marzo, ya incluido en el saldo inicial de agosto"
                          : "Ej: se marcó por error"
                      }
                    />
                  </div>
                </div>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={() => setPreOrbitAction(null)} disabled={preOrbitSaving}>
                  Cancelar
                </Button>
                <Button onClick={submitPreOrbitAction} disabled={preOrbitSaving || preOrbitReason.trim().length < 5}>
                  {preOrbitSaving && <Spinner className="mr-2 h-4 w-4" />}
                  {preOrbitAction?.mode === "mark" ? "Marcar como previo a Orbit" : "Revertir"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>

        {/* Sidebar */}
        <div className="space-y-6">
          {/* Totals */}
          <Card>
            <CardHeader>
              <CardTitle>Resumen</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Subtotal</span>
                <span>{formatCurrency(invoice.subtotal)}</span>
              </div>
              {Number(invoice.discount_amount) > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Descuento</span>
                  <span className="text-destructive">-{formatCurrency(invoice.discount_amount)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">IVA ({invoice.tax_rate}%)</span>
                <span>{formatCurrency(invoice.tax_amount)}</span>
              </div>
              <div className="border-t pt-3 flex justify-between">
                <span className="font-semibold">Total</span>
                <span className="text-xl font-bold">{formatCurrency(invoice.total_amount)}</span>
              </div>
              {Number(invoice.paid_amount) > 0 && (
                <>
                  <div className="flex justify-between text-sm text-green-600">
                    <span>Pagado</span>
                    <span>-{formatCurrency(invoice.paid_amount)}</span>
                  </div>
                  <div className="border-t pt-3 flex justify-between">
                    <span className="font-semibold">Saldo Pendiente</span>
                    <span className={`text-xl font-bold ${Number(invoice.balance_due) > 0 ? "text-amber-600" : "text-green-600"}`}>
                      {formatCurrency(invoice.balance_due)}
                    </span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* Bank Account Selection */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2">
                <Building2 className="h-4 w-4" />
                Cuenta Bancaria
              </CardTitle>
              <CardDescription>
                Banco para recibir el pago de esta factura
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {bankAccounts.length > 0 ? (
                <>
                  <Select
                    value={newPayment.bank_account_id}
                    onValueChange={(value) => saveBankAccount(value)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Selecciona una cuenta" />
                    </SelectTrigger>
                    <SelectContent>
                      {bankAccounts.map((account) => (
                        <SelectItem key={account.id} value={account.id}>
                          {account.bank_name} - {account.account_number}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {newPayment.bank_account_id && (
                    <div className="p-3 bg-green-50 dark:bg-green-950/30 rounded-lg border border-green-200 dark:border-green-800">
                      <p className="text-sm font-medium text-green-700 dark:text-green-300">Banco guardado:</p>
                      <p className="text-sm text-green-600 dark:text-green-400">
                        {bankAccounts.find(a => a.id === newPayment.bank_account_id)?.bank_name} - {bankAccounts.find(a => a.id === newPayment.bank_account_id)?.account_number}
                      </p>
                    </div>
                  )}
                </>
              ) : (
                <div className="text-center py-4 text-sm text-muted-foreground">
                  <Building2 className="h-8 w-8 mx-auto mb-2 opacity-50" />
                  <p>No hay cuentas bancarias configuradas para esta agencia.</p>
                  <Button variant="link" size="sm" asChild className="mt-2">
                    <Link href="/dashboard/settings/bank-accounts">
                      Agregar cuenta bancaria
                    </Link>
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Quick Actions */}
          <Card>
            <CardHeader>
              <CardTitle>Acciones Rapidas</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <Button 
                className="w-full" 
                onClick={() => window.print()}
              >
                <Eye className="mr-2 h-4 w-4" />
                Ver Factura
              </Button>
              {canRegisterPayment && (
                <Button 
                  variant="outline"
                  className="w-full" 
                  onClick={() => {
                    setNewPayment(prev => ({ ...prev, amount: Number(invoice.balance_due) }))
                    setShowPaymentDialog(true)
                  }}
                >
                  <CreditCard className="mr-2 h-4 w-4" />
                  Registrar Pago
                </Button>
              )}
              <Button variant="outline" className="w-full" onClick={() => window.print()}>
                <Printer className="mr-2 h-4 w-4" />
                Imprimir Factura
              </Button>
              <Button variant="outline" className="w-full" asChild>
                <Link href={`/dashboard/invoices/${id}/edit`}>
                  <Pencil className="mr-2 h-4 w-4" />
                  Editar Factura
                </Link>
              </Button>
              <Button variant="outline" className="w-full" asChild>
                <Link href={`/dashboard/invoices/new?clone=${id}`}>
                  <Copy className="mr-2 h-4 w-4" />
                  Clonar Factura
                </Link>
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>

      <div className="print:hidden">
        <FinanceHistory entityType="invoice" entityId={id} />
      </div>

      {/* Payment Dialog */}
      <Dialog open={showPaymentDialog} onOpenChange={setShowPaymentDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Registrar Pago</DialogTitle>
            <DialogDescription>
              Saldo pendiente: {formatCurrency(invoice.balance_due)}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {canRegisterPreOrbit && (
              <div className="flex items-start gap-3 rounded-md border p-3">
                <Checkbox
                  id="pre-orbit-payment"
                  checked={isPreOrbit}
                  onCheckedChange={(checked) => {
                    const on = checked === true
                    const accountId = on ? newPayment.bank_account_id || invoice.bank_account_id || "" : ""
                    setIsPreOrbit(on)
                    setPreOrbitAccountId(accountId)
                    setNewPayment((prev) => ({
                      ...prev,
                      payment_date: on
                        ? invoice.is_historical && !accountId
                          ? invoice.issue_date
                          : preOrbitLastDate(accountById(accountId)?.initial_balance_date)
                        : new Date().toISOString().split("T")[0],
                    }))
                  }}
                />
                <div className="flex flex-col gap-1">
                  <Label htmlFor="pre-orbit-payment">Pago previo a Orbit</Label>
                  <p className="text-sm text-muted-foreground leading-relaxed">
                    Pago que ya está dentro del saldo inicial de la cuenta. Reduce el saldo de la factura, no suma en Bancos
                    y no genera comisión.
                  </p>
                </div>
              </div>
            )}
            {isPreOrbit && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="pre-orbit-account">
                  Cuenta donde entró el dinero{invoice.is_historical ? " (opcional)" : ""}
                </Label>
                <Select
                  value={preOrbitAccountId}
                  onValueChange={(value) => {
                    setPreOrbitAccountId(value)
                    const last = preOrbitLastDate(accountById(value)?.initial_balance_date)
                    setNewPayment((prev) => ({
                      ...prev,
                      payment_date: prev.payment_date > last ? last : prev.payment_date,
                    }))
                  }}
                >
                  <SelectTrigger id="pre-orbit-account">
                    <SelectValue placeholder="Seleccionar cuenta..." />
                  </SelectTrigger>
                  <SelectContent>
                    {bankAccounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.bank_name} - {account.account_number} (saldo inicial al{" "}
                        {formatDate(preOrbitLastDate(account.initial_balance_date))})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {preOrbitAccountId
                    ? `La fecha debe ser hasta el ${formatDate(preOrbitLastDate(accountById(preOrbitAccountId)?.initial_balance_date))}. Se permiten anticipos (antes de la emisión).`
                    : invoice.is_historical
                      ? "Sin cuenta, la fecha debe ser entre la emisión y el 31/12/2025."
                      : "Obligatoria en facturas normales: la fecha se valida contra su saldo inicial."}
                </p>
              </div>
            )}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Fecha de Pago</Label>
                <Input
                  type="date"
                  min={
                    isPreOrbit ? (preOrbitAccountId ? HISTORICAL_MIN_DATE : invoice.issue_date) : MIN_RECORD_DATE
                  }
                  max={
                    isPreOrbit
                      ? preOrbitAccountId
                        ? preOrbitLastDate(accountById(preOrbitAccountId)?.initial_balance_date)
                        : HISTORICAL_MAX_DATE
                      : MAX_RECORD_DATE
                  }
                  value={newPayment.payment_date}
                  onChange={(e) => setNewPayment({ ...newPayment, payment_date: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label>Monto</Label>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={Number(invoice.balance_due)}
                  value={newPayment.amount}
                  onChange={(e) => setNewPayment({ ...newPayment, amount: Number(e.target.value) })}
                />
              </div>
            </div>
            {!isPreOrbit && (
            <div className="space-y-2">
              <Label>Método de Pago</Label>
              <Select
                value={newPayment.payment_method}
                onValueChange={(value) => setNewPayment({ ...newPayment, payment_method: value })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(paymentMethods).map(([key, label]) => (
                    <SelectItem key={key} value={key}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            )}
            {!isPreOrbit && bankAccounts.length > 0 && (
              <div className="space-y-2">
                <Label>Cuenta de Banco</Label>
                <Select
                  value={newPayment.bank_account_id}
                  onValueChange={(value) => setNewPayment({ ...newPayment, bank_account_id: value })}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Seleccionar cuenta..." />
                  </SelectTrigger>
                  <SelectContent>
                    {bankAccounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.bank_name} - {account.account_number}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-2">
              <Label>Referencia / Número de Operación</Label>
              <Input
                value={newPayment.reference_number || ""}
                onChange={(e) => setNewPayment({ ...newPayment, reference_number: e.target.value })}
                placeholder="Ej: 123456789"
              />
            </div>
            <div className="space-y-2">
              <Label>Notas</Label>
              <Textarea
                value={newPayment.notes || ""}
                onChange={(e) => setNewPayment({ ...newPayment, notes: e.target.value })}
                placeholder="Notas adicionales..."
                rows={2}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPaymentDialog(false)}>Cancelar</Button>
            <Button onClick={registerPayment} disabled={actionLoading || newPayment.amount <= 0}>
              {actionLoading && <Spinner className="mr-2 h-4 w-4" />}
              Registrar Pago
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Status Dialog */}
      <Dialog open={showStatusDialog} onOpenChange={setShowStatusDialog}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Cambiar Estado de Factura</DialogTitle>
            <DialogDescription>Selecciona el nuevo estado y la cuenta bancaria de ingreso</DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4">
            {/* Bank Account Selector */}
            <div className="space-y-2">
              <Label>Cuenta Bancaria de Ingreso *</Label>
              {bankAccounts.length > 0 ? (
                <Select
                  value={newPayment.bank_account_id}
                  onValueChange={(value) => setNewPayment(prev => ({ ...prev, bank_account_id: value }))}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Selecciona la cuenta bancaria" />
                  </SelectTrigger>
                  <SelectContent>
                    {bankAccounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.bank_name} - {account.account_number}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/20 rounded-lg border border-amber-200 dark:border-amber-900 text-sm text-amber-700 dark:text-amber-300">
                  No hay cuentas bancarias configuradas para esta agencia.
                </div>
              )}
            </div>
            
            {/* Status Buttons */}
            <div className="space-y-2">
              <Label>Nuevo Estado</Label>
              <div className="grid grid-cols-2 gap-2">
                {Object.entries(statusConfig).map(([key, config]) => {
                  const Icon = config.icon
                  return (
                    <Button
                      key={key}
                      variant={invoice.status === key ? "default" : "outline"}
                      className="justify-start"
                      onClick={() => updateInvoiceStatus(key)}
                      disabled={actionLoading || (bankAccounts.length > 0 && !newPayment.bank_account_id)}
                    >
                      <Icon className="mr-2 h-4 w-4" />
                      {config.label}
                    </Button>
                  )
                })}
              </div>
            </div>
            
            {bankAccounts.length > 0 && !newPayment.bank_account_id && (
              <p className="text-sm text-destructive">
                Debes seleccionar una cuenta bancaria antes de cambiar el estado.
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Print Preview Dialog */}
      <Dialog open={showPrintPreview} onOpenChange={setShowPrintPreview}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Printer className="h-5 w-5" />
              Vista Previa de Factura
            </DialogTitle>
            <DialogDescription>
              Revisa la factura antes de imprimir. Los colores y el logo corresponden a la personalización de la agencia.
            </DialogDescription>
          </DialogHeader>
          
          <InvoicePreviewDocument
            invoice={invoice}
            items={items}
            palette={docPalette}
            logoUrl={getLogoUrl(invoice.agency?.logo_url ?? null)}
            tagline={branding.tagline}
            fontFamily={branding.font_family}
            sourceNotes={getSourceNotes(invoice)}
            formatCurrency={formatCurrency}
            formatDate={formatDate}
          />

          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowPrintPreview(false)}>
              Cerrar
            </Button>
            <Button onClick={() => window.print()} style={{ backgroundColor: docPalette.brand, color: docPalette.onBrand }}>
              <Printer className="mr-2 h-4 w-4" />
              Imprimir
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <InvoicePrintDocument
            invoice={invoice}
            items={items}
            palette={docPalette}
            logoUrl={getLogoUrl(invoice.agency?.logo_url ?? null)}
            tagline={branding.tagline}
            fontFamily={branding.font_family}
            sourceNotes={getSourceNotes(invoice)}
            formatCurrency={formatCurrency}
            formatDate={formatDate}
      />
    </div>
  )
}
