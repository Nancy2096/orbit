"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { createClient } from "@/lib/supabase/client"
import { parseLocalDate } from "@/lib/utils"
import {
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENTS_TOTAL_LABEL,
  MAX_CC_RECIPIENTS,
  MAX_TO_RECIPIENTS,
  NON_SENDABLE_INVOICE_STATUSES,
  attachmentsTooLargeMessage,
  buildDefaultInvoiceSubject,
  formatBytes,
  parseEmailList,
  validateCfdiFiles,
  validateEmailList,
} from "@/lib/invoice-email-rules"
import { INCOME_TYPES, INCOME_TYPE_LABELS } from "@/lib/invoice-income-type"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE, MAX_RECORD_DATE } from "@/lib/date-limits"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import { Plus, Search, FileText, Eye, DollarSign, Clock, AlertCircle, CheckCircle, Settings, Upload, CreditCard, MoreHorizontal, X, RefreshCw, Landmark, Pencil, Trash2, Send, Paperclip, Download, FileSpreadsheet, Copy } from "lucide-react"
import * as XLSX from "xlsx"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { OPEN_INVOICE_STATUSES } from "@/lib/collections/rules"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "sonner"

interface Invoice {
  id: string
  invoice_number: string
  is_historical?: boolean | null
  third_party_payment_id?: string | null
  invoice_type: string
  income_type?: string | null
  status: string
  issue_date: string
  due_date: string | null
  subtotal: number
  tax_amount: number
  total_amount: number
  paid_amount: number
  balance_due: number
  email_sent_at: string | null
  email_sent_count: number | null
  email_last_sent_to: string | null
  client: { id: string; company_name: string; billing_email?: string | null; primary_contact_email?: string | null } | null
  account: { id: string; name: string } | null
  agency: { id: string; name: string } | null
  currency: { id: string; code: string; symbol: string } | null
}

interface Agency {
  id: string
  name: string
}

const statusConfig: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: React.ComponentType<{ className?: string }> }> = {
  pending: { label: "Por Cobrar", variant: "default", icon: Clock },
  paid: { label: "Cobrado", variant: "default", icon: CheckCircle },
  overdue: { label: "Vencido", variant: "destructive", icon: AlertCircle },
  cancelled: { label: "Cancelado", variant: "secondary", icon: FileText },
  draft: { label: "Borrador", variant: "outline", icon: FileText },
}

const HAS_PAYMENTS_MESSAGE = "Esta factura tiene abonos; para deshacer un pago, bórralo desde el detalle"

// Con abonos, solo se permite completar el cobro ("paid" registra el saldo restante).
function isStatusChangeBlocked(invoice: Pick<Invoice, "status" | "paid_amount">, nextStatus: string) {
  return Number(invoice.paid_amount) > 0 && nextStatus !== invoice.status && nextStatus !== "paid"
}

export default function InvoicesPage() {
  const router = useRouter()
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [loading, setLoading] = useState(true)
  const [searchTerm, setSearchTerm] = useState("")
  const [selectedAgency, setSelectedAgency] = useState<string>("all")
  const [selectedStatus, setSelectedStatus] = useState<string>("all")
  const [selectedIncomeType, setSelectedIncomeType] = useState<string>("all")
  const [includeHistoricalOverdue, setIncludeHistoricalOverdue] = useState(false)
  // Filtro por fecha de emisión: preset (mes/rango) + valores personalizados.
  const [datePreset, setDatePreset] = useState<string>("all")
  const [selectedMonth, setSelectedMonth] = useState<string>("")
  const [customStart, setCustomStart] = useState<string>("")
  const [customEnd, setCustomEnd] = useState<string>("")
  const supabase = createClient()

  // Payment modal state
  const [paymentModalOpen, setPaymentModalOpen] = useState(false)
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null)
  const [paymentData, setPaymentData] = useState({
    status: "paid",
    payment_reference: "",
    payment_notes: "",
    payment_date: new Date().toISOString().split('T')[0],
    bank_account_id: "",
    payment_method: "transfer",
  })
  const [receiptFile, setReceiptFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [bankAccounts, setBankAccounts] = useState<{ id: string; bank_name: string; account_number: string; account_name: string }[]>([])

  // Change status modal state
  const [statusModalOpen, setStatusModalOpen] = useState(false)
  const [statusInvoice, setStatusInvoice] = useState<Invoice | null>(null)
  const [newStatus, setNewStatus] = useState("")
  const [statusPaymentData, setStatusPaymentData] = useState({
    bank_account_id: "",
    payment_method: "transfer",
    payment_reference: "",
    payment_date: new Date().toISOString().split('T')[0],
  })
  const [statusBankAccounts, setStatusBankAccounts] = useState<{ id: string; bank_name: string; account_number: string; account_name: string }[]>([])

  // Delete confirmation state
  const [deleteInvoice, setDeleteInvoice] = useState<Invoice | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Bulk selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkProcessing, setBulkProcessing] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)

  // Enviar factura por correo al cliente (con adjuntos opcionales)
  const [sendModalOpen, setSendModalOpen] = useState(false)
  const [sendInvoice, setSendInvoice] = useState<Invoice | null>(null)
  const [sendTo, setSendTo] = useState("")
  const [sendCc, setSendCc] = useState("")
  const [sendSubject, setSendSubject] = useState("")
  const [sendMessage, setSendMessage] = useState("")
  const [sendFiles, setSendFiles] = useState<File[]>([])
  const [sendIncludeSummary, setSendIncludeSummary] = useState(false)
  const sendFilesTotal = sendFiles.reduce((sum, file) => sum + file.size, 0)
  const sendCfdiError = validateCfdiFiles(sendFiles.map((file) => file.name))
  const [sending, setSending] = useState(false)
  const sendDisabledReason: string | null =
    (sendInvoice && NON_SENDABLE_INVOICE_STATUSES[sendInvoice.status]) ||
    (sendFilesTotal > MAX_ATTACHMENTS_TOTAL_BYTES ? attachmentsTooLargeMessage(sendFilesTotal) : null) ||
    sendCfdiError

  // Stats

  useEffect(() => {
    fetchAgencies()
    fetchInvoices()
  }, [selectedAgency, selectedStatus])

  const fetchAgencies = async () => {
    const { data } = await supabase
      .from("agencies")
      .select("id, name")
      .eq("is_active", true)
      .order("name")
    if (data) setAgencies(data)
  }

  const fetchBankAccountsForAgency = async (agencyId: string) => {
const { data } = await supabase
        .from("bank_accounts")
        .select("id, bank_name, account_number, account_name")
        .eq("agency_id", agencyId)
        .eq("is_active", true)
        .order("bank_name")
    
    setBankAccounts(data || [])
  }

  const openPaymentModal = async (invoice: Invoice) => {
    setSelectedInvoice(invoice)
    setPaymentData({
      status: "paid",
      payment_reference: "",
      payment_notes: "",
      payment_date: new Date().toISOString().split('T')[0],
      bank_account_id: "",
      payment_method: "transfer",
    })
    setReceiptFile(null)
    
    // Fetch bank accounts for the invoice's agency
    const agencyId = invoice.agency?.id || (invoice as Record<string, unknown>).agency_id as string
    
if (agencyId) {
  const { data } = await supabase
  .from("bank_accounts")
  .select("id, bank_name, account_number, account_name")
  .eq("agency_id", agencyId)
  .eq("is_active", true)
  .order("bank_name")
  
  setBankAccounts(data || [])
    } else {
      setBankAccounts([])
    }
    setPaymentModalOpen(true)
  }

  const openStatusModal = async (invoice: Invoice) => {
    setStatusInvoice(invoice)
    setNewStatus(invoice.status)
    setStatusPaymentData({
      bank_account_id: "",
      payment_method: "transfer",
      payment_reference: "",
      payment_date: new Date().toISOString().split('T')[0],
    })
    // Fetch bank accounts for the invoice's agency
    const agencyId = invoice.agency?.id || (invoice as Record<string, unknown>).agency_id as string
    if (agencyId) {
      const { data } = await supabase
        .from("bank_accounts")
        .select("id, bank_name, account_number, account_name")
        .eq("agency_id", agencyId)
        .eq("is_active", true)
        .order("bank_name")
      setStatusBankAccounts(data || [])
    } else {
      setStatusBankAccounts([])
    }
    setStatusModalOpen(true)
  }

  const handleConfirmStatusChange = async () => {
    if (!statusInvoice || !newStatus) return

    if (isStatusChangeBlocked(statusInvoice, newStatus)) {
      toast.error(HAS_PAYMENTS_MESSAGE)
      return
    }

    // If changing to paid, require bank account and reference
    if (newStatus === "paid") {
      if (!statusPaymentData.bank_account_id) {
        toast.error("Debe seleccionar la cuenta bancaria donde se recibio el pago")
        return
      }
      if (!statusPaymentData.payment_reference) {
        toast.error("La referencia de pago es requerida")
        return
      }
    }

    const updateData: Record<string, unknown> = {
      status: newStatus,
      updated_at: new Date().toISOString(),
    }

    // If changing to paid, add payment info
    if (newStatus === "paid") {
      updateData.payment_date = statusPaymentData.payment_date
      updateData.payment_reference = statusPaymentData.payment_reference
      updateData.payment_method = statusPaymentData.payment_method
      updateData.bank_account_id = statusPaymentData.bank_account_id
    }

    // Primero el abono por el saldo pendiente; la base recalcula pagado, saldo y estado.
    const outstanding = Number(statusInvoice.balance_due ?? statusInvoice.total_amount)
    if (newStatus === "paid" && statusInvoice.status !== "paid" && outstanding > 0) {
      const { error: paymentError } = await createPaymentRecord(statusInvoice, {
        amount: outstanding,
        bank_account_id: statusPaymentData.bank_account_id,
        payment_method: statusPaymentData.payment_method,
        payment_date: statusPaymentData.payment_date,
        reference_number: statusPaymentData.payment_reference,
      })
      if (paymentError) {
        toast.error("No se pudo registrar el pago: " + paymentError.message)
        return
      }
    }

    const { error } = await supabase
      .from("invoices")
      .update(updateData)
      .eq("id", statusInvoice.id)

    if (error) {
      toast.error("Error al cambiar el estado: " + error.message)
      fetchInvoices()
      return
    }

    toast.success(newStatus === "paid" ? "Pago registrado exitosamente" : "Estado actualizado correctamente")

    setStatusModalOpen(false)
    fetchInvoices()
  }

  const handleStatusChange = async (invoiceId: string, status: string) => {
    const invoice = invoices.find((inv) => inv.id === invoiceId)
    if (invoice && isStatusChangeBlocked(invoice, status)) {
      toast.error(HAS_PAYMENTS_MESSAGE)
      return
    }

    const { error } = await supabase
      .from("invoices")
      .update({ status: status, updated_at: new Date().toISOString() })
      .eq("id", invoiceId)

    if (error) {
      toast.error("Error al cambiar el estado: " + error.message)
      return
    }

    toast.success("Estado actualizado")
    fetchInvoices()
  }

  // Elimina la factura (previa confirmación) junto con sus dependencias.
  const handleDeleteInvoice = async () => {
    if (!deleteInvoice) return
    setDeleting(true)
    // Borrar primero las líneas y pagos asociados para evitar restricciones de FK.
    await supabase.from("invoice_items").delete().eq("invoice_id", deleteInvoice.id)
    await supabase.from("payments").delete().eq("invoice_id", deleteInvoice.id)
    const { error } = await supabase.from("invoices").delete().eq("id", deleteInvoice.id)
    setDeleting(false)
    if (error) {
      toast.error("Error al eliminar la factura: " + error.message)
      return
    }
    toast.success("Factura eliminada")
    setDeleteInvoice(null)
    fetchInvoices()
  }

  // Alterna la selección de una factura individual.
  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Cambia el estado de todas las facturas seleccionadas a la vez.
  const handleBulkStatus = async (status: string) => {
    const selected = invoices.filter((inv) => selectedIds.has(inv.id))
    const blocked = selected.filter((inv) => isStatusChangeBlocked(inv, status))
    const ids = selected.filter((inv) => !blocked.includes(inv)).map((inv) => inv.id)

    if (blocked.length > 0) {
      toast.error(
        `${blocked.map((inv) => inv.invoice_number).join(", ")}: ${HAS_PAYMENTS_MESSAGE}`,
      )
    }
    if (ids.length === 0) return
    setBulkProcessing(true)

    const { error } = await supabase
      .from("invoices")
      .update({ status, updated_at: new Date().toISOString() })
      .in("id", ids)
    if (error) {
      setBulkProcessing(false)
      toast.error("Error al actualizar: " + error.message)
      return
    }

    setBulkProcessing(false)
    toast.success(`${ids.length} ${ids.length === 1 ? "factura actualizada" : "facturas actualizadas"}`)
    setSelectedIds(new Set())
    fetchInvoices()
  }

  // Elimina todas las facturas seleccionadas junto con sus dependencias.
  const handleBulkDelete = async () => {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    setBulkProcessing(true)
    await supabase.from("invoice_items").delete().in("invoice_id", ids)
    await supabase.from("payments").delete().in("invoice_id", ids)
    const { error } = await supabase.from("invoices").delete().in("id", ids)
    setBulkProcessing(false)
    setBulkDeleteOpen(false)
    if (error) {
      toast.error("Error al eliminar: " + error.message)
      return
    }
    toast.success(`${ids.length} ${ids.length === 1 ? "factura eliminada" : "facturas eliminadas"}`)
    setSelectedIds(new Set())
    fetchInvoices()
  }

  // Registra un pago en la tabla `payments` y lo aplica al banco seleccionado.
  // Esta tabla es la fuente de verdad para el saldo de Bancos.
  const createPaymentRecord = async (
    invoice: Invoice,
    data: {
      amount: number
      bank_account_id: string
      payment_method: string
      payment_date: string
      reference_number: string
      notes?: string
    }
  ) => {
    const agencyId = invoice.agency?.id || ((invoice as unknown as Record<string, unknown>).agency_id as string | undefined)
    if (!agencyId) {
      return { error: { message: "La factura no tiene una agencia asociada" } }
    }

    const { data: paymentNumber, error: folioError } = await supabase.rpc("next_payment_folio", { p_agency_id: agencyId })
    if (folioError || !paymentNumber) {
      return { error: { message: "No se pudo generar el folio del pago" } }
    }

    return await supabase.from("payments").insert({
      agency_id: agencyId,
      invoice_id: invoice.id,
      client_id: invoice.client?.id || null,
      payment_number: paymentNumber,
      payment_date: data.payment_date,
      amount: data.amount,
      currency_id: invoice.currency?.id || null,
      payment_method: data.payment_method,
      reference_number: data.reference_number || null,
      bank_account_id: data.bank_account_id || null,
      status: "completed",
      notes: data.notes || null,
    })
  }

  const handlePaymentSubmit = async () => {
    if (!selectedInvoice) return

    if (paymentData.status === "paid" && !paymentData.payment_reference) {
      toast.error("La referencia de pago es requerida")
      return
    }

    if (paymentData.status === "paid" && !paymentData.bank_account_id) {
      toast.error("Debe seleccionar la cuenta bancaria donde se recibió el pago")
      return
    }

    setUploading(true)
    let receiptUrl = null

    // Upload receipt if provided
    if (receiptFile) {
      const formData = new FormData()
      formData.append("file", receiptFile)
      formData.append("invoiceId", selectedInvoice.id)

      try {
        const response = await fetch("/api/upload-payment-receipt", {
          method: "POST",
          body: formData,
        })

        if (!response.ok) {
          throw new Error("Error al subir el comprobante")
        }

        const result = await response.json()
        receiptUrl = result.url
      } catch (error) {
        toast.error("Error al subir el comprobante")
        setUploading(false)
        return
      }
    }

    // Update invoice with payment info
    const updateData: Record<string, unknown> = {
      status: paymentData.status,
      updated_at: new Date().toISOString(),
    }

    if (paymentData.status === "paid") {
      updateData.payment_reference = paymentData.payment_reference
      updateData.payment_notes = paymentData.payment_notes || null
      updateData.payment_date = paymentData.payment_date
      updateData.bank_account_id = paymentData.bank_account_id
      updateData.payment_method = paymentData.payment_method
      if (receiptUrl) {
        updateData.payment_receipt_url = receiptUrl
      }
    }

    // Primero el abono por el saldo pendiente; la base recalcula pagado, saldo y estado.
    const outstanding = Number(selectedInvoice.balance_due ?? selectedInvoice.total_amount)
    if (paymentData.status === "paid" && selectedInvoice.status !== "paid" && outstanding > 0) {
      const { error: paymentError } = await createPaymentRecord(selectedInvoice, {
        amount: outstanding,
        bank_account_id: paymentData.bank_account_id,
        payment_method: paymentData.payment_method,
        payment_date: paymentData.payment_date,
        reference_number: paymentData.payment_reference,
        notes: paymentData.payment_notes,
      })
      if (paymentError) {
        toast.error("No se pudo registrar el pago: " + paymentError.message)
        setUploading(false)
        return
      }
    }

    const { error } = await supabase
      .from("invoices")
      .update(updateData)
      .eq("id", selectedInvoice.id)

    if (error) {
      toast.error("Error al registrar el pago")
      setUploading(false)
      fetchInvoices()
      return
    }

    setUploading(false)
    toast.success("Pago registrado exitosamente")
    setPaymentModalOpen(false)
    fetchInvoices()
  }

  // Abre el modal de envío, precargando el correo del cliente y un asunto por defecto.
  const openSendModal = (invoice: Invoice) => {
    setSendInvoice(invoice)
    setSendTo(invoice.client?.billing_email || invoice.client?.primary_contact_email || "")
    setSendCc("")
    setSendSubject(buildDefaultInvoiceSubject(invoice.client?.company_name, invoice.issue_date))
    setSendMessage("")
    setSendFiles([])
    setSendIncludeSummary(false)
    setSendModalOpen(true)
  }

  // Envía al cliente el CFDI (PDF y XML) y, opcionalmente, el resumen informativo de Orbit.
  const handleSendEmail = async () => {
    if (!sendInvoice) return
    const blockedReason = NON_SENDABLE_INVOICE_STATUSES[sendInvoice.status]
    if (blockedReason) {
      toast.error(blockedReason)
      return
    }
    const toList = parseEmailList(sendTo)
    const ccList = parseEmailList(sendCc)
    const recipientsError =
      validateEmailList(toList, { field: "Para", max: MAX_TO_RECIPIENTS, required: true }) ||
      validateEmailList(ccList, { field: "CC", max: MAX_CC_RECIPIENTS })
    if (recipientsError) {
      toast.error(recipientsError)
      return
    }
    if (sendFilesTotal > MAX_ATTACHMENTS_TOTAL_BYTES) {
      toast.error(attachmentsTooLargeMessage(sendFilesTotal))
      return
    }
    if (sendCfdiError) {
      toast.error(sendCfdiError)
      return
    }

    setSending(true)
    try {
      const formData = new FormData()
      formData.append("to", toList.join(", "))
      if (ccList.length > 0) formData.append("cc", ccList.join(", "))
      if (sendSubject.trim()) formData.append("subject", sendSubject.trim())
      if (sendMessage.trim()) formData.append("message", sendMessage.trim())
      formData.append("include_orbit_summary", sendIncludeSummary ? "true" : "false")
      for (const file of sendFiles) {
        formData.append("attachments", file)
      }

      const response = await fetch(`/api/invoices/${sendInvoice.id}/send-email`, {
        method: "POST",
        body: formData,
      })
      const result = await response.json()

      if (!response.ok) {
        toast.error(result.error || "No se pudo enviar el correo")
        setSending(false)
        return
      }

      if (result.skipped) {
        toast.warning("El envío de correos está deshabilitado (EMAIL_NOTIFICATIONS_ENABLED)")
      } else {
        toast.success(`Factura enviada a ${result.sent_to}`)
      }
      setSendModalOpen(false)
      fetchInvoices()
    } catch (error) {
      toast.error("Error al enviar el correo")
    } finally {
      setSending(false)
    }
  }

  const fetchInvoices = async () => {
    setLoading(true)
    let query = supabase
      .from("invoices")
      .select(`
        *,
        client:clients(id, company_name, billing_email, primary_contact_email),
        account:accounts(id, account_name),
        agency:agencies(id, name),
        currency:currencies(id, code, symbol)
      `)
      .order("issue_date", { ascending: false })

    if (selectedAgency !== "all") {
      query = query.eq("agency_id", selectedAgency)
    }
    if (selectedStatus !== "all") {
      query = query.eq("status", selectedStatus)
    }

    const { data, error } = await query

    if (error) {
      console.error("Error fetching invoices:", error)
    } else {
      // Map related data properly (Supabase can return arrays for relations)
      const mapped = (data || []).map((inv: Record<string, unknown>) => ({
        ...inv,
        client: Array.isArray(inv.client) ? inv.client[0] : inv.client,
        account: Array.isArray(inv.account) ? inv.account[0] : inv.account,
        agency: Array.isArray(inv.agency) ? inv.agency[0] : inv.agency,
        currency: Array.isArray(inv.currency) ? inv.currency[0] : inv.currency,
      })) as Invoice[]
      setInvoices(mapped)
      // Los montos de los indicadores superiores se calculan al renderizar,
      // desglosados por moneda a partir de las facturas filtradas en pantalla.
    }
    setLoading(false)
  }

  // Calcula el rango [inicio, fin] activo según el preset de fecha seleccionado.
  const getDateRange = (): { start: Date | null; end: Date | null } => {
    const now = new Date()
    if (datePreset === "this_month") {
      const start = new Date(now.getFullYear(), now.getMonth(), 1)
      const end = new Date(now.getFullYear(), now.getMonth() + 1, 0)
      return { start, end }
    }
    if (datePreset === "last_month") {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      const end = new Date(now.getFullYear(), now.getMonth(), 0)
      return { start, end }
    }
    if (datePreset === "month" && selectedMonth) {
      const [y, m] = selectedMonth.split("-").map(Number)
      const start = new Date(y, m - 1, 1)
      const end = new Date(y, m, 0)
      return { start, end }
    }
    if (datePreset === "custom") {
      return {
        start: customStart ? new Date(customStart + "T00:00:00") : null,
        end: customEnd ? new Date(customEnd + "T23:59:59") : null,
      }
    }
    return { start: null, end: null }
  }
  const dateRange = getDateRange()

  const filteredInvoices = invoices.filter((invoice) => {
    const searchLower = searchTerm.toLowerCase()
    const matchesSearch =
      invoice.invoice_number.toLowerCase().includes(searchLower) ||
      invoice.client?.company_name?.toLowerCase().includes(searchLower) ||
      invoice.account?.account_name?.toLowerCase().includes(searchLower)

    let matchesDate = true
    if (dateRange.start || dateRange.end) {
      const issued = invoice.issue_date ? parseLocalDate(invoice.issue_date) : null
      if (!issued) {
        matchesDate = false
      } else {
        if (dateRange.start && issued < dateRange.start) matchesDate = false
        if (dateRange.end && issued > dateRange.end) matchesDate = false
      }
    }

    const matchesIncomeType =
      selectedIncomeType === "all" ||
      (selectedIncomeType === "unclassified" ? !invoice.income_type : invoice.income_type === selectedIncomeType)

    return matchesSearch && matchesDate && matchesIncomeType
  })

  // Montos de los indicadores superiores, separados por moneda (MXN y USD).
  // Se calculan sobre las facturas filtradas en pantalla para que respeten los
  // filtros activos, igual que el total facturado.
  const todayStr = new Date().toISOString().slice(0, 10)
  const sumByCurrency = (
    predicate: (inv: Invoice) => boolean,
    field: "total_amount" | "balance_due",
  ) => {
    const acc = { MXN: 0, USD: 0 }
    filteredInvoices.forEach((inv) => {
      if (!predicate(inv)) return
      const code = inv.currency?.code === "USD" ? "USD" : "MXN"
      acc[code] += Number(inv[field]) || 0
    })
    return acc
  }
  const totalByCur = sumByCurrency(() => true, "total_amount")
  const isOpenInvoice = (inv: Invoice) =>
    (OPEN_INVOICE_STATUSES as readonly string[]).includes(inv.status)
  const pendingByCur = sumByCurrency(isOpenInvoice, "balance_due")
  const isOverdueInvoice = (inv: Invoice) =>
    inv.status === "overdue" ||
    (isOpenInvoice(inv) && !!inv.due_date && String(inv.due_date).slice(0, 10) < todayStr)
  const overdueByCur = sumByCurrency(
    (inv) => isOverdueInvoice(inv) && (includeHistoricalOverdue || !inv.is_historical),
    "balance_due",
  )
  const historicalOverdueCount = filteredInvoices.filter(
    (inv) => inv.is_historical && isOverdueInvoice(inv),
  ).length
  const paidByCur = sumByCurrency((inv) => inv.status === "paid", "total_amount")
  const hasDateFilter = datePreset !== "all"

  // Exporta exactamente las facturas visibles (filtros + búsqueda) con todo su
  // detalle. En Excel agrega hojas de conceptos y pagos; el CSV lleva solo facturas.
  const handleExport = async (format: "xlsx" | "csv") => {
    const ids = filteredInvoices.map((i) => i.id)
    if (ids.length === 0) return
    setExporting(true)
    try {
      // Supabase manda los ids en la URL: se consultan en lotes para no exceder su longitud.
      const fetchInChunks = async (fetchChunk: (chunk: string[]) => Promise<any[]>) => {
        const results: any[] = []
        for (let i = 0; i < ids.length; i += 150) {
          results.push(...(await fetchChunk(ids.slice(i, i + 150))))
        }
        return results
      }
      const one = (v: any) => (Array.isArray(v) ? v[0] : v)

      const fetched = await fetchInChunks(async (chunk) => {
        const { data, error } = await supabase
          .from("invoices")
          .select(`
            *,
            client:clients(id, company_name, billing_email, primary_contact_email),
            account:accounts(id, account_name),
            agency:agencies(id, name),
            currency:currencies(id, code, symbol),
            project:projects(id, name),
            bank_account:bank_accounts(id, bank_name, account_name)
          `)
          .in("id", chunk)
        if (error) throw error
        return data || []
      })
      const byId = new Map(fetched.map((inv: any) => [inv.id, inv]))
      const ordered = ids.map((id) => byId.get(id)).filter(Boolean) as any[]

      const statusLabel = (s: string | null) => (s && statusConfig[s]?.label) || s || ""
      const num = (v: any) => (v === null || v === undefined || v === "" ? "" : Number(v))
      const date = (v: any) => (v ? String(v).slice(0, 10) : "")
      const dateTime = (v: any) => (v ? new Date(v).toLocaleString("es-MX", { timeZone: "America/Mexico_City" }) : "")

      const invoiceRows = ordered.map((inv) => {
        const client = one(inv.client)
        const currency = one(inv.currency)
        const bank = one(inv.bank_account)
        return {
          "Número": inv.invoice_number,
          "Tipo": inv.invoice_type ?? "",
          "Estado": statusLabel(inv.status),
          "Cliente": client?.company_name ?? "",
          "Correo de facturación": client?.billing_email ?? "",
          "Correo de contacto": client?.primary_contact_email ?? "",
          "Cuenta": one(inv.account)?.account_name ?? "",
          "Agencia": one(inv.agency)?.name ?? "",
          "Proyecto": one(inv.project)?.name ?? "",
          "Fecha de emisión": date(inv.issue_date),
          "Fecha de vencimiento": date(inv.due_date),
          "Plazo de pago (días)": num(inv.payment_terms),
          "Moneda": currency?.code ?? "",
          "Tipo de cambio": num(inv.exchange_rate),
          "Subtotal": num(inv.subtotal),
          "Descuento": num(inv.discount_amount),
          "Tasa de impuesto": num(inv.tax_rate),
          "Impuestos": num(inv.tax_amount),
          "Total": num(inv.total_amount),
          "Pagado": num(inv.paid_amount),
          "Saldo": num(inv.balance_due),
          "Uso CFDI": inv.cfdi_use ?? "",
          "Método de pago": inv.payment_method ?? "",
          "Banco": bank ? `${bank.bank_name ?? ""} ${bank.account_name ?? ""}`.trim() : "",
          "Referencia de pago": inv.payment_reference ?? "",
          "Fecha de pago": dateTime(inv.payment_date),
          "Notas de pago": inv.payment_notes ?? "",
          "Comprobante de pago": inv.payment_receipt_url ?? "",
          "Notas": inv.notes ?? "",
          "Notas internas": inv.internal_notes ?? "",
          "Correo enviado (último)": dateTime(inv.email_sent_at),
          "Correos enviados": num(inv.email_sent_count),
          "Último destinatario": inv.email_last_sent_to ?? "",
          "Creada": dateTime(inv.created_at),
          "Actualizada": dateTime(inv.updated_at),
        }
      })

      const stamp = new Date().toISOString().slice(0, 10)
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(invoiceRows), "Facturas")

      if (format === "csv") {
        XLSX.writeFile(workbook, `facturas-${stamp}.csv`, { bookType: "csv" })
      } else {
        const numberOf = new Map(ordered.map((inv) => [inv.id, inv.invoice_number]))
        const [items, payments] = await Promise.all([
          fetchInChunks(async (chunk) => {
            const { data, error } = await supabase
              .from("invoice_items")
              .select("*")
              .in("invoice_id", chunk)
              .order("sort_order", { ascending: true })
            if (error) throw error
            return data || []
          }),
          fetchInChunks(async (chunk) => {
            const { data, error } = await supabase
              .from("payments")
              .select(`*, currency:currencies(code), bank_account:bank_accounts(bank_name, account_name)`)
              .in("invoice_id", chunk)
              .order("payment_date", { ascending: true })
            if (error) throw error
            return data || []
          }),
        ])

        const itemRows = items.map((it: any) => ({
          "Factura": numberOf.get(it.invoice_id) ?? "",
          "Orden": num(it.sort_order),
          "Descripción": it.description ?? "",
          "Cantidad": num(it.quantity),
          "Precio unitario": num(it.unit_price),
          "Descuento %": num(it.discount_percentage),
          "Tasa de impuesto": num(it.tax_rate),
          "Subtotal": num(it.subtotal),
          "Impuestos": num(it.tax_amount),
          "Total": num(it.total),
        }))
        const paymentRows = payments.map((p: any) => {
          const bank = one(p.bank_account)
          return {
            "Factura": numberOf.get(p.invoice_id) ?? "",
            "Número de pago": p.payment_number ?? "",
            "Fecha de pago": date(p.payment_date),
            "Monto": num(p.amount),
            "Moneda": one(p.currency)?.code ?? "",
            "Tipo de cambio": num(p.exchange_rate),
            "Método": p.payment_method ?? "",
            "Referencia": p.reference_number ?? "",
            "Banco": bank ? `${bank.bank_name ?? ""} ${bank.account_name ?? ""}`.trim() : "",
            "Estado": p.status ?? "",
            "Notas": p.notes ?? "",
            "Registrado": dateTime(p.created_at),
          }
        })
        XLSX.utils.book_append_sheet(
          workbook,
          itemRows.length ? XLSX.utils.json_to_sheet(itemRows) : XLSX.utils.aoa_to_sheet([["Sin conceptos"]]),
          "Conceptos",
        )
        XLSX.utils.book_append_sheet(
          workbook,
          paymentRows.length ? XLSX.utils.json_to_sheet(paymentRows) : XLSX.utils.aoa_to_sheet([["Sin pagos"]]),
          "Pagos",
        )
        XLSX.writeFile(workbook, `facturas-${stamp}.xlsx`)
      }
      toast.success(`${invoiceRows.length} facturas exportadas`)
    } catch (error) {
      console.error("Error exporting invoices:", error)
      toast.error("No se pudo generar el archivo")
    } finally {
      setExporting(false)
    }
  }

  // Estado de la casilla "seleccionar todas" según lo que hay filtrado en pantalla.
  const filteredIds = filteredInvoices.map((i) => i.id)
  const selectedCount = filteredIds.filter((id) => selectedIds.has(id)).length
  const allSelected = filteredIds.length > 0 && selectedCount === filteredIds.length
  const someSelected = selectedCount > 0 && !allSelected

  const toggleAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        filteredIds.forEach((id) => next.delete(id))
      } else {
        filteredIds.forEach((id) => next.add(id))
      }
      return next
    })
  }

  const formatCurrency = (amount: number, currency?: { symbol: string; code: string } | null) => {
    const symbol = currency?.symbol || "$"
    return `${symbol}${Number(amount).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  }

  // Muestra un monto desglosado en MXN y USD, con ambos números del mismo tamaño.
  const renderMoneySplit = (amounts: { MXN: number; USD: number }, colorClass = "") => (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-baseline gap-1">
        <span className={`text-2xl font-bold ${colorClass}`}>
          ${amounts.MXN.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
        <span className="text-xs font-medium text-muted-foreground">MXN</span>
      </div>
      <div className="flex items-baseline gap-1">
        <span className={`text-2xl font-bold ${colorClass}`}>
          ${amounts.USD.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
        <span className="text-xs font-medium text-muted-foreground">USD</span>
      </div>
    </div>
  )

  const formatDate = (dateString: string | null) => {
    if (!dateString) return "-"
    const date = parseLocalDate(dateString)
    return date.toLocaleDateString("es-MX", { day: "2-digit", month: "short", year: "numeric" })
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Facturas y Pagos</h1>
          <p className="text-muted-foreground">
            Gestiona las facturas y pagos de tus clientes
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link href="/dashboard/invoices/workflow">
              <Settings className="mr-2 h-4 w-4" />
              Flujo de Trabajo
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/dashboard/invoices/third-party">
              <DollarSign className="mr-2 h-4 w-4" />
              Pago por Cuenta de Cliente
            </Link>
          </Button>
          <Button asChild>
            <Link href="/dashboard/invoices/new">
              <Plus className="mr-2 h-4 w-4" />
              Nueva Factura
            </Link>
          </Button>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Facturado</CardTitle>
            <FileText className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            {renderMoneySplit(totalByCur)}
            <p className="mt-1 text-xs text-muted-foreground">{filteredInvoices.length} facturas</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Por Cobrar</CardTitle>
            <Clock className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            {renderMoneySplit(pendingByCur, "text-amber-600")}
            <p className="mt-1 text-xs text-muted-foreground">Pendiente de pago</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Vencido</CardTitle>
            <AlertCircle className="h-4 w-4 text-destructive" />
          </CardHeader>
          <CardContent>
            {renderMoneySplit(overdueByCur, "text-destructive")}
            <p className="mt-1 text-xs text-muted-foreground">Requiere atención</p>
            <div className="mt-2 flex items-center gap-2">
              <Switch
                id="overdue-include-historical"
                checked={includeHistoricalOverdue}
                onCheckedChange={setIncludeHistoricalOverdue}
              />
              <Label htmlFor="overdue-include-historical" className="text-xs font-normal text-muted-foreground">
                Incluir históricas{historicalOverdueCount > 0 ? ` (${historicalOverdueCount})` : ""}
              </Label>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Cobrado</CardTitle>
            <CheckCircle className="h-4 w-4 text-green-600" />
          </CardHeader>
          <CardContent>
            {renderMoneySplit(paidByCur, "text-green-600")}
            <p className="mt-1 text-xs text-muted-foreground">Cobros completados</p>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
          <CardTitle>Filtros</CardTitle>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                disabled={loading || exporting || filteredInvoices.length === 0}
              >
                {exporting ? <Spinner className="mr-2 h-4 w-4" /> : <Download className="mr-2 h-4 w-4" />}
                Descargar ({filteredInvoices.length})
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => handleExport("xlsx")}>
                <FileSpreadsheet className="mr-2 h-4 w-4" />
                Excel (.xlsx)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => handleExport("csv")}>
                <FileText className="mr-2 h-4 w-4" />
                CSV (.csv)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-4 md:flex-row md:items-center">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Buscar por número, cliente o cuenta..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-9"
              />
            </div>
            <Select value={selectedAgency} onValueChange={setSelectedAgency}>
              <SelectTrigger className="w-full md:w-[200px]">
                <SelectValue placeholder="Agencia" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas las agencias</SelectItem>
                {agencies.map((agency) => (
                  <SelectItem key={agency.id} value={agency.id}>
                    {agency.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={selectedStatus} onValueChange={setSelectedStatus}>
              <SelectTrigger className="w-full md:w-[180px]">
                <SelectValue placeholder="Estado" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos los estados</SelectItem>
                {Object.entries(statusConfig).map(([key, config]) => (
                  <SelectItem key={key} value={key}>
                    {config.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={selectedIncomeType} onValueChange={setSelectedIncomeType}>
              <SelectTrigger className="w-full md:w-[200px]" aria-label="Tipo de ingreso">
                <SelectValue placeholder="Tipo de ingreso" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos los tipos</SelectItem>
                {INCOME_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {INCOME_TYPE_LABELS[type]}
                  </SelectItem>
                ))}
                <SelectItem value="unclassified">Sin clasificar</SelectItem>
              </SelectContent>
            </Select>
            <Select value={datePreset} onValueChange={setDatePreset}>
              <SelectTrigger className="w-full md:w-[180px]">
                <SelectValue placeholder="Periodo" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todo el tiempo</SelectItem>
                <SelectItem value="this_month">Este mes</SelectItem>
                <SelectItem value="last_month">Mes anterior</SelectItem>
                <SelectItem value="month">Mes específico</SelectItem>
                <SelectItem value="custom">Rango personalizado</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {(datePreset === "month" || datePreset === "custom") && (
            <div className="mt-4 flex flex-col gap-4 md:flex-row md:items-end">
              {datePreset === "month" && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="filter-month" className="text-xs text-muted-foreground">
                    Mes
                  </Label>
                  <Input
                    id="filter-month"
                    type="month"
                    value={selectedMonth}
                    onChange={(e) => setSelectedMonth(e.target.value)}
                    className="w-full md:w-[200px]"
                  />
                </div>
              )}
              {datePreset === "custom" && (
                <>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="filter-start" className="text-xs text-muted-foreground">
                      Desde
                    </Label>
                    <Input
                      id="filter-start"
                      type="date"
                      value={customStart}
                      onChange={(e) => setCustomStart(e.target.value)}
                      className="w-full md:w-[180px]"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="filter-end" className="text-xs text-muted-foreground">
                      Hasta
                    </Label>
                    <Input
                      id="filter-end"
                      type="date"
                      value={customEnd}
                      onChange={(e) => setCustomEnd(e.target.value)}
                      className="w-full md:w-[180px]"
                    />
                  </div>
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Bulk actions bar */}
      {selectedCount > 0 && (
        <Card className="border-primary/40 bg-primary/5">
          <CardContent className="flex flex-col gap-3 py-3 md:flex-row md:items-center md:justify-between">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span>
                {selectedCount} {selectedCount === 1 ? "factura seleccionada" : "facturas seleccionadas"}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-muted-foreground"
                onClick={() => setSelectedIds(new Set())}
              >
                Limpiar
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={bulkProcessing}
                onClick={() => handleBulkStatus("pending")}
              >
                <Clock className="mr-2 h-4 w-4" />
                Marcar Por Cobrar
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={bulkProcessing}
                onClick={() => handleBulkStatus("cancelled")}
              >
                <X className="mr-2 h-4 w-4" />
                Cancelar
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={bulkProcessing}
                onClick={() => setBulkDeleteOpen(true)}
              >
                {bulkProcessing ? (
                  <Spinner className="mr-2 h-4 w-4" />
                ) : (
                  <Trash2 className="mr-2 h-4 w-4" />
                )}
                Eliminar
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Table */}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Spinner className="h-8 w-8" />
            </div>
          ) : filteredInvoices.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <FileText className="h-12 w-12 text-muted-foreground/50 mb-4" />
              <h3 className="text-lg font-medium">No hay facturas</h3>
              <p className="text-muted-foreground mt-1">
                {searchTerm || selectedAgency !== "all" || selectedStatus !== "all" || hasDateFilter
                  ? "No se encontraron facturas con los filtros seleccionados"
                  : "Comienza creando tu primera factura"}
              </p>
              {!searchTerm && selectedAgency === "all" && selectedStatus === "all" && (
                <Button asChild className="mt-4">
                  <Link href="/dashboard/invoices/new">
                    <Plus className="mr-2 h-4 w-4" />
                    Nueva Factura
                  </Link>
                </Button>
              )}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={allSelected ? true : someSelected ? "indeterminate" : false}
                      onCheckedChange={toggleAll}
                      aria-label="Seleccionar todas las facturas"
                    />
                  </TableHead>
                  <TableHead>Número</TableHead>
                  <TableHead>Cliente / Cuenta</TableHead>
                  <TableHead>Agencia</TableHead>
                  <TableHead>Fecha</TableHead>
                  <TableHead>Vencimiento</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Saldo</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead className="w-[90px]">Enviar</TableHead>
                  <TableHead className="w-[80px]">Acciones</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredInvoices.map((invoice) => {
                  const status = statusConfig[invoice.status] || {
                    label: invoice.status || "Sin estado",
                    variant: "outline" as const,
                    icon: FileText,
                  }
                  const StatusIcon = status.icon
                  return (
                    <TableRow
                      key={invoice.id}
                      data-state={selectedIds.has(invoice.id) ? "selected" : undefined}
                    >
                      <TableCell>
                        <Checkbox
                          checked={selectedIds.has(invoice.id)}
                          onCheckedChange={() => toggleOne(invoice.id)}
                          aria-label={`Seleccionar factura ${invoice.invoice_number}`}
                        />
                      </TableCell>
                      <TableCell className="font-medium">
                        <Link
                          href={`/dashboard/invoices/${invoice.id}`}
                          className="text-primary underline-offset-4 hover:underline"
                        >
                          {invoice.invoice_number}
                        </Link>
                        {invoice.is_historical && (
                          <Badge variant="outline" className="ml-2" title="Factura previa a Orbit">
                            Histórica
                          </Badge>
                        )}
                        {invoice.third_party_payment_id && (
                          <Badge variant="outline" className="ml-2 border-amber-300 bg-amber-50 text-amber-800">
                            Pago de Tercero
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <div>
                          <div className="font-medium">{invoice.client?.company_name || "-"}</div>
                          {invoice.account && (
                            <div className="text-sm text-muted-foreground">{invoice.account.account_name}</div>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>{invoice.agency?.name || "-"}</TableCell>
                      <TableCell>{formatDate(invoice.issue_date)}</TableCell>
                      <TableCell>{formatDate(invoice.due_date)}</TableCell>
                      <TableCell className="text-right font-medium">
                        {formatCurrency(invoice.total_amount, invoice.currency)}
                      </TableCell>
                      <TableCell className="text-right">
                        <span
                          className={
                            Number(invoice.balance_due) > 0 ? "text-amber-600 font-medium" : "text-green-600"
                          }
                        >
                          {formatCurrency(invoice.balance_due, invoice.currency)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <Badge variant={status.variant} className="gap-1">
                          <StatusIcon className="h-3 w-3" />
                          {status.label}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="outline"
                          size="sm"
                          className="gap-1.5"
                          onClick={() => openSendModal(invoice)}
                          title={
                            invoice.email_sent_at
                              ? `Enviada ${formatDate(invoice.email_sent_at)}${invoice.email_sent_count ? ` · ${invoice.email_sent_count} ${invoice.email_sent_count === 1 ? "envío" : "envíos"}` : ""}`
                              : "Enviar factura al cliente"
                          }
                        >
                          <Send className="h-3.5 w-3.5" />
                          {invoice.email_sent_at ? (
                            <CheckCircle className="h-3.5 w-3.5 text-green-600" />
                          ) : null}
                        </Button>
                      </TableCell>
                      <TableCell>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon">
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem 
                              onClick={() => router.push(`/dashboard/invoices/${invoice.id}`)}
                              className="cursor-pointer"
                            >
                              <Eye className="mr-2 h-4 w-4" />
                              Ver Detalle
                            </DropdownMenuItem>
                            <DropdownMenuItem 
                              onClick={() => router.push(`/dashboard/invoices/${invoice.id}/edit`)}
                              className="cursor-pointer"
                            >
                              <Pencil className="mr-2 h-4 w-4" />
                              Editar
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => router.push(`/dashboard/invoices/new?clone=${invoice.id}`)}
                              className="cursor-pointer"
                            >
                              <Copy className="mr-2 h-4 w-4" />
                              Clonar
                            </DropdownMenuItem>
                            <DropdownMenuItem 
                              onClick={() => openStatusModal(invoice)}
                              className="cursor-pointer"
                            >
                              <RefreshCw className="mr-2 h-4 w-4" />
                              Cambiar Estado
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            {(invoice.status === "pending" || invoice.status === "overdue") && (
                              <DropdownMenuItem onClick={() => openPaymentModal(invoice)}>
                                <CreditCard className="mr-2 h-4 w-4" />
                                Registrar Pago
                              </DropdownMenuItem>
                            )}
                            {invoice.status !== "cancelled" && invoice.status !== "paid" && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem 
                                  onClick={() => handleStatusChange(invoice.id, "cancelled")}
                                  className="text-destructive"
                                >
                                  <X className="mr-2 h-4 w-4" />
                                  Cancelar Factura
                                </DropdownMenuItem>
                              </>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onClick={() => setDeleteInvoice(invoice)}
                              className="cursor-pointer text-destructive focus:text-destructive"
                            >
                              <Trash2 className="mr-2 h-4 w-4" />
                              Eliminar
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Bulk delete confirmation */}
      <AlertDialog open={bulkDeleteOpen} onOpenChange={(open) => !open && setBulkDeleteOpen(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar {selectedCount} {selectedCount === 1 ? "factura" : "facturas"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Se eliminarán permanentemente las facturas seleccionadas junto con sus líneas y pagos
              registrados. Esta acción no se puede deshacer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkProcessing}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                handleBulkDelete()
              }}
              disabled={bulkProcessing}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {bulkProcessing ? "Eliminando..." : "Eliminar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteInvoice} onOpenChange={(open) => !open && setDeleteInvoice(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar esta factura?</AlertDialogTitle>
            <AlertDialogDescription>
              Se eliminará permanentemente la factura{" "}
              <strong>{deleteInvoice?.invoice_number}</strong> junto con sus líneas y pagos
              registrados. Esta acción no se puede deshacer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                handleDeleteInvoice()
              }}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? "Eliminando..." : "Eliminar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Enviar factura por correo */}
      <Dialog open={sendModalOpen} onOpenChange={(open) => !sending && setSendModalOpen(open)}>
        <DialogContent className="sm:max-w-[540px]">
          <DialogHeader>
            <DialogTitle>Enviar factura por correo</DialogTitle>
            <DialogDescription>
              {sendInvoice && (
                <>
                  Se enviará el CFDI de la factura <strong>{sendInvoice.invoice_number}</strong> a{" "}
                  {sendInvoice.client?.company_name || "el cliente"}.
                </>
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {sendInvoice?.email_sent_at && (
              <div className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                Último envío: {formatDate(sendInvoice.email_sent_at)}
                {sendInvoice.email_last_sent_to ? ` a ${sendInvoice.email_last_sent_to}` : ""}
                {sendInvoice.email_sent_count ? ` · ${sendInvoice.email_sent_count} en total` : ""}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="send-to">{`Para * (máx. ${MAX_TO_RECIPIENTS}, separa con coma)`}</Label>
              <Input
                id="send-to"
                placeholder="cliente@empresa.com"
                value={sendTo}
                onChange={(e) => setSendTo(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="send-cc">{`CC (máx. ${MAX_CC_RECIPIENTS}, separa con coma)`}</Label>
              <Input
                id="send-cc"
                placeholder="copia@empresa.com, otra@empresa.com"
                value={sendCc}
                onChange={(e) => setSendCc(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="send-subject">Asunto</Label>
              <Input
                id="send-subject"
                value={sendSubject}
                onChange={(e) => setSendSubject(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="send-message">Mensaje (opcional)</Label>
              <Textarea
                id="send-message"
                rows={3}
                placeholder="Mensaje para el cliente..."
                value={sendMessage}
                onChange={(e) => setSendMessage(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="send-files">Archivos del CFDI (PDF y XML) *</Label>
              <Input
                id="send-files"
                type="file"
                multiple
                aria-describedby="send-files-help"
                onChange={(e) => setSendFiles(Array.from(e.target.files || []))}
              />
              <p id="send-files-help" className="text-xs text-muted-foreground">
                {`Adjunta al menos el PDF y el XML del CFDI timbrado. Puedes agregar otros archivos; en total pueden sumar como máximo ${MAX_ATTACHMENTS_TOTAL_LABEL} (límite temporal).`}
              </p>
              {sendCfdiError && (
                <p className="text-xs font-medium text-destructive">{sendCfdiError}</p>
              )}
              {sendFiles.length > 0 && (
                <>
                  <ul className="space-y-1 text-sm text-muted-foreground">
                    {sendFiles.map((file, index) => (
                      <li key={index} className="flex items-center gap-2">
                        <Paperclip className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{file.name}</span>
                        <span className="ml-auto shrink-0 text-xs">{formatBytes(file.size)}</span>
                      </li>
                    ))}
                  </ul>
                  <p
                    className={
                      sendFilesTotal > MAX_ATTACHMENTS_TOTAL_BYTES
                        ? "text-xs font-medium text-destructive"
                        : "text-xs text-muted-foreground"
                    }
                    role={sendFilesTotal > MAX_ATTACHMENTS_TOTAL_BYTES ? "alert" : undefined}
                  >
                    {sendFilesTotal > MAX_ATTACHMENTS_TOTAL_BYTES
                      ? attachmentsTooLargeMessage(sendFilesTotal)
                      : `Total: ${formatBytes(sendFilesTotal)} de ${MAX_ATTACHMENTS_TOTAL_LABEL}`}
                  </p>
                </>
              )}
            </div>

            <div className="flex items-start gap-2">
              <Checkbox
                id="send-include-summary"
                checked={sendIncludeSummary}
                onCheckedChange={(checked) => setSendIncludeSummary(checked === true)}
                className="mt-0.5"
              />
              <div className="space-y-1">
                <Label htmlFor="send-include-summary" className="font-normal">
                  Adjuntar también el resumen generado por Orbit
                </Label>
                <p className="text-xs text-muted-foreground">
                  Documento informativo en PDF. No es un CFDI.
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
            {sendDisabledReason && !sending && (
              <p
                id="send-disabled-reason"
                role="status"
                className="text-xs font-medium text-destructive sm:mr-auto sm:max-w-[60%]"
              >
                {sendDisabledReason}
              </p>
            )}
            <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setSendModalOpen(false)} disabled={sending}>
              Cancelar
            </Button>
            <Button
              onClick={handleSendEmail}
              disabled={sending || !!sendDisabledReason}
              aria-describedby={sendDisabledReason ? "send-disabled-reason" : undefined}
              className="gap-2"
            >
              {sending ? (
                <>
                  <Spinner className="h-4 w-4" />
                  Enviando...
                </>
              ) : (
                <>
                  <Send className="h-4 w-4" />
                  Enviar
                </>
              )}
            </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Payment Registration Modal */}
      <Dialog open={paymentModalOpen} onOpenChange={setPaymentModalOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Registrar Pago</DialogTitle>
            <DialogDescription>
              {selectedInvoice && (
                <>
                  Factura <strong>{selectedInvoice.invoice_number}</strong> - Total: {formatCurrency(selectedInvoice.total_amount, selectedInvoice.currency)}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="status">Nuevo Estado</Label>
              <Select
                value={paymentData.status}
                onValueChange={(value) => setPaymentData({ ...paymentData, status: value })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="paid">Cobrado</SelectItem>
                  <SelectItem value="pending">Por Cobrar</SelectItem>
                  <SelectItem value="overdue">Vencido</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {paymentData.status === "paid" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="payment_date">Fecha de Pago</Label>
                  <Input
                    id="payment_date"
                    type="date"
                    min={MIN_RECORD_DATE}
                    max={MAX_RECORD_DATE}
                    value={paymentData.payment_date}
                    onChange={(e) => setPaymentData({ ...paymentData, payment_date: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="bank_account_id">Cuenta Bancaria de Ingreso *</Label>
                  <Select
                    value={paymentData.bank_account_id}
                    onValueChange={(value) => setPaymentData({ ...paymentData, bank_account_id: value })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Seleccionar cuenta bancaria..." />
                    </SelectTrigger>
                    <SelectContent>
                      {bankAccounts.length === 0 ? (
                        <div className="py-4 text-center text-sm text-muted-foreground">
                          No hay cuentas bancarias configuradas para esta agencia
                        </div>
                      ) : (
                        bankAccounts.map((bank) => (
                          <SelectItem key={bank.id} value={bank.id}>
                            <div className="flex items-center gap-2">
                              <Landmark className="h-4 w-4" />
                              <span>{bank.account_name || bank.bank_name}</span>
                              {bank.account_number && (
                                <span className="text-muted-foreground">****{bank.account_number.slice(-4)}</span>
                              )}
                            </div>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    El monto se sumará al saldo de esta cuenta
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="payment_method">Método de Pago</Label>
                  <Select
                    value={paymentData.payment_method}
                    onValueChange={(value) => setPaymentData({ ...paymentData, payment_method: value })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="transfer">Transferencia Bancaria</SelectItem>
                      <SelectItem value="cash">Efectivo</SelectItem>
                      <SelectItem value="check">Cheque</SelectItem>
                      <SelectItem value="credit_card">Tarjeta de Crédito</SelectItem>
                      <SelectItem value="debit_card">Tarjeta de Débito</SelectItem>
                      <SelectItem value="paypal">PayPal</SelectItem>
                      <SelectItem value="other">Otro</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="payment_reference">Referencia de Pago *</Label>
                  <Input
                    id="payment_reference"
                    placeholder="Ej: TRF-123456, CHQ-789"
                    value={paymentData.payment_reference}
                    onChange={(e) => setPaymentData({ ...paymentData, payment_reference: e.target.value })}
                  />
                  <p className="text-xs text-muted-foreground">
                    Número de transferencia, cheque o referencia bancaria
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="receipt">Comprobante de Pago</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="receipt"
                      type="file"
                      accept="image/*,.pdf"
                      onChange={(e) => setReceiptFile(e.target.files?.[0] || null)}
                      className="flex-1"
                    />
                    {receiptFile && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => setReceiptFile(null)}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                  {receiptFile && (
                    <p className="text-xs text-muted-foreground">
                      Archivo seleccionado: {receiptFile.name}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="payment_notes">Notas (Opcional)</Label>
                  <Textarea
                    id="payment_notes"
                    placeholder="Notas adicionales sobre el pago..."
                    value={paymentData.payment_notes}
                    onChange={(e) => setPaymentData({ ...paymentData, payment_notes: e.target.value })}
                    rows={3}
                  />
                </div>
              </>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setPaymentModalOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={handlePaymentSubmit} disabled={uploading}>
              {uploading ? (
                <>
                  <Spinner className="mr-2 h-4 w-4" />
                  Procesando...
                </>
              ) : (
                <>
                  <CheckCircle className="mr-2 h-4 w-4" />
                  Confirmar
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Change Status Modal */}
      <Dialog open={statusModalOpen} onOpenChange={setStatusModalOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Cambiar Estado de Factura</DialogTitle>
            <DialogDescription>
              {statusInvoice && (
                <>
                  Factura <strong>{statusInvoice.invoice_number}</strong>
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="new_status">Nuevo Estado</Label>
              <Select
                value={newStatus}
                onValueChange={setNewStatus}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Seleccionar estado" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="pending">
                    <div className="flex items-center">
                      <Clock className="mr-2 h-4 w-4 text-yellow-500" />
                      Por Cobrar
                    </div>
                  </SelectItem>
                  <SelectItem value="paid">
                    <div className="flex items-center">
                      <CheckCircle className="mr-2 h-4 w-4 text-green-500" />
                      Cobrado
                    </div>
                  </SelectItem>
                  <SelectItem value="overdue">
                    <div className="flex items-center">
                      <AlertCircle className="mr-2 h-4 w-4 text-red-500" />
                      Vencido
                    </div>
                  </SelectItem>
                  <SelectItem value="cancelled">
                    <div className="flex items-center">
                      <X className="mr-2 h-4 w-4 text-gray-500" />
                      Cancelado
                    </div>
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {statusInvoice && isStatusChangeBlocked(statusInvoice, newStatus) && (
              <div role="alert" className="flex gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                <p>{HAS_PAYMENTS_MESSAGE}</p>
              </div>
            )}

            {statusInvoice && newStatus !== statusInvoice.status && (
              <div className="p-3 bg-muted rounded-lg text-sm">
                <p className="text-muted-foreground">
                  Estado actual: <strong>{statusConfig[statusInvoice.status]?.label || statusInvoice.status}</strong>
                </p>
                <p className="text-muted-foreground mt-1">
                  Nuevo estado: <strong>{statusConfig[newStatus]?.label || newStatus}</strong>
                </p>
              </div>
            )}

            {newStatus === "paid" && (
              <>
                <div className="border-t pt-4 mt-4">
                  <p className="text-sm font-medium mb-3 flex items-center gap-2">
                    <Landmark className="h-4 w-4" />
                    Información de Pago
                  </p>
                </div>

                <div className="space-y-2">
                  <Label>Cuenta Bancaria de Ingreso *</Label>
                  <Select
                    value={statusPaymentData.bank_account_id}
                    onValueChange={(value) => setStatusPaymentData({ ...statusPaymentData, bank_account_id: value })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Seleccionar cuenta bancaria..." />
                    </SelectTrigger>
                    <SelectContent>
                      {statusBankAccounts.length === 0 ? (
                        <div className="py-4 text-center text-sm text-muted-foreground">
                          No hay cuentas bancarias configuradas
                        </div>
                      ) : (
                        statusBankAccounts.map((bank) => (
                          <SelectItem key={bank.id} value={bank.id}>
                            <div className="flex items-center gap-2">
                              <Landmark className="h-4 w-4" />
                              <span>{bank.account_name || bank.bank_name}</span>
                              {bank.account_number && (
                                <span className="text-muted-foreground">****{bank.account_number.slice(-4)}</span>
                              )}
                            </div>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Fecha de Pago</Label>
                  <Input
                    type="date"
                    min={MIN_RECORD_DATE}
                    max={MAX_RECORD_DATE}
                    value={statusPaymentData.payment_date}
                    onChange={(e) => setStatusPaymentData({ ...statusPaymentData, payment_date: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <Label>Método de Pago</Label>
                  <Select
                    value={statusPaymentData.payment_method}
                    onValueChange={(value) => setStatusPaymentData({ ...statusPaymentData, payment_method: value })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="transfer">Transferencia Bancaria</SelectItem>
                      <SelectItem value="cash">Efectivo</SelectItem>
                      <SelectItem value="check">Cheque</SelectItem>
                      <SelectItem value="credit_card">Tarjeta de Crédito</SelectItem>
                      <SelectItem value="debit_card">Tarjeta de Débito</SelectItem>
                      <SelectItem value="other">Otro</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Referencia de Pago *</Label>
                  <Input
                    placeholder="Ej: TRF-123456, CHQ-789"
                    value={statusPaymentData.payment_reference}
                    onChange={(e) => setStatusPaymentData({ ...statusPaymentData, payment_reference: e.target.value })}
                  />
                </div>
              </>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setStatusModalOpen(false)}>
              Cancelar
            </Button>
            <Button 
              onClick={handleConfirmStatusChange} 
              disabled={
                !newStatus ||
                (!!statusInvoice && isStatusChangeBlocked(statusInvoice, newStatus)) ||
                (newStatus === "paid" && (!statusPaymentData.bank_account_id || !statusPaymentData.payment_reference))
              }
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              Cambiar Estado
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
