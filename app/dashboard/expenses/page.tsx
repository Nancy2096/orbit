"use client"

import { useEffect, useRef, useState } from "react"
import { useTabParam } from "@/hooks/use-tab-param"
import Link from "next/link"
import { createClient } from "@/lib/supabase/client"
import { upload } from "@vercel/blob/client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE, MAX_RECORD_DATE } from "@/lib/date-limits"
import { PaymentDateField, getPaymentDateError } from "@/components/finance/payment-date-dialog"
import { formatDateOnly, todayInMexicoCity } from "@/lib/date-mx"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import * as XLSX from "xlsx"
import { syncExpenseBankMovement, EXPENSE_MOVEMENT_SOURCE } from "@/lib/expense-bank-movement"
import { bankAccountGroupKey } from "@/lib/bank-account-identity"
import {
  PAYMENT_RECEIPT_ACCEPT,
  PAYMENT_RECEIPT_REQUIRED,
  isMissingPaymentReceipt,
  uploadExpensePaymentReceipt,
  validatePaymentReceiptFile,
} from "@/lib/expense-payment-receipt"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { 
  FileSpreadsheet,
  Plus, 
  Search, 
  Receipt, 
  Pencil,
  Eye, 
  Trash2, 
  DollarSign, 
  TrendingDown, 
  Calendar, 
  FolderTree,
  Building2,
  AlertCircle,
  CheckCircle,
  Clock,
  XCircle,
  UserCheck,
  Send,
  History,
  Upload,
  FileText,
  Wallet,
  Download,
  X
} from "lucide-react"

interface ExpenseCategory {
  id: string
  name: string
  description: string | null
  expense_type: string
  is_active: boolean
  agency_id: string | null
}

interface Expense {
  id: string
  expense_number: string
  third_party_payment_id?: string | null
  expense_date: string
  start_date: string | null
  end_date: string | null
  receipt_url: string | null
  is_operational: boolean | null
  account_id: string | null
  description: string
  amount: number
  tax_amount: number
  total_amount: number
  status: string
  vendor_name: string | null
  invoice_number: string | null
  payment_method: string | null
  payment_date: string | null
  notes: string | null
  approval_status: string
  requested_by_id: string | null
  approved_by_id: string | null
  approved_at: string | null
  rejection_reason: string | null
  created_at: string | null
  bank_account_id: string | null
  payment_receipt_url: string | null
  payment_receipt_uploaded_at: string | null
  category: { id: string; name: string; expense_type?: string | null } | null
  agency: { id: string; name: string } | null
  currency: { id: string; code: string; symbol: string } | null
  project: { id: string; name: string } | null
  requested_by: { id: string; first_name: string; last_name: string } | null
  approved_by: { id: string; first_name: string; last_name: string } | null
}

interface Staff {
  id: string
  first_name: string
  last_name: string
  reports_to_id: string | null
}

interface Agency {
  id: string
  name: string
}

interface Client {
  id: string
  company_name: string
  agency_id: string
}

interface Project {
  id: string
  name: string
  account_id: string | null
  client_id: string | null
}

interface Account {
  id: string
  account_name: string
  agency_id: string
  client_id: string | null
}

interface Currency {
  id: string
  code: string
  symbol: string
}

interface BankAccount {
  id: string
  agency_id: string
  bank_name: string
  account_name: string
  account_number: string | null
  current_balance: number | null
  is_shared: boolean
  is_active: boolean
}

const statusConfig: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  draft: { label: "Borrador", variant: "secondary" },
  pending: { label: "Pendiente", variant: "outline" },
  approved: { label: "Aprobado", variant: "default" },
  paid: { label: "Pagado", variant: "default" },
  rejected: { label: "Rechazado", variant: "destructive" },
}

const paymentMethods: Record<string, string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  credit_card: "Tarjeta de Crédito",
  debit_card: "Tarjeta de Débito",
  check: "Cheque",
  petty_cash: "Caja Chica",
  other: "Otro",
}

export default function ExpensesPage() {
  const [expenses, setExpenses] = useState<Expense[]>([])
  const [categories, setCategories] = useState<ExpenseCategory[]>([])
  const [formCategories, setFormCategories] = useState<ExpenseCategory[]>([])
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [clients, setClients] = useState<Client[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [currencies, setCurrencies] = useState<Currency[]>([])
  const [vendors, setVendors] = useState<{ id: string; name: string }[]>([])
  const [staffList, setStaffList] = useState<Staff[]>([])
  const [approversList, setApproversList] = useState<Staff[]>([])
  const [currentUserStaff, setCurrentUserStaff] = useState<Staff | null>(null)
  const [canChangeRequester, setCanChangeRequester] = useState(false)
  const [loading, setLoading] = useState(true)
  const [searchTerm, setSearchTerm] = useState("")
  const [selectedAgency, setSelectedAgency] = useState<string>("all")
  const [selectedCategory, setSelectedCategory] = useState<string>("all")
  const [selectedStatus, setSelectedStatus] = useState<string>("all")
  const [dateFrom, setDateFrom] = useState<string>("")
  const [dateTo, setDateTo] = useState<string>("")
  const [activeTab, setActiveTab] = useTabParam("expenses")

  // Selección múltiple de gastos para exportar a XLS.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [downloadingXls, setDownloadingXls] = useState(false)
  
  // Approval dialog
  const [showApprovalDialog, setShowApprovalDialog] = useState(false)
  const [selectedExpenseForApproval, setSelectedExpenseForApproval] = useState<Expense | null>(null)
  const [approvalAction, setApprovalAction] = useState<"approve" | "reject">("approve")
  const [rejectionReason, setRejectionReason] = useState("")

  // Diálogo de pago (aprobado -> pagado): elige el banco de salida.
  const [showPaymentDialog, setShowPaymentDialog] = useState(false)
  const [selectedExpenseForPayment, setSelectedExpenseForPayment] = useState<Expense | null>(null)
  const [paymentBankAccounts, setPaymentBankAccounts] = useState<BankAccount[]>([])
  const [selectedPaymentBankId, setSelectedPaymentBankId] = useState<string>("")
  const [paymentDate, setPaymentDate] = useState<string>(() => todayInMexicoCity())
  const [paymentInvoiceNumber, setPaymentInvoiceNumber] = useState("")
  const [paymentReceiptFile, setPaymentReceiptFile] = useState<File | null>(null)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const supabase = createClient()

  // Dialogs
  const [showExpenseDialog, setShowExpenseDialog] = useState(false)
  const [showCategoryDialog, setShowCategoryDialog] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null)
  const [editingCategory, setEditingCategory] = useState<ExpenseCategory | null>(null)

  // Stats
  const [stats, setStats] = useState({
    totalApproved: 0,
    thisMonth: 0,
    pending: 0,
    byType: [] as { type: string; total: number }[],
  })

  // New expense form
  const [expenseForm, setExpenseForm] = useState({
    agency_id: "",
    category_id: "",
    client_id: "",
    project_id: "",
    account_id: "",
    is_operational: false,
    vendor_id: "",
    requested_by_id: "",
    approver_id: "",
    start_date: new Date().toISOString().split("T")[0],
    end_date: new Date().toISOString().split("T")[0],
    description: "",
    amount: 0,
    tax_amount: 0,
    vendor_name: "",
    invoice_number: "",
    payment_method: "",
    payment_date: "",
    currency_id: "",
    notes: "",
    status: "pending",
    receipt_url: "",
  })

  // Estado de subida del comprobante/factura del gasto.
  const [uploadingReceipt, setUploadingReceipt] = useState(false)
  const receiptInputRef = useRef<HTMLInputElement>(null)

  // Previsualización del número consecutivo que tendrá el gasto al registrarse.
  const [previewNumber, setPreviewNumber] = useState("")

  // Tipos de gasto alineados con los rubros de "Objetivos Financieros" de la agencia.
  // Si cambian los nombres allá, deben cambiar aquí también.
  const expenseTypes = [
    { value: "fixed", label: "Gastos Operativos fijos" },
    { value: "variable", label: "Gastos Operativos Variables" },
    { value: "marketing", label: "Marketing y Ventas" },
    { value: "financial", label: "Impuestos y Pagos Financieros" },
  ]

  // New category form
  const [categoryForm, setCategoryForm] = useState({
    name: "",
    description: "",
    expense_type: "variable",
    agency_id: "",
    is_active: true,
  })

  useEffect(() => {
    fetchCurrentUserStaff()
    fetchAgencies()
    fetchCurrencies()
    fetchCategories()
    fetchExpenses()
  }, [selectedAgency, selectedCategory, selectedStatus])

  const fetchCurrentUserStaff = async () => {
    // Get current authenticated user
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    const { data: userRow } = await supabase
      .from("users")
      .select("role:roles(name)")
      .eq("id", user.id)
      .maybeSingle()
    const userRole = userRow ? (Array.isArray(userRow.role) ? userRow.role[0] : userRow.role) : null
    const roleName = (userRole as { name?: string } | null)?.name
    setCanChangeRequester(roleName === "superadmin" || roleName === "finanzas")

    // Find staff record linked to this user
    const { data: staffData } = await supabase
      .from("staff")
      .select("id, first_name, last_name, reports_to_id, agency_id")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .single()

    if (staffData) {
      setCurrentUserStaff(staffData)
      // Prellenar el solicitante con el usuario logueado SOLO si no se está
      // editando un gasto existente. Al editar, se conserva el solicitante
      // original del gasto para no reasignarlo al usuario actual.
      setExpenseForm(prev => {
        if (editingExpense) return prev
        return {
          ...prev,
          agency_id: staffData.agency_id || prev.agency_id,
          requested_by_id: staffData.id,
        }
      })
    }
  }

  useEffect(() => {
    if (expenseForm.agency_id) {
      fetchFormCategoriesByAgency(expenseForm.agency_id)
      fetchClientsByAgency(expenseForm.agency_id)
      fetchProjectsByAgency(expenseForm.agency_id)
      fetchAccountsByAgency(expenseForm.agency_id)
      fetchVendorsByAgency(expenseForm.agency_id)
      fetchStaffByAgency(expenseForm.agency_id)
    } else {
      // Reset agency-dependent lists when no agency selected
      setFormCategories([])
      setClients([])
      setProjects([])
      setAccounts([])
      setVendors([])
      setStaffList([])
    }
  }, [expenseForm.agency_id])

  // La lista de aprobadores depende del SOLICITANTE (cadena de mando por
  // reports_to_id), NO de la agencia: los jefes pueden ser globales
  // (agency_id nulo, ej. Director General, Directora de Operaciones). Por eso
  // se resuelve de forma independiente al agency_id seleccionado.
  // Se recalcula cuando cambia el solicitante Y también al abrir el diálogo:
  // resetExpenseForm() vacía approversList pero mantiene el mismo requested_by_id
  // (el usuario logeado), por lo que sin depender de showExpenseDialog el efecto
  // no volvía a dispararse y la lista quedaba vacía ("Solicitar aprobación a").
  useEffect(() => {
    if (!showExpenseDialog) return
    if (expenseForm.requested_by_id) {
      fetchApproversForStaff(expenseForm.requested_by_id, expenseForm.agency_id)
    } else {
      setApproversList([])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expenseForm.requested_by_id, showExpenseDialog])

  // Al abrir el formulario de un gasto nuevo con agencia seleccionada, se
  // consulta (SIN reservar) el siguiente número consecutivo como referencia.
  // El folio real se reserva atómicamente al guardar, no al previsualizar,
  // para no consumir números si el usuario cierra sin guardar.
  useEffect(() => {
    if (showExpenseDialog && !editingExpense && expenseForm.agency_id) {
      supabase
        .rpc("peek_expense_folio", { p_agency_id: expenseForm.agency_id })
        .then(({ data }) => setPreviewNumber(formatExpenseFolio(Number(data ?? 0) + 1)))
    } else if (!showExpenseDialog) {
      setPreviewNumber("")
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showExpenseDialog, editingExpense, expenseForm.agency_id])

  const fetchAgencies = async () => {
    const { data } = await supabase.from("agencies").select("id, name").eq("is_active", true).order("name")
    if (data) setAgencies(data)
  }

  const fetchCurrencies = async () => {
    const { data } = await supabase.from("currencies").select("id, code, symbol").eq("is_active", true)
    if (data) {
      setCurrencies(data)
      const mxn = data.find(c => c.code === "MXN")
      if (mxn) setExpenseForm(prev => ({ ...prev, currency_id: mxn.id }))
    }
  }

  const fetchCategories = async () => {
    const { data } = await supabase
      .from("expense_categories")
      .select("id, name, description, expense_type, is_active, agency_id")
      .order("name")
    if (data) setCategories(data)
  }

  const fetchFormCategoriesByAgency = async (agencyId: string) => {
    // Get categories that are global (no agency_id) or belong to this agency
    const { data } = await supabase
      .from("expense_categories")
      .select("id, name, description, expense_type, is_active, agency_id")
      .or(`agency_id.is.null,agency_id.eq.${agencyId}`)
      .eq("is_active", true)
      .order("name")
    if (data) setFormCategories(data)
  }

  const fetchClientsByAgency = async (agencyId: string) => {
    const { data } = await supabase
      .from("clients")
      .select("id, company_name, agency_id")
      .eq("agency_id", agencyId)
      .eq("status", "active")
      .order("company_name")
    if (data) setClients(data)
  }

  const fetchProjectsByAgency = async (agencyId: string) => {
    // Los proyectos no tienen agency_id ni client_id directo: se relacionan con el
    // cliente a través de la cuenta (projects.account_id -> accounts.client_id/agency_id).
    const { data } = await supabase
      .from("projects")
      .select("id, name, account_id, account:accounts!inner(client_id, agency_id)")
      .eq("account.agency_id", agencyId)
      .order("name")
    if (data) {
      setProjects(
        data.map((p: Record<string, unknown>) => {
          const acc = Array.isArray(p.account) ? p.account[0] : p.account
          return {
            id: p.id as string,
            name: p.name as string,
            account_id: (p.account_id as string) || null,
            client_id: (acc?.client_id as string) || null,
          }
        })
      )
    }
  }

  const fetchAccountsByAgency = async (agencyId: string) => {
    const { data } = await supabase
      .from("accounts")
      .select("id, account_name, agency_id, client_id")
      .eq("agency_id", agencyId)
      .eq("status", "active")
      .order("account_name")
    if (data) setAccounts(data)
  }

  const fetchVendorsByAgency = async (agencyId: string) => {
    const { data } = await supabase
      .from("vendors")
      .select("id, name")
      .or(`agency_id.is.null,agency_id.eq.${agencyId}`)
      .eq("is_active", true)
      .order("name")
    if (data) setVendors(data)
  }

  const fetchStaffByAgency = async (agencyId: string) => {
    const { data } = await supabase
      .from("staff")
      .select("id, first_name, last_name, reports_to_id")
      .eq("agency_id", agencyId)
      .eq("is_active", true)
      .order("first_name")
    if (data) setStaffList(data)
  }

const fetchApproversForStaff = async (staffId: string, _agencyId: string) => {
    // Traemos TODO el staff activo (sin filtrar por agencia): los puestos más
    // altos (Director General, Directora de Operaciones) tienen agency_id nulo
    // y no aparecerían al filtrar por una agencia específica. La cadena de
    // aprobación se construye siguiendo reports_to_id, que es explícito.
    const { data: allStaffRaw } = await supabase
      .from("staff")
      .select("id, first_name, last_name, reports_to_id, position:positions(sort_order)")
      .eq("is_active", true)

    if (!allStaffRaw || allStaffRaw.length === 0) {
      setApproversList([])
      return
    }

    type StaffWithPosition = Staff & { position?: { sort_order: number | null } | { sort_order: number | null }[] | null }
    const allStaff = allStaffRaw as unknown as StaffWithPosition[]

    // El sort_order del puesto define la jerarquía (0 = más alto). Supabase
    // puede devolver la relación como objeto o como arreglo.
    const getSortOrder = (s: StaffWithPosition): number => {
      const pos = Array.isArray(s.position) ? s.position[0] : s.position
      return typeof pos?.sort_order === "number" ? pos.sort_order : Number.POSITIVE_INFINITY
    }

    const currentStaff = allStaff.find(s => s.id === staffId)
    if (!currentStaff) {
      setApproversList([])
      return
    }

    // Empleado CON jefe: se arma la cadena de mando hacia arriba.
    if (currentStaff.reports_to_id) {
      const approvers: Staff[] = []
      let currentSupervisorId: string | null = currentStaff.reports_to_id
      while (currentSupervisorId) {
        const supervisor = allStaff.find(s => s.id === currentSupervisorId)
        if (supervisor && !approvers.find(a => a.id === supervisor.id)) {
          approvers.push(supervisor)
          currentSupervisorId = supervisor.reports_to_id
        } else {
          break
        }
      }
      setApproversList(approvers)
      setExpenseForm(prev => ({ ...prev, approver_id: currentStaff.reports_to_id || "" }))
      return
    }

    // Empleado SIN jefe (puesto más alto, ej. Director General): mostramos los
    // dos puestos más altos: él mismo y el siguiente nivel jerárquico (ej.
    // Directora de Operaciones). Puede aprobar sus propios gastos.
    const ownOrder = getSortOrder(currentStaff)
    const nextOrder = allStaff
      .map(getSortOrder)
      .filter(o => Number.isFinite(o) && o > ownOrder)
      .sort((a, b) => a - b)[0]
    const nextLevelStaff = nextOrder !== undefined
      ? allStaff.filter(s => getSortOrder(s) === nextOrder && s.id !== currentStaff.id)
      : []

    setApproversList([currentStaff, ...nextLevelStaff])
    setExpenseForm(prev => ({ ...prev, approver_id: currentStaff.id }))
  }

  const fetchExpenses = async () => {
    setLoading(true)
    let query = supabase
      .from("expenses")
      .select(`
        *,
        category:expense_categories(id, name, expense_type),
        agency:agencies(id, name),
        currency:currencies(id, code, symbol),
        project:projects(id, name),
        requested_by:staff!expenses_requested_by_id_fkey(id, first_name, last_name),
        approved_by:staff!expenses_approved_by_id_fkey(id, first_name, last_name)
      `)
      .order("created_at", { ascending: false })

    if (selectedAgency !== "all") {
      query = query.eq("agency_id", selectedAgency)
    }
    if (selectedCategory !== "all") {
      query = query.eq("category_id", selectedCategory)
    }
    if (selectedStatus !== "all") {
      query = query.eq("status", selectedStatus)
    }

    const { data, error } = await query

    if (!error) {
      setExpenses(data || [])
      calculateStats(data || [])
    }
    setLoading(false)
  }

  const calculateStats = (expensesData: Expense[]) => {
    const now = new Date()
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1)

    // El total gastado considera únicamente los gastos aprobados.
    const approved = expensesData.filter(e => e.status === "approved")
    const totalApproved = approved.reduce((sum, e) => sum + Number(e.total_amount), 0)
    const thisMonth = approved
      .filter(e => new Date(e.expense_date) >= thisMonthStart)
      .reduce((sum, e) => sum + Number(e.total_amount), 0)
    const pending = expensesData
      .filter(e => e.status === "pending")
      .reduce((sum, e) => sum + Number(e.total_amount), 0)

    // Acumulado por tipo de gasto (solo aprobados).
    const typeMap = new Map<string, number>()
    approved.forEach(e => {
      const type = e.category?.expense_type || "sin_tipo"
      typeMap.set(type, (typeMap.get(type) || 0) + Number(e.total_amount))
    })
    const byType = Array.from(typeMap.entries()).map(([type, total]) => ({ type, total }))

    setStats({ totalApproved, thisMonth, pending, byType })
  }

  const filteredExpenses = expenses.filter((expense) => {
    const searchLower = searchTerm.toLowerCase()
    const matchesSearch =
      expense.expense_number?.toLowerCase().includes(searchLower) ||
      expense.description?.toLowerCase().includes(searchLower) ||
      expense.vendor_name?.toLowerCase().includes(searchLower) ||
      expense.category?.name?.toLowerCase().includes(searchLower)

    // Filtro por rango de fechas sobre la Fecha de Registro (created_at).
    let matchesDate = true
    if ((dateFrom || dateTo) && expense.created_at) {
      const created = new Date(expense.created_at)
      if (dateFrom) {
        const from = new Date(dateFrom)
        from.setHours(0, 0, 0, 0)
        if (created < from) matchesDate = false
      }
      if (dateTo) {
        const to = new Date(dateTo)
        to.setHours(23, 59, 59, 999)
        if (created > to) matchesDate = false
      }
    } else if (dateFrom || dateTo) {
      // Si hay filtro de fecha pero el gasto no tiene created_at, se excluye.
      matchesDate = false
    }

    return matchesSearch && matchesDate
  })

  const filteredCategories = categories.filter((category) => {
    const searchLower = searchTerm.toLowerCase()
    return (
      category.name?.toLowerCase().includes(searchLower) ||
      category.code?.toLowerCase().includes(searchLower)
    )
  })

  const formatCurrency = (amount: number, currency?: { symbol: string } | null) => {
    const symbol = currency?.symbol || "$"
    return `${symbol}${Number(amount).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  }

  const formatDate = (dateString: string | null) => {
    if (!dateString) return "-"
    return new Date(dateString).toLocaleDateString("es-MX", { day: "2-digit", month: "short", year: "numeric" })
  }

  // Fecha y hora de registro (cuando se hizo la solicitud del gasto).
  const formatDateTime = (dateString: string | null) => {
    if (!dateString) return "-"
    return new Date(dateString).toLocaleString("es-MX", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
  }

  // --- Selección múltiple + exportación a XLS ---
  const allVisibleSelected =
    filteredExpenses.length > 0 && filteredExpenses.every((e) => selectedIds.has(e.id))

  // Seleccionados que además están visibles bajo los filtros/búsqueda actuales.
  const visibleSelectedCount = filteredExpenses.filter((e) => selectedIds.has(e.id)).length

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) {
        filteredExpenses.forEach((e) => next.delete(e.id))
      } else {
        filteredExpenses.forEach((e) => next.add(e.id))
      }
      return next
    })
  }

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const xlsDateTime = (v: string | null) => (v ? new Date(v).toLocaleString("es-MX") : "")

  // Exporta toda la información detallada de los gastos seleccionados a un XLS:
  // una hoja "Gastos" con todos los campos y una hoja "Historial" con los
  // movimientos registrados de cada gasto (pagos, comprobantes, cambios, etc.).
  const handleDownloadXls = () => {
    // Respetar los filtros activos: exportar solo los gastos seleccionados
    // que además estén visibles bajo los filtros/búsqueda actuales.
    const visibleIds = new Set(filteredExpenses.map((e) => e.id))
    const ids = Array.from(selectedIds).filter((id) => visibleIds.has(id))
    return exportExpenses(ids, "xls")
  }

  const handleExportFiltered = (format: "xlsx" | "csv") =>
    exportExpenses(filteredExpenses.map((e) => e.id), format)

  // Supabase manda los ids en la URL: se consultan en lotes para no exceder su longitud.
  const fetchInChunks = async (ids: string[], fetchChunk: (chunk: string[]) => Promise<any[]>) => {
    const CHUNK = 150
    const results: any[] = []
    for (let i = 0; i < ids.length; i += CHUNK) {
      results.push(...(await fetchChunk(ids.slice(i, i + CHUNK))))
    }
    return results
  }

  const exportExpenses = async (ids: string[], format: "xls" | "xlsx" | "csv") => {
    if (ids.length === 0) return
    setDownloadingXls(true)
    try {
      // Traer el detalle completo de los gastos (con relaciones).
      const fetched = await fetchInChunks(ids, async (chunk) => {
        const { data, error } = await supabase
          .from("expenses")
          .select(`
            *,
            category:expense_categories(id, name, expense_type),
            agency:agencies(id, name),
            currency:currencies(id, code, symbol),
            project:projects(id, name),
            account:accounts(id, account_name),
            vendor:vendors(id, name),
            bank_account:bank_accounts(id, bank_name, account_name),
            requested_by:staff!expenses_requested_by_id_fkey(id, first_name, last_name),
            approved_by:staff!expenses_approved_by_id_fkey(id, first_name, last_name)
          `)
          .in("id", chunk)
        if (error) throw error
        return (data as any[]) || []
      })
      // Mismo orden que se ve en pantalla.
      const order = new Map(ids.map((id, i) => [id, i]))
      const rows = fetched.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))

      const typeLabel = (t?: string | null) =>
        expenseTypes.find((x) => x.value === t)?.label || t || ""

      // Hoja 1: Gastos (una fila por gasto con toda su información).
      const gastos = rows.map((e) => ({
        Número: e.expense_number || "",
        "Fecha de registro": xlsDateTime(e.created_at),
        "Fecha del gasto": e.expense_date ? new Date(e.expense_date).toLocaleDateString("es-MX") : "",
        Descripción: e.description || "",
        Categoría: e.category?.name || "",
        "Tipo de gasto": typeLabel(e.category?.expense_type),
        Agencia: e.agency?.name || "",
        Proyecto: e.project?.name || "",
        Cuenta: e.account?.account_name || "",
        Proveedor: e.vendor?.name || e.vendor_name || "",
        Solicitante: e.requested_by ? `${e.requested_by.first_name} ${e.requested_by.last_name}` : "",
        Estado: statusConfig[e.status]?.label || e.status || "",
        Aprobación:
          e.status === "paid"
            ? "Pagado"
            : statusConfig[e.approval_status]?.label || e.approval_status || "",
        Operativo: e.is_operational ? "Sí" : "No",
        Subtotal: Number(e.amount || 0),
        Impuesto: Number(e.tax_amount || 0),
        Total: Number(e.total_amount || 0),
        Moneda: e.currency?.code || "",
        "Método de pago": e.payment_method ? paymentMethods[e.payment_method] || e.payment_method : "",
        "Fecha de pago": e.payment_date
          ? formatDateOnly(e.payment_date, { day: "2-digit", month: "2-digit", year: "numeric" })
          : "",
        "Banco de salida": e.bank_account
          ? `${e.bank_account.bank_name} - ${e.bank_account.account_name}`
          : "",
        "No. factura": e.invoice_number || "",
        "Aprobado por": e.approved_by ? `${e.approved_by.first_name} ${e.approved_by.last_name}` : "",
        "Fecha de aprobación": xlsDateTime(e.approved_at),
        "Motivo de rechazo": e.rejection_reason || "",
        Comprobante: e.payment_receipt_url ? "Sí" : "No",
        "Fecha comprobante": xlsDateTime(e.payment_receipt_uploaded_at),
        Notas: e.notes || "",
      }))

      const stamp = new Date().toISOString().slice(0, 10)

      // CSV: un solo archivo plano con todas las columnas de los gastos.
      // Se antepone BOM para que Excel respete acentos y "ñ".
      if (format === "csv") {
        const sheet = XLSX.utils.json_to_sheet(gastos)
        const csv = XLSX.utils.sheet_to_csv(sheet)
        const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" })
        const url = URL.createObjectURL(blob)
        const link = document.createElement("a")
        link.href = url
        link.download = `Gastos_${stamp}.csv`
        document.body.appendChild(link)
        link.click()
        link.remove()
        URL.revokeObjectURL(url)
        return
      }

      // Hoja 2: Historial de movimientos de todos los gastos exportados.
      const history = await fetchInChunks(ids, async (chunk) => {
        const { data } = await supabase
          .from("expense_approval_history")
          .select(`
            expense_id, action, comments, created_at,
            performed_by:staff(first_name, last_name)
          `)
          .in("expense_id", chunk)
        return (data as any[]) || []
      })
      history.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))

      const numberById = new Map(rows.map((e) => [e.id, e.expense_number]))
      const historial = history.map((h) => ({
        Gasto: numberById.get(h.expense_id) || "",
        Acción: h.action || "",
        Detalle: h.comments || "",
        "Realizado por": h.performed_by
          ? `${h.performed_by.first_name} ${h.performed_by.last_name}`
          : "",
        Fecha: xlsDateTime(h.created_at),
      }))

      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(
        workbook,
        XLSX.utils.json_to_sheet(gastos.length ? gastos : [{ Aviso: "Sin gastos" }]),
        "Gastos",
      )
      XLSX.utils.book_append_sheet(
        workbook,
        XLSX.utils.json_to_sheet(historial.length ? historial : [{ Aviso: "Sin movimientos" }]),
        "Historial",
      )

      XLSX.writeFile(workbook, `Gastos_${stamp}.${format}`, { bookType: format })
    } catch (err) {
      console.error("Error exporting expenses:", err)
    } finally {
      setDownloadingXls(false)
    }
  }

  const formatExpenseFolio = (folio: number) => {
    const year = new Date().getFullYear()
    return `GAS-${year}-${String(folio).padStart(5, "0")}`
  }

  // Reserva atómica del siguiente folio consecutivo del gasto. El folio se
  // incrementa de forma permanente: aunque el gasto se elimine, ese número
  // no se reutiliza y es único.
  const generateExpenseNumber = async (agencyId: string) => {
    const { data, error } = await supabase.rpc("next_expense_folio", {
      p_agency_id: agencyId,
    })
    if (error || data == null) {
      throw new Error(error?.message || "No se pudo reservar el número de gasto")
    }
    return formatExpenseFolio(Number(data))
  }

  // Sube el comprobante/factura del gasto a Blob (privado) y guarda la URL.
  const handleReceiptUpload = async (file: File) => {
    setUploadingReceipt(true)
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9.-]/g, "_")
      const blob = await upload(`expense-receipts/${Date.now()}-${safeName}`, file, {
        access: "private",
        handleUploadUrl: "/api/expenses/receipt/upload",
        contentType: file.type,
      })
      // El store es privado: guardamos el pathname para servirlo vía /api/file.
      const pathname = blob.url.split(".vercel-storage.com/")[1] || blob.url
      setExpenseForm((prev) => ({ ...prev, receipt_url: pathname }))
    } catch (error) {
      console.error("Error uploading receipt:", error)
      alert("Error al subir el comprobante. Verifica que sea PDF o imagen (máx 25MB).")
    } finally {
      setUploadingReceipt(false)
      if (receiptInputRef.current) receiptInputRef.current.value = ""
    }
  }

  // Dispara la notificación de correo del gasto sin bloquear la UI (fire-and-forget).
  // Los destinatarios y la validación del evento se resuelven en el servidor.
  const notifyExpense = (id: string, event: "submitted" | "approved" | "rejected" | "paid") => {
    void fetch("/api/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entity: "expense", id, event }),
    }).catch((err) => console.warn("[notify] No se pudo notificar el gasto:", err))
  }

  const handleSaveExpense = async (submitForApproval: boolean) => {
    // Un gasto aprobado es de solo lectura: no se puede editar, guardar como
    // borrador ni reenviar a aprobación. Solo se puede ver y eliminar.
    if (editingExpense && editingExpense.approval_status === "approved") {
      return
    }
    // Datos mínimos para cualquier guardado (incluido el borrador).
    if (!expenseForm.agency_id || !expenseForm.description || expenseForm.amount <= 0 || !expenseForm.requested_by_id) return
    // Para enviar a aprobación es obligatorio elegir un aprobador.
    if (submitForApproval && !expenseForm.approver_id) return
    setSaving(true)

    const totalAmount = expenseForm.amount + expenseForm.tax_amount
    // Un gasto operativo es de la agencia: no se asocia a proyecto ni cuenta.
    const projectId = expenseForm.is_operational ? null : expenseForm.project_id || null
    const accountId = expenseForm.is_operational ? null : expenseForm.account_id || null
    // Auto-aprobación: al enviar a aprobación, si el solicitante es su propio
    // aprobador (empleado sin jefe), el gasto queda aprobado al registrarse.
    const isSelfApproval = submitForApproval && expenseForm.approver_id === expenseForm.requested_by_id
    // Estado resultante: borrador, aprobado (auto) o pendiente de aprobación.
    const resolvedStatus = !submitForApproval ? "draft" : isSelfApproval ? "approved" : "pending"
    const resolvedApprovalStatus = resolvedStatus

    if (editingExpense) {
      const originalRequesterId = editingExpense.requested_by_id
      // Solo superadmin y finanzas pueden reasignar un solicitante ya existente.
      const requesterId =
        originalRequesterId && !canChangeRequester ? originalRequesterId : expenseForm.requested_by_id
      const requesterChanged = requesterId !== originalRequesterId
      const { error } = await supabase
        .from("expenses")
        .update({
          agency_id: expenseForm.agency_id,
          category_id: expenseForm.category_id || null,
          project_id: projectId,
          account_id: accountId,
          is_operational: expenseForm.is_operational,
          vendor_id: expenseForm.vendor_id || null,
          requested_by_id: requesterId,
          approver_id: expenseForm.approver_id,
          start_date: expenseForm.start_date,
          end_date: expenseForm.end_date,
          // expense_date se conserva por compatibilidad (columna NOT NULL).
          expense_date: expenseForm.start_date,
          description: expenseForm.description,
          amount: expenseForm.amount,
          tax_amount: expenseForm.tax_amount,
          total_amount: totalAmount,
          vendor_name: expenseForm.vendor_name || null,
          invoice_number: expenseForm.invoice_number || null,
          payment_method: expenseForm.payment_method || null,
          payment_date: expenseForm.payment_date || null,
          currency_id: expenseForm.currency_id || null,
          notes: expenseForm.notes || null,
          status: resolvedStatus,
          approval_status: resolvedApprovalStatus,
          approved_by_id: isSelfApproval ? expenseForm.approver_id : null,
          approved_at: isSelfApproval ? new Date().toISOString() : null,
          receipt_url: expenseForm.receipt_url || null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", editingExpense.id)

      if (!error && requesterChanged) {
        const staffName = (id: string | null) => {
          const s = staffList.find((x) => x.id === id) || (id === currentUserStaff?.id ? currentUserStaff : null)
          if (s) return `${s.first_name} ${s.last_name}`
          if (id && id === originalRequesterId && editingExpense.requested_by) {
            return `${editingExpense.requested_by.first_name} ${editingExpense.requested_by.last_name}`
          }
          return id ? "otro usuario" : "sin solicitante"
        }
        const { error: historyError } = await supabase.from("expense_approval_history").insert({
          expense_id: editingExpense.id,
          action: "requester_changed",
          performed_by_id: currentUserStaff?.id || null,
          comments: `Solicitante cambiado de ${staffName(originalRequesterId)} a ${staffName(requesterId)}`,
        })
        if (historyError) console.error("Error registrando cambio de solicitante:", historyError)
      }

      if (error) {
        console.error("Error updating expense:", error)
      } else if (submitForApproval) {
        // Registrar en el historial la transición al enviar a aprobación.
        await supabase.from("expense_approval_history").insert({
          expense_id: editingExpense.id,
          action: isSelfApproval ? "approved" : "submitted",
          performed_by_id: requesterId,
          comments: isSelfApproval
            ? "Gasto aprobado por el mismo solicitante (sin jefe asignado)"
            : "Gasto enviado para aprobación",
        })
        // Notificar tras guardar con éxito: aprobación automática avisa a
        // finanzas; envío normal notifica a quien debe aprobar.
        notifyExpense(editingExpense.id, isSelfApproval ? "approved" : "submitted")
      }
    } else {
      let expenseNumber: string
      try {
        expenseNumber = await generateExpenseNumber(expenseForm.agency_id)
      } catch (err) {
        console.error("Error generating expense number:", err)
        alert("No se pudo generar el número de gasto. Intenta de nuevo.")
        setSaving(false)
        return
      }
      const { data: newExpense, error } = await supabase
        .from("expenses")
        .insert({
          agency_id: expenseForm.agency_id,
          category_id: expenseForm.category_id || null,
          project_id: projectId,
          account_id: accountId,
          is_operational: expenseForm.is_operational,
          vendor_id: expenseForm.vendor_id || null,
          requested_by_id: expenseForm.requested_by_id,
          approver_id: expenseForm.approver_id,
          expense_number: expenseNumber,
          start_date: expenseForm.start_date,
          end_date: expenseForm.end_date,
          // expense_date se conserva por compatibilidad (columna NOT NULL).
          expense_date: expenseForm.start_date,
          description: expenseForm.description,
          amount: expenseForm.amount,
          tax_amount: expenseForm.tax_amount,
          total_amount: totalAmount,
          vendor_name: expenseForm.vendor_name || null,
          invoice_number: expenseForm.invoice_number || null,
          payment_method: expenseForm.payment_method || null,
          payment_date: expenseForm.payment_date || null,
          currency_id: expenseForm.currency_id || null,
          notes: expenseForm.notes || null,
          status: resolvedStatus,
          approval_status: resolvedApprovalStatus,
          approved_by_id: isSelfApproval ? expenseForm.approver_id : null,
          approved_at: isSelfApproval ? new Date().toISOString() : null,
          receipt_url: expenseForm.receipt_url || null,
        })
        .select("id")
        .single()

      if (error) {
        console.error("Error creating expense:", error)
      } else if (newExpense && submitForApproval) {
        // Solo se registra historial cuando el gasto se envía a aprobación.
        await supabase.from("expense_approval_history").insert({
          expense_id: newExpense.id,
          action: isSelfApproval ? "approved" : "submitted",
          performed_by_id: expenseForm.requested_by_id,
          comments: isSelfApproval
            ? "Gasto registrado y aprobado por el mismo solicitante (sin jefe asignado)"
            : "Gasto enviado para aprobación",
        })
        // Notificar tras guardar con éxito: aprobación automática avisa a
        // finanzas; envío normal notifica a quien debe aprobar.
        notifyExpense(newExpense.id, isSelfApproval ? "approved" : "submitted")
      }
    }

    setShowExpenseDialog(false)
    resetExpenseForm()
    fetchExpenses()
    setSaving(false)
  }

  const handleApproveExpense = async () => {
    if (!selectedExpenseForApproval) return
    setSaving(true)

    // El aprobador es la persona a la que se le solicitó la aprobación de este
    // gasto (approver_id), NO un director genérico. Así, quien queda registrado
    // en "Personas" y en el "Historial de aprobación" es el aprobador real.
    const approverId =
      ((selectedExpenseForApproval as Record<string, unknown>).approver_id as string) || null

    const { error } = await supabase
      .from("expenses")
      .update({
        approval_status: "approved",
        approved_by_id: approverId,
        approved_at: new Date().toISOString(),
        status: "approved",
      })
      .eq("id", selectedExpenseForApproval.id)

    if (!error) {
      await supabase.from("expense_approval_history").insert({
        expense_id: selectedExpenseForApproval.id,
        action: "approved",
        performed_by_id: approverId,
        comments: "Gasto aprobado",
      })
      // Notificar tras guardar con éxito (aprobado incluye aviso a finanzas).
      notifyExpense(selectedExpenseForApproval.id, "approved")
    }

    setShowApprovalDialog(false)
    setSelectedExpenseForApproval(null)
    fetchExpenses()
    setSaving(false)
  }

  const handleRejectExpense = async () => {
    if (!selectedExpenseForApproval || !rejectionReason) return
    setSaving(true)

    // El rechazo también lo registra la persona a la que se solicitó la
    // aprobación de este gasto (approver_id), no un director genérico.
    const approverId =
      ((selectedExpenseForApproval as Record<string, unknown>).approver_id as string) || null

    const { error } = await supabase
      .from("expenses")
      .update({
        approval_status: "rejected",
        approved_by_id: approverId,
        approved_at: new Date().toISOString(),
        rejection_reason: rejectionReason,
        status: "rejected",
      })
      .eq("id", selectedExpenseForApproval.id)

    if (!error) {
      await supabase.from("expense_approval_history").insert({
        expense_id: selectedExpenseForApproval.id,
        action: "rejected",
        performed_by_id: approverId,
        comments: rejectionReason,
      })
      // Notificar tras guardar con éxito.
      notifyExpense(selectedExpenseForApproval.id, "rejected")
    }

    setShowApprovalDialog(false)
    setSelectedExpenseForApproval(null)
    setRejectionReason("")
    fetchExpenses()
    setSaving(false)
  }

  const openApprovalDialog = (expense: Expense, action: "approve" | "reject") => {
    setSelectedExpenseForApproval(expense)
    setApprovalAction(action)
    setRejectionReason("")
    setShowApprovalDialog(true)
    // Load staff for the agency
    if (expense.agency?.id) {
      fetchStaffByAgency(expense.agency.id)
    }
  }

  // Abre el diálogo para marcar un gasto aprobado como pagado. Carga los bancos
  // activos de la agencia del gasto para elegir el banco de salida.
  const openPaymentDialog = async (expense: Expense) => {
    setSelectedExpenseForPayment(expense)
    // Preseleccionar el banco ya asignado en el detalle (si existe).
    setSelectedPaymentBankId(expense.bank_account_id || "")
    setPaymentDate(todayInMexicoCity())
    setPaymentInvoiceNumber(expense.invoice_number || "")
    setPaymentReceiptFile(null)
    setPaymentError(null)
    setShowPaymentDialog(true)

    if (expense.agency?.id) {
      setPaymentBankAccounts(await loadPaymentBankAccounts(expense.agency.id))
    } else {
      setPaymentBankAccounts([])
    }
  }

  // Saldo de cada banco desde la vista bank_account_balances, la misma fuente
  // que Bancos. Una cuenta compartida entre agencias es una sola cuenta real,
  // así que se suma el saldo de todas sus filas (igual que "Todas las agencias").
  const loadPaymentBankAccounts = async (agencyId: string): Promise<BankAccount[]> => {
    const { data: banks, error } = await supabase
      .from("bank_accounts")
      .select("id, agency_id, bank_name, account_name, account_number, clabe, currency_id, is_active")
      .eq("is_active", true)
      .order("is_primary", { ascending: false })
      .order("bank_name")
    if (error || !banks) {
      console.error("Error cargando bancos:", error)
      return []
    }

    const { data: balances, error: balancesError } = await supabase
      .from("bank_account_balances")
      .select("bank_account_id, balance")
      .in("bank_account_id", banks.map((b) => b.id))
    if (balancesError) console.error("Error cargando saldos:", balancesError)
    const balanceById = new Map(
      (balances || []).map((b: { bank_account_id: string; balance: number | string }) => [
        b.bank_account_id,
        Number(b.balance),
      ]),
    )

    const groups = new Map<string, typeof banks>()
    for (const bank of banks) {
      const key = bankAccountGroupKey(bank, bank.currency_id || "")
      groups.set(key, [...(groups.get(key) || []), bank])
    }

    return banks
      .filter((bank) => bank.agency_id === agencyId)
      .map((bank) => {
        const group = groups.get(bankAccountGroupKey(bank, bank.currency_id || "")) || [bank]
        const complete = !balancesError && group.every((row) => balanceById.has(row.id))
        return {
          id: bank.id,
          agency_id: bank.agency_id,
          bank_name: bank.bank_name,
          account_name: bank.account_name,
          account_number: bank.account_number,
          is_active: bank.is_active,
          is_shared: group.length > 1,
          current_balance: complete ? group.reduce((sum, row) => sum + (balanceById.get(row.id) || 0), 0) : null,
        }
      })
  }

  // Marca el gasto como pagado, resta el monto total del banco seleccionado y
  // registra el movimiento en el historial de aprobación.
  const handleMarkAsPaid = async () => {
    if (!selectedExpenseForPayment || !selectedPaymentBankId) return
    if (getPaymentDateError(paymentDate)) return
    setSaving(true)

    const expense = selectedExpenseForPayment
    const bank = paymentBankAccounts.find((b) => b.id === selectedPaymentBankId)
    if (!bank) {
      setSaving(false)
      return
    }

    const amount = Number(expense.total_amount || 0)

    if (PAYMENT_RECEIPT_REQUIRED && !paymentReceiptFile) {
      setPaymentError("Sube el comprobante de pago para continuar.")
      setSaving(false)
      return
    }

    // Quién realiza la acción: el staff del usuario autenticado.
    const performedById = currentUserStaff?.id || expense.approved_by_id || null
    const invoiceNumber = paymentInvoiceNumber.trim() || null

    // 0) Subir el comprobante antes de cambiar el estado, para no dejar un pago a medias.
    let receiptPathname: string | null = null
    if (paymentReceiptFile) {
      try {
        receiptPathname = await uploadExpensePaymentReceipt(expense.id, paymentReceiptFile)
      } catch (uploadError) {
        console.error("Error subiendo el comprobante de pago:", uploadError)
        setPaymentError("No se pudo subir el comprobante. Intenta de nuevo.")
        setSaving(false)
        return
      }
    }
    const nowIso = new Date().toISOString()

    // 1) Marcar el gasto como pagado y guardar el banco de salida y la fecha.
    const { error } = await supabase
      .from("expenses")
      .update({
        status: "paid",
        // approval_status se mantiene en "approved" (el CHECK no admite "paid");
        // la columna de Aprobación muestra "Pagado" según status === "paid".
        approval_status: "approved",
        bank_account_id: bank.id,
        payment_date: paymentDate,
        invoice_number: invoiceNumber,
        ...(receiptPathname ? { payment_receipt_url: receiptPathname, payment_receipt_uploaded_at: nowIso } : {}),
        updated_at: nowIso,
      })
      .eq("id", expense.id)

    if (error) {
      console.error("Error marking expense as paid:", error)
      setPaymentError("No se pudo marcar el gasto como pagado.")
      setSaving(false)
      return
    }

    // 2) Registrar la salida en el banco (Bancos e Ingresos / Movimientos).
    try {
      await syncExpenseBankMovement(supabase, expense.id)
    } catch (movementError) {
      console.error("Error registrando la salida bancaria:", movementError)
      await supabase
        .from("expenses")
        .update({
          status: expense.status,
          payment_date: expense.payment_date ?? null,
          invoice_number: expense.invoice_number ?? null,
          payment_receipt_url: expense.payment_receipt_url ?? null,
          payment_receipt_uploaded_at: expense.payment_receipt_uploaded_at ?? null,
        })
        .eq("id", expense.id)
      setPaymentError("No se pudo registrar la salida en el banco. El gasto no se marcó como pagado.")
      setSaving(false)
      return
    }

    // 3) Registrar el movimiento en el historial de aprobación.
    const currencySymbol = expense.currency?.symbol || "$"
    const invoiceNote =
      invoiceNumber !== (expense.invoice_number || null)
        ? `N° de factura: ${expense.invoice_number || "sin número"} → ${invoiceNumber || "sin número"}. `
        : ""
    await supabase.from("expense_approval_history").insert({
      expense_id: expense.id,
      action: "paid",
      performed_by_id: performedById,
      comments:
        `Gasto marcado como pagado. Fecha de pago: ${formatDateOnly(paymentDate)}. ` +
        `Banco de salida: ${bank.bank_name} - ${bank.account_name}. ` +
        `Se registró una salida de ${currencySymbol}${amount.toLocaleString("es-MX", { minimumFractionDigits: 2 })} ` +
        `en los movimientos del banco. ` +
        invoiceNote +
        (receiptPathname ? "Comprobante de pago adjunto." : "Sin comprobante de pago."),
    })

    // Notificar tras guardar con éxito.
    notifyExpense(expense.id, "paid")

    setShowPaymentDialog(false)
    setSelectedExpenseForPayment(null)
    setSelectedPaymentBankId("")
    setPaymentBankAccounts([])
    fetchExpenses()
    setSaving(false)
  }

  const getApprovalStatusBadge = (status: string) => {
    switch (status) {
      case "pending":
        return <Badge variant="outline" className="bg-yellow-50 text-yellow-700 border-yellow-200"><Clock className="w-3 h-3 mr-1" />Pendiente</Badge>
      case "approved":
        return <Badge variant="outline" className="bg-green-50 text-green-700 border-green-200"><CheckCircle className="w-3 h-3 mr-1" />Aprobado</Badge>
      case "paid":
        return <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200"><Wallet className="w-3 h-3 mr-1" />Pagado</Badge>
      case "rejected":
        return <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200"><XCircle className="w-3 h-3 mr-1" />Rechazado</Badge>
      case "cancelled":
        return <Badge variant="outline" className="bg-gray-50 text-gray-700 border-gray-200"><XCircle className="w-3 h-3 mr-1" />Cancelado</Badge>
      default:
        return <Badge variant="outline">{status}</Badge>
    }
  }

  const handleSaveCategory = async () => {
    if (!categoryForm.name) return
    setSaving(true)

    const categoryData = {
      name: categoryForm.name,
      description: categoryForm.description || null,
      expense_type: categoryForm.expense_type,
      agency_id: categoryForm.agency_id || null,
      is_active: categoryForm.is_active,
    }

    if (editingCategory) {
      const { error } = await supabase
        .from("expense_categories")
        .update(categoryData)
        .eq("id", editingCategory.id)

      if (error) console.error("Error updating category:", error)
    } else {
      const { error } = await supabase
        .from("expense_categories")
        .insert(categoryData)

      if (error) console.error("Error creating category:", error)
    }

    setShowCategoryDialog(false)
    resetCategoryForm()
    fetchCategories()
    setSaving(false)
  }

  const handleEditExpense = async (expense: Expense) => {
    setEditingExpense(expense)
    // Load related data for agency if expense has agency
    if (expense.agency?.id) {
      await Promise.all([
        fetchFormCategoriesByAgency(expense.agency.id),
        fetchClientsByAgency(expense.agency.id),
        fetchProjectsByAgency(expense.agency.id),
        fetchAccountsByAgency(expense.agency.id),
        fetchVendorsByAgency(expense.agency.id)
      ])
    }

    // Derivar el cliente a partir de la cuenta o del proyecto del gasto.
    let derivedClientId = ""
    if (expense.account_id) {
      const { data } = await supabase.from("accounts").select("client_id").eq("id", expense.account_id).single()
      derivedClientId = (data?.client_id as string) || ""
    } else if (expense.project?.id) {
      const { data } = await supabase
        .from("projects")
        .select("account:accounts(client_id)")
        .eq("id", expense.project.id)
        .single()
      const acc = data ? (Array.isArray(data.account) ? data.account[0] : data.account) : null
      derivedClientId = (acc?.client_id as string) || ""
    }

    setExpenseForm({
      agency_id: expense.agency?.id || "",
      category_id: expense.category?.id || "",
      client_id: derivedClientId,
      project_id: expense.project?.id || "",
      account_id: expense.account_id || "",
      is_operational: expense.is_operational ?? false,
      vendor_id: (expense as Record<string, unknown>).vendor_id as string || "",
      requested_by_id: expense.requested_by_id || currentUserStaff?.id || "",
      approver_id: (expense as Record<string, unknown>).approver_id as string || "",
      // Usar el rango si existe; si no, caer al expense_date anterior.
      start_date: expense.start_date || expense.expense_date,
      end_date: expense.end_date || expense.expense_date,
      description: expense.description,
      amount: Number(expense.amount),
      tax_amount: Number(expense.tax_amount),
      vendor_name: expense.vendor_name || "",
      invoice_number: expense.invoice_number || "",
      payment_method: expense.payment_method || "",
      payment_date: expense.payment_date || "",
      currency_id: expense.currency?.id || "",
      notes: expense.notes || "",
      status: expense.status,
      receipt_url: expense.receipt_url || "",
    })
    setShowExpenseDialog(true)
  }

  const handleEditCategory = (category: ExpenseCategory) => {
    setEditingCategory(category)
    setCategoryForm({
      name: category.name,
      description: category.description || "",
      expense_type: (category as Record<string, unknown>).expense_type as string || "variable",
      agency_id: category.agency_id || "",
      is_active: category.is_active,
    })
    setShowCategoryDialog(true)
  }

  const handleDeleteExpense = async (id: string) => {
    if (!confirm("¿Estás seguro de eliminar este gasto?")) return
    await supabase
      .from("bank_movements")
      .delete()
      .eq("source_type", EXPENSE_MOVEMENT_SOURCE)
      .eq("source_id", id)
    await supabase.from("expenses").delete().eq("id", id)
    fetchExpenses()
  }

  const handleDeleteCategory = async (id: string) => {
    if (!confirm("¿Estás seguro de eliminar esta categoría?")) return
    await supabase.from("expense_categories").delete().eq("id", id)
    fetchCategories()
  }

const resetExpenseForm = () => {
    setEditingExpense(null)
    // Keep current user data - always pre-fill requested_by_id with logged user
    const defaultAgencyId = currentUserStaff?.agency_id || ""
    const defaultRequestedById = currentUserStaff?.id || ""

    setExpenseForm({
      agency_id: defaultAgencyId,
      category_id: "",
      client_id: "",
      project_id: "",
      account_id: "",
      is_operational: false,
      vendor_id: "",
      requested_by_id: defaultRequestedById, // Always the logged-in user
      approver_id: "",
      start_date: new Date().toISOString().split("T")[0],
      end_date: new Date().toISOString().split("T")[0],
      description: "",
      amount: 0,
      tax_amount: 0,
      vendor_name: "",
      invoice_number: "",
      payment_method: "",
      payment_date: "",
      currency_id: currencies.find(c => c.code === "MXN")?.id || "",
      notes: "",
      status: "pending",
      receipt_url: "",
    })
    // Las listas dependientes de la agencia NO se vacían aquí: si la agencia
    // prellenada es la misma que antes, el efecto de agency_id no se vuelve a
    // disparar y Categoría/Proveedor quedarían vacíos. El efecto se encarga de
    // recargarlas o limpiarlas cuando la agencia cambia.
    setApproversList([])
  }

  const resetCategoryForm = () => {
    setEditingCategory(null)
    setCategoryForm({
      name: "",
      description: "",
      expense_type: "variable",
      agency_id: "",
      is_active: true,
    })
  }

  // Un gasto aprobado es de solo lectura: no se puede editar ni reenviar,
  // únicamente consultar (y eliminar desde la tabla).
  const isApprovedReadOnly = !!editingExpense && editingExpense.approval_status === "approved"

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Gastos</h1>
          <p className="text-muted-foreground">
            Gestiona los gastos operativos de tus agencias
          </p>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => { resetExpenseForm(); setShowExpenseDialog(true); }}>
            <Plus className="mr-2 h-4 w-4" />
            Nuevo Gasto
          </Button>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Gastado</CardTitle>
            <DollarSign className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatCurrency(stats.totalApproved)}</div>
            <p className="text-xs text-muted-foreground">Solo gastos aprobados</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Este Mes</CardTitle>
            <Calendar className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatCurrency(stats.thisMonth)}</div>
            <p className="text-xs text-muted-foreground">Aprobado en el mes actual</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Pendientes</CardTitle>
            <AlertCircle className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-amber-600">{formatCurrency(stats.pending)}</div>
            <p className="text-xs text-muted-foreground">Por aprobar</p>
          </CardContent>
        </Card>
      </div>

      {/* Acumulado por tipo de gasto: una tarjeta por cada tipo (solo aprobados) */}
      <div className="grid gap-4 md:grid-cols-4">
        {expenseTypes.map((t) => {
          const total = stats.byType.find((b) => b.type === t.value)?.total || 0
          return (
            <Card key={t.value}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium text-pretty">{t.label}</CardTitle>
                <FolderTree className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{formatCurrency(total)}</div>
                <p className="text-xs text-muted-foreground">Acumulado aprobado</p>
              </CardContent>
            </Card>
          )
        })}
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="expenses">Gastos</TabsTrigger>
          <TabsTrigger value="categories">Categorías</TabsTrigger>
        </TabsList>

        <TabsContent value="expenses" className="space-y-4">
          {/* Filters */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
              <CardTitle>Filtros</CardTitle>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={loading || downloadingXls || filteredExpenses.length === 0}
                  >
                    {downloadingXls ? (
                      <Spinner className="mr-2 h-4 w-4" />
                    ) : (
                      <Download className="mr-2 h-4 w-4" />
                    )}
                    Descargar ({filteredExpenses.length})
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel className="font-normal text-muted-foreground">
                    Exportar gastos visibles
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => handleExportFiltered("xlsx")}>
                    <FileSpreadsheet className="mr-2 h-4 w-4" />
                    Excel (.xlsx)
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => handleExportFiltered("csv")}>
                    <FileText className="mr-2 h-4 w-4" />
                    CSV (.csv)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-4 md:flex-row md:flex-wrap md:items-center">
                <div className="relative w-full md:w-[260px]">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="Buscar..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-9"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative">
                    <Calendar className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id="date-from"
                      type="date"
                      aria-label="Fecha desde"
                      value={dateFrom}
                      max={dateTo || undefined}
                      onChange={(e) => setDateFrom(e.target.value)}
                      className="w-full pl-9 md:w-[160px]"
                    />
                  </div>
                  <span className="text-sm text-muted-foreground">a</span>
                  <div className="relative">
                    <Calendar className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id="date-to"
                      type="date"
                      aria-label="Fecha hasta"
                      value={dateTo}
                      min={dateFrom || undefined}
                      onChange={(e) => setDateTo(e.target.value)}
                      className="w-full pl-9 md:w-[160px]"
                    />
                  </div>
                  {(dateFrom || dateTo) && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Limpiar fechas"
                      onClick={() => {
                        setDateFrom("")
                        setDateTo("")
                      }}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  )}
                </div>
                <Select value={selectedAgency} onValueChange={setSelectedAgency}>
                  <SelectTrigger className="w-full md:w-[180px]">
                    <SelectValue placeholder="Agencia" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todas las agencias</SelectItem>
                    {agencies.map((agency) => (
                      <SelectItem key={agency.id} value={agency.id}>{agency.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={selectedCategory} onValueChange={setSelectedCategory}>
                  <SelectTrigger className="w-full md:w-[180px]">
                    <SelectValue placeholder="Categoría" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todas las categorías</SelectItem>
                    {categories.filter(c => c.is_active).map((category) => (
                      <SelectItem key={category.id} value={category.id}>{category.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={selectedStatus} onValueChange={setSelectedStatus}>
                  <SelectTrigger className="w-full md:w-[150px]">
                    <SelectValue placeholder="Estado" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todos</SelectItem>
                    {Object.entries(statusConfig).map(([key, config]) => (
                      <SelectItem key={key} value={key}>{config.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          {/* Barra de acciones para la selección múltiple */}
          {visibleSelectedCount > 0 && (
            <div className="flex items-center justify-between rounded-lg border bg-muted/50 px-4 py-3">
              <span className="text-sm font-medium">
                {visibleSelectedCount} {visibleSelectedCount === 1 ? "gasto seleccionado" : "gastos seleccionados"}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
                  Limpiar selección
                </Button>
                <Button size="sm" onClick={handleDownloadXls} disabled={downloadingXls}>
                  {downloadingXls ? (
                    <Spinner className="mr-2 h-4 w-4" />
                  ) : (
                    <Download className="mr-2 h-4 w-4" />
                  )}
                  Descargar XLS
                </Button>
              </div>
            </div>
          )}

          {/* Table */}
          <Card>
            <CardContent className="p-0">
              {loading ? (
                <div className="flex items-center justify-center py-12">
                  <Spinner className="h-8 w-8" />
                </div>
              ) : filteredExpenses.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <Receipt className="h-12 w-12 text-muted-foreground/50 mb-4" />
                  <h3 className="text-lg font-medium">No hay gastos</h3>
                  <p className="text-muted-foreground mt-1">Registra tu primer gasto para comenzar</p>
                  <Button className="mt-4" onClick={() => { resetExpenseForm(); setShowExpenseDialog(true); }}>
                    <Plus className="mr-2 h-4 w-4" />
                    Nuevo Gasto
                  </Button>
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[40px]">
                        <Checkbox
                          checked={allVisibleSelected}
                          onCheckedChange={toggleSelectAll}
                          aria-label="Seleccionar todos"
                        />
                      </TableHead>
                      <TableHead>Número</TableHead>
                      <TableHead>Fecha de Registro</TableHead>
                      <TableHead>Descripción</TableHead>
                      <TableHead>Categoría</TableHead>
                      <TableHead>Tipo de Gasto</TableHead>
                      <TableHead>Solicitante</TableHead>
                      <TableHead className="text-left">Monto</TableHead>
                      <TableHead>Aprobación</TableHead>
                      <TableHead className="w-[150px] text-left">Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredExpenses.map((expense) => (
                        <TableRow key={expense.id} data-state={selectedIds.has(expense.id) ? "selected" : undefined}>
                          <TableCell>
                            <Checkbox
                              checked={selectedIds.has(expense.id)}
                              onCheckedChange={() => toggleSelectOne(expense.id)}
                              aria-label={`Seleccionar ${expense.expense_number}`}
                            />
                          </TableCell>
                          <TableCell className="font-medium">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                href={`/dashboard/expenses/${expense.id}`}
                                className="text-primary underline-offset-4 hover:underline"
                              >
                                {expense.expense_number}
                              </Link>
                              {expense.agency?.name && (
                                <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                                  {expense.agency.name}
                                </Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="text-sm">{formatDateTime(expense.created_at)}</div>
                          </TableCell>
                          <TableCell>
                            <div>
                              <div className="font-medium flex items-center gap-2">
                                {expense.description}
                                {expense.third_party_payment_id && (
                                  <Badge variant="outline" className="shrink-0 border-amber-300 bg-amber-50 text-amber-800">
                                    Gastos de Terceros
                                  </Badge>
                                )}
                                {expense.receipt_url && (
                                  <a
                                    href={`/api/file?pathname=${encodeURIComponent(expense.receipt_url)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-primary"
                                    title="Ver comprobante"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <FileText className="h-3.5 w-3.5" />
                                  </a>
                                )}
                              </div>
                              <div className="text-sm text-muted-foreground">
                                {expense.agency?.name}
                                {expense.is_operational && (
                                  <Badge variant="secondary" className="ml-2 text-xs">Operativo</Badge>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            {expense.category?.name ? (
                              <Badge variant="outline">{expense.category.name}</Badge>
                            ) : (
                              <span className="text-sm text-muted-foreground">Sin categoría</span>
                            )}
                          </TableCell>
                          <TableCell>
                            {expense.category?.expense_type ? (
                              <Badge variant="secondary">
                                {expenseTypes.find(t => t.value === expense.category?.expense_type)?.label || expense.category.expense_type}
                              </Badge>
                            ) : (
                              <span className="text-sm text-muted-foreground">-</span>
                            )}
                          </TableCell>
                          <TableCell>
                            {expense.requested_by ? (
                              <span>{expense.requested_by.first_name} {expense.requested_by.last_name}</span>
                            ) : "-"}
                          </TableCell>
                          <TableCell className="text-right font-medium">
                            {formatCurrency(expense.total_amount, expense.currency)}
                          </TableCell>
                          <TableCell>
                            {getApprovalStatusBadge(
                              expense.status === "paid" ? "paid" : expense.approval_status || "pending",
                            )}
                            {expense.status === "paid" && expense.payment_date && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {formatDateOnly(expense.payment_date)}
                              </p>
                            )}
                            {isMissingPaymentReceipt(expense) && (
                              <Badge
                                variant="outline"
                                className="mt-1 border-amber-200 bg-amber-50 text-amber-700"
                              >
                                Sin comprobante
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex justify-end gap-1">
                              {expense.approval_status === "pending" && (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="text-green-600 hover:text-green-700 hover:bg-green-50"
                                    onClick={() => openApprovalDialog(expense, "approve")}
                                    title="Aprobar"
                                  >
                                    <CheckCircle className="h-4 w-4" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="text-red-600 hover:text-red-700 hover:bg-red-50"
                                    onClick={() => openApprovalDialog(expense, "reject")}
                                    title="Rechazar"
                                  >
                                    <XCircle className="h-4 w-4" />
                                  </Button>
                                </>
                              )}
                              {expense.status === "approved" && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50"
                                  onClick={() => openPaymentDialog(expense)}
                                  title="Marcar como pagado"
                                >
                                  <Wallet className="h-4 w-4" />
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleEditExpense(expense)}
                                title={expense.approval_status === "approved" ? "Ver gasto (aprobado)" : "Editar gasto"}
                              >
                                {expense.approval_status === "approved" ? (
                                  <Eye className="h-4 w-4" />
                                ) : (
                                  <Pencil className="h-4 w-4" />
                                )}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleDeleteExpense(expense.id)}
                              >
                                <Trash2 className="h-4 w-4 text-destructive" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="categories" className="space-y-4">
          <Card>
            <CardContent className="p-0">
              {categories.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <FolderTree className="h-12 w-12 text-muted-foreground/50 mb-4" />
                  <h3 className="text-lg font-medium">No hay categorías</h3>
                  <p className="text-muted-foreground mt-1">Crea categorías para organizar tus gastos</p>
                  <Button className="mt-4" onClick={() => { resetCategoryForm(); setShowCategoryDialog(true); }}>
                    <Plus className="mr-2 h-4 w-4" />
                    Nueva Categoría
                  </Button>
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Nombre</TableHead>
                      <TableHead>Descripción</TableHead>
                      <TableHead>Tipo de Gasto</TableHead>
                      <TableHead>Estado</TableHead>
                      <TableHead className="w-[100px]"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredCategories.map((category) => (
                      <TableRow key={category.id}>
                        <TableCell className="font-medium">{category.name}</TableCell>
                        <TableCell className="text-muted-foreground">{category.description || "-"}</TableCell>
                        <TableCell>
                          <Badge variant="outline">
                            {expenseTypes.find(t => t.value === category.expense_type)?.label || category.expense_type}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={category.is_active ? "default" : "secondary"}>
                            {category.is_active ? "Activa" : "Inactiva"}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => handleEditCategory(category)}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => handleDeleteCategory(category.id)}
                            >
                              <Trash2 className="h-4 w-4 text-destructive" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Expense Dialog */}
      <Dialog open={showExpenseDialog} onOpenChange={setShowExpenseDialog}>
        <DialogContent className="max-w-4xl w-[95vw] max-h-[92vh] flex flex-col">
          <DialogHeader className="flex-shrink-0">
            <DialogTitle>
              {isApprovedReadOnly ? "Ver Gasto (aprobado)" : editingExpense ? "Editar Gasto" : "Nuevo Gasto"}
            </DialogTitle>
            <DialogDescription>
              {isApprovedReadOnly
                ? "Este gasto ya fue aprobado. Solo se puede consultar."
                : "Registra un gasto operativo"}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto px-1 pr-3">
          <div className="mb-6 flex flex-wrap items-center gap-4 rounded-md border bg-muted/50 px-4 py-3">
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">Número de Gasto</span>
              <span className="font-mono font-medium">
                {editingExpense
                  ? editingExpense.expense_number
                  : expenseForm.agency_id
                    ? previewNumber || "Generando..."
                    : "Selecciona una agencia"}
              </span>
            </div>
            <div className="ml-auto flex flex-col text-right">
              <span className="text-xs text-muted-foreground">Solicitante</span>
              <span className="font-medium">
                {editingExpense?.requested_by
                  ? `${editingExpense.requested_by.first_name} ${editingExpense.requested_by.last_name}`
                  : currentUserStaff
                    ? `${currentUserStaff.first_name} ${currentUserStaff.last_name}`
                    : "-"}
              </span>
            </div>
          </div>
          <fieldset disabled={isApprovedReadOnly} className="grid gap-x-6 gap-y-5 md:grid-cols-2 border-0 p-0 m-0 min-w-0">
            <div className="space-y-2">
              <Label>Agencia *</Label>
              <Select
                value={expenseForm.agency_id}
                onValueChange={(value) => setExpenseForm({ 
                    ...expenseForm, 
                    agency_id: value,
                    category_id: "",
                    client_id: "",
                    project_id: "",
                    account_id: "",
                    vendor_id: "",
                    vendor_name: ""
                  })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Seleccionar..." />
                </SelectTrigger>
                <SelectContent>
                  {agencies.map((agency) => (
                    <SelectItem key={agency.id} value={agency.id}>{agency.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Fecha de Inicio *</Label>
              <Input
                type="date"
                min={MIN_RECORD_DATE}
                max={MAX_RECORD_DATE}
                value={expenseForm.start_date}
                onChange={(e) => setExpenseForm({ ...expenseForm, start_date: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label>Fecha Final *</Label>
              <Input
                type="date"
                value={expenseForm.end_date}
                min={expenseForm.start_date || MIN_RECORD_DATE}
                max={MAX_RECORD_DATE}
                onChange={(e) => setExpenseForm({ ...expenseForm, end_date: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label>Solicitado por *</Label>
              {editingExpense?.requested_by_id && !canChangeRequester ? (
                // Al editar, el solicitante se conserva. Solo superadmin y
                // finanzas pueden reasignarlo (con registro en el historial).
                <div className="flex items-center gap-2 h-10 px-3 py-2 rounded-md border bg-muted">
                  <UserCheck className="h-4 w-4 text-primary" />
                  <span className="font-medium">
                    {editingExpense.requested_by
                      ? `${editingExpense.requested_by.first_name} ${editingExpense.requested_by.last_name}`
                      : "Solicitante original"}
                  </span>
                  <Badge variant="secondary" className="ml-auto text-xs">Solicitante original</Badge>
                </div>
              ) : !editingExpense && currentUserStaff ? (
                // Gasto nuevo: se prellena con el usuario actual como solicitante.
                <div className="flex items-center gap-2 h-10 px-3 py-2 rounded-md border bg-muted">
                  <UserCheck className="h-4 w-4 text-primary" />
                  <span className="font-medium">{currentUserStaff.first_name} {currentUserStaff.last_name}</span>
                  <Badge variant="secondary" className="ml-auto text-xs">Usuario actual</Badge>
                </div>
              ) : (
                <Select
                  value={expenseForm.requested_by_id}
                  onValueChange={(value) => setExpenseForm({ ...expenseForm, requested_by_id: value, approver_id: "" })}
                  disabled={!expenseForm.agency_id}
                >
                  <SelectTrigger>
                    <SelectValue placeholder={expenseForm.agency_id ? "Seleccionar solicitante" : "Selecciona agencia primero"} />
                  </SelectTrigger>
                  <SelectContent>
                    {staffList.map((staff) => (
                      <SelectItem key={staff.id} value={staff.id}>{staff.first_name} {staff.last_name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {editingExpense?.requested_by_id &&
                canChangeRequester &&
                expenseForm.requested_by_id &&
                expenseForm.requested_by_id !== editingExpense.requested_by_id && (
                  <p className="text-xs text-muted-foreground">
                    El cambio de solicitante quedará registrado en el historial del gasto.
                  </p>
                )}
              {editingExpense && !editingExpense.requested_by_id && expenseForm.requested_by_id && (
                <p className="text-xs text-muted-foreground">
                  Este gasto no tenía solicitante. Se guardará con el seleccionado.
                </p>
              )}
              {!expenseForm.requested_by_id && (
                <p className="text-xs text-destructive" role="alert">
                  El solicitante es obligatorio.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label>Solicitar aprobación a *</Label>
              <Select
                value={expenseForm.approver_id}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, approver_id: value })}
                disabled={!expenseForm.requested_by_id}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.requested_by_id ? "Seleccionar aprobador" : "Selecciona solicitante primero"} />
                </SelectTrigger>
                <SelectContent>
                  {approversList.map((approver) => (
                    <SelectItem key={approver.id} value={approver.id}>
                      {approver.first_name} {approver.last_name}
                      {approver.id === expenseForm.requested_by_id
                        ? " (Yo mismo)"
                        : approver.reports_to_id === null && " (Director)"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {approversList.length === 0 && expenseForm.requested_by_id && (
                <p className="text-xs text-muted-foreground">No hay supervisores configurados para este empleado</p>
              )}
              {expenseForm.approver_id && expenseForm.approver_id === expenseForm.requested_by_id && (
                <p className="text-xs text-muted-foreground">
                  Al no tener jefe asignado, el gasto quedará aprobado automáticamente al registrarlo.
                </p>
              )}
            </div>
            <div className="md:col-span-2 space-y-2">
              <Label>Descripción *</Label>
              <Textarea
                value={expenseForm.description}
                onChange={(e) => setExpenseForm({ ...expenseForm, description: e.target.value })}
                placeholder="Descripción del gasto..."
                rows={2}
              />
            </div>
            <div className="space-y-2">
              <Label>Categoría</Label>
              <Select
                value={expenseForm.category_id}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, category_id: value })}
                disabled={!expenseForm.agency_id}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.agency_id ? "Seleccionar categoría" : "Selecciona agencia primero"} />
                </SelectTrigger>
                <SelectContent>
                  {formCategories.map((category) => (
                    <SelectItem key={category.id} value={category.id}>{category.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Proveedor</Label>
              <Select
                value={expenseForm.vendor_id}
                onValueChange={(value) => {
                  const vendor = vendors.find(v => v.id === value)
                  setExpenseForm({ 
                    ...expenseForm, 
                    vendor_id: value,
                    vendor_name: vendor?.name || ""
                  })
                }}
                disabled={!expenseForm.agency_id}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.agency_id ? "Seleccionar proveedor" : "Selecciona agencia primero"} />
                </SelectTrigger>
                <SelectContent>
                  {vendors.map((vendor) => (
                    <SelectItem key={vendor.id} value={vendor.id}>{vendor.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Monto (sin IVA) *</Label>
              <Input
                type="number"
                step="0.01"
                value={expenseForm.amount}
                onChange={(e) => setExpenseForm({ ...expenseForm, amount: Number(e.target.value) })}
              />
            </div>
            <div className="space-y-2">
              <Label>IVA</Label>
              <Input
                type="number"
                step="0.01"
                value={expenseForm.tax_amount}
                onChange={(e) => setExpenseForm({ ...expenseForm, tax_amount: Number(e.target.value) })}
              />
            </div>
            <div className="md:col-span-2 flex items-start gap-3 rounded-md border p-3">
              <Switch
                id="is-operational"
                checked={expenseForm.is_operational}
                onCheckedChange={(checked) =>
                  setExpenseForm({
                    ...expenseForm,
                    is_operational: checked,
                    // Un gasto operativo es de la agencia: se limpia cliente, proyecto y cuenta.
                    client_id: checked ? "" : expenseForm.client_id,
                    project_id: checked ? "" : expenseForm.project_id,
                    account_id: checked ? "" : expenseForm.account_id,
                  })
                }
              />
              <div className="space-y-0.5">
                <Label htmlFor="is-operational">Gasto Operativo (de la Agencia)</Label>
                <p className="text-xs text-muted-foreground">
                  Actívalo cuando el gasto no corresponde a un proyecto o cuenta específica, sino a la operación de la agencia.
                </p>
              </div>
            </div>
            <div className="space-y-2 md:col-span-2">
              <Label>Cliente</Label>
              <Select
                value={expenseForm.client_id}
                onValueChange={(value) =>
                  // Al cambiar de cliente se reinician la cuenta y el proyecto seleccionados.
                  setExpenseForm({ ...expenseForm, client_id: value, project_id: "", account_id: "" })
                }
                disabled={!expenseForm.agency_id || expenseForm.is_operational}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.is_operational ? "No aplica (gasto operativo)" : expenseForm.agency_id ? "Seleccionar cliente" : "Selecciona agencia primero"} />
                </SelectTrigger>
                <SelectContent>
                  {clients.map((client) => (
                    <SelectItem key={client.id} value={client.id}>{client.company_name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Cuenta</Label>
              <Select
                value={expenseForm.account_id}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, account_id: value, project_id: "" })}
                disabled={!expenseForm.client_id || expenseForm.is_operational}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.is_operational ? "No aplica (gasto operativo)" : expenseForm.client_id ? "Seleccionar cuenta" : "Selecciona cliente primero"} />
                </SelectTrigger>
                <SelectContent>
                  {accounts.filter((a) => a.client_id === expenseForm.client_id).length === 0 ? (
                    <div className="px-2 py-1.5 text-xs text-muted-foreground">Este cliente no tiene cuentas.</div>
                  ) : (
                    accounts
                      .filter((a) => a.client_id === expenseForm.client_id)
                      .map((account) => (
                        <SelectItem key={account.id} value={account.id}>{account.account_name}</SelectItem>
                      ))
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Proyecto</Label>
              <Select
                value={expenseForm.project_id}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, project_id: value })}
                disabled={!expenseForm.client_id || expenseForm.is_operational}
              >
                <SelectTrigger>
                  <SelectValue placeholder={expenseForm.is_operational ? "No aplica (gasto operativo)" : expenseForm.client_id ? "Seleccionar proyecto" : "Selecciona cliente primero"} />
                </SelectTrigger>
                <SelectContent>
                  {projects.filter((p) => p.client_id === expenseForm.client_id).length === 0 ? (
                    <div className="px-2 py-1.5 text-xs text-muted-foreground">Este cliente no tiene proyectos.</div>
                  ) : (
                    projects
                      .filter((p) => p.client_id === expenseForm.client_id)
                      .map((project) => (
                        <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
                      ))
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Método de Pago</Label>
              <Select
                value={expenseForm.payment_method}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, payment_method: value })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Seleccionar..." />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(paymentMethods).map(([key, label]) => (
                    <SelectItem key={key} value={key}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Factura del Proveedor</Label>
              <Input
                value={expenseForm.invoice_number}
                onChange={(e) => setExpenseForm({ ...expenseForm, invoice_number: e.target.value })}
                placeholder="Número de factura"
              />
            </div>
            <div className="md:col-span-2 space-y-2">
              <Label>Comprobante o Factura</Label>
              <input
                ref={receiptInputRef}
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/jpg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) void handleReceiptUpload(file)
                }}
              />
              {expenseForm.receipt_url ? (
                <div className="flex items-center gap-2 rounded-md border p-2">
                  <FileText className="h-4 w-4 text-primary shrink-0" />
                  <a
                    href={`/api/file?pathname=${encodeURIComponent(expenseForm.receipt_url)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm text-primary underline truncate flex-1"
                  >
                    Ver comprobante adjunto
                  </a>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => setExpenseForm({ ...expenseForm, receipt_url: "" })}
                    aria-label="Quitar comprobante"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full bg-transparent"
                  disabled={uploadingReceipt}
                  onClick={() => receiptInputRef.current?.click()}
                >
                  {uploadingReceipt ? (
                    <>
                      <Spinner className="mr-2 h-4 w-4" />
                      Subiendo...
                    </>
                  ) : (
                    <>
                      <Upload className="mr-2 h-4 w-4" />
                      Subir comprobante o factura (PDF o imagen)
                    </>
                  )}
                </Button>
              )}
            </div>
            <div className="space-y-2">
              <Label>Estado</Label>
              <div className="flex h-10 items-center rounded-md border bg-muted/40 px-3">
                <Badge variant={statusConfig[editingExpense?.status || "draft"]?.variant || "secondary"}>
                  {statusConfig[editingExpense?.status || "draft"]?.label || "Borrador"}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                El estado se define automáticamente: al enviar a aprobación queda pendiente para que un responsable lo autorice.
              </p>
            </div>
            <div className="space-y-2">
              <Label>Moneda</Label>
              <Select
                value={expenseForm.currency_id}
                onValueChange={(value) => setExpenseForm({ ...expenseForm, currency_id: value })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="MXN" />
                </SelectTrigger>
                <SelectContent>
                  {currencies.map((currency) => (
                    <SelectItem key={currency.id} value={currency.id}>
                      {currency.code} ({currency.symbol})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="md:col-span-2 space-y-2">
              <Label>Notas</Label>
              <Textarea
                value={expenseForm.notes}
                onChange={(e) => setExpenseForm({ ...expenseForm, notes: e.target.value })}
                placeholder="Notas adicionales..."
                rows={2}
              />
            </div>
            <div className="md:col-span-2 border-t pt-4">
              <div className="flex justify-between text-lg font-semibold">
                <span>Total:</span>
                <span>{formatCurrency(expenseForm.amount + expenseForm.tax_amount)}</span>
              </div>
            </div>
          </fieldset>
          </div>
          <DialogFooter className="flex-shrink-0 border-t pt-4">
            {isApprovedReadOnly ? (
              // Gasto aprobado: solo lectura. No se permite editar/guardar/reenviar.
              <Button onClick={() => setShowExpenseDialog(false)}>Cerrar</Button>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setShowExpenseDialog(false)}>Cancelar</Button>
                <Button
                  variant="outline"
                  onClick={() => handleSaveExpense(false)}
                  disabled={saving || !expenseForm.agency_id || !expenseForm.description || expenseForm.amount <= 0 || !expenseForm.requested_by_id}
                >
                  {saving && <Spinner className="mr-2 h-4 w-4" />}
                  Guardar como borrador
                </Button>
                <Button
                  onClick={() => handleSaveExpense(true)}
                  disabled={saving || !expenseForm.agency_id || !expenseForm.description || expenseForm.amount <= 0 || !expenseForm.requested_by_id || !expenseForm.approver_id}
                >
                  {saving && <Spinner className="mr-2 h-4 w-4" />}
                  Enviar a aprobación
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Category Dialog */}
      <Dialog open={showCategoryDialog} onOpenChange={setShowCategoryDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingCategory ? "Editar Categoría" : "Nueva Categoría"}</DialogTitle>
            <DialogDescription>Crea una categoría para organizar tus gastos</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Nombre *</Label>
              <Input
                value={categoryForm.name}
                onChange={(e) => setCategoryForm({ ...categoryForm, name: e.target.value })}
                placeholder="Nombre de la categoría"
              />
            </div>
            <div className="space-y-2">
              <Label>Descripción</Label>
              <Textarea
                value={categoryForm.description}
                onChange={(e) => setCategoryForm({ ...categoryForm, description: e.target.value })}
                placeholder="Descripción de la categoría..."
                rows={2}
              />
            </div>
            <div className="space-y-2">
              <Label>Tipo de Gasto *</Label>
              <Select
                value={categoryForm.expense_type}
                onValueChange={(value) => setCategoryForm({ ...categoryForm, expense_type: value })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Selecciona el tipo de gasto" />
                </SelectTrigger>
                <SelectContent>
                  {expenseTypes.map((type) => (
                    <SelectItem key={type.value} value={type.value}>{type.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Agencia (opcional)</Label>
              <Select
                value={categoryForm.agency_id || "global"}
                onValueChange={(value) => setCategoryForm({ ...categoryForm, agency_id: value === "global" ? "" : value })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Global (todas las agencias)" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="global">Global</SelectItem>
                  {agencies.map((agency) => (
                    <SelectItem key={agency.id} value={agency.id}>{agency.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCategoryDialog(false)}>Cancelar</Button>
            <Button onClick={handleSaveCategory} disabled={saving || !categoryForm.name}>
              {saving && <Spinner className="mr-2 h-4 w-4" />}
              {editingCategory ? "Guardar Cambios" : "Crear Categoría"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    {/* Approval Dialog */}
      <Dialog open={showApprovalDialog} onOpenChange={setShowApprovalDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {approvalAction === "approve" ? "Aprobar Gasto" : "Rechazar Gasto"}
            </DialogTitle>
            <DialogDescription>
              {approvalAction === "approve" 
                ? "Confirma la aprobación de este gasto"
                : "Indica el motivo del rechazo"
              }
            </DialogDescription>
          </DialogHeader>
          
          {selectedExpenseForApproval && (
            <div className="space-y-4">
              <div className="bg-muted/50 rounded-lg p-4 space-y-2">
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">Número:</span>
                  <span className="font-medium">{selectedExpenseForApproval.expense_number}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">Descripción:</span>
                  <span className="font-medium">{selectedExpenseForApproval.description}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">Monto:</span>
                  <span className="font-bold text-lg">
                    {formatCurrency(selectedExpenseForApproval.total_amount, selectedExpenseForApproval.currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">Solicitado por:</span>
                  <span className="font-medium">
                    {selectedExpenseForApproval.requested_by 
                      ? `${selectedExpenseForApproval.requested_by.first_name} ${selectedExpenseForApproval.requested_by.last_name}`
                      : "-"
                    }
                  </span>
                </div>
              </div>

              {approvalAction === "reject" && (
                <div className="space-y-2">
                  <Label>Motivo del rechazo *</Label>
                  <Textarea
                    value={rejectionReason}
                    onChange={(e) => setRejectionReason(e.target.value)}
                    placeholder="Explica el motivo del rechazo..."
                    rows={3}
                  />
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowApprovalDialog(false)}>
              Cancelar
            </Button>
            {approvalAction === "approve" ? (
              <Button 
                onClick={handleApproveExpense} 
                disabled={saving}
                className="bg-green-600 hover:bg-green-700"
              >
                {saving ? <Spinner className="mr-2 h-4 w-4" /> : <CheckCircle className="mr-2 h-4 w-4" />}
                Aprobar
              </Button>
            ) : (
              <Button 
                variant="destructive"
                onClick={handleRejectExpense} 
                disabled={saving || !rejectionReason}
              >
                {saving ? <Spinner className="mr-2 h-4 w-4" /> : <XCircle className="mr-2 h-4 w-4" />}
                Rechazar
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Diálogo: marcar gasto como pagado eligiendo el banco de salida */}
      <Dialog open={showPaymentDialog} onOpenChange={setShowPaymentDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Marcar como pagado</DialogTitle>
            <DialogDescription>
              Elige la fecha real del pago y el banco de salida. El monto del gasto se descontará del saldo de ese banco.
            </DialogDescription>
          </DialogHeader>

          {selectedExpenseForPayment && (
            <div className="space-y-4">
              <div className="flex items-center justify-between rounded-lg border p-3">
                <div>
                  <p className="text-sm text-muted-foreground">{selectedExpenseForPayment.expense_number}</p>
                  <p className="font-medium">{selectedExpenseForPayment.description}</p>
                </div>
                <p className="text-lg font-semibold">
                  {selectedExpenseForPayment.currency?.symbol || "$"}
                  {Number(selectedExpenseForPayment.total_amount || 0).toLocaleString("es-MX", {
                    minimumFractionDigits: 2,
                  })}
                </p>
              </div>

              <PaymentDateField value={paymentDate} onChange={setPaymentDate} />

              <div className="space-y-2">
                <Label>Banco de salida</Label>
                {paymentBankAccounts.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No hay bancos activos para esta agencia.
                  </p>
                ) : (
                  <Select value={selectedPaymentBankId} onValueChange={setSelectedPaymentBankId}>
                    <SelectTrigger>
                      <SelectValue placeholder="Selecciona un banco" />
                    </SelectTrigger>
                    <SelectContent>
                      {paymentBankAccounts.map((bank) => (
                        <SelectItem key={bank.id} value={bank.id}>
                          {bank.bank_name} - {bank.account_name}
                          {bank.current_balance != null && (
                            <span className="text-muted-foreground">
                              {" "}
                              (Saldo: {selectedExpenseForPayment.currency?.symbol || "$"}
                              {Number(bank.current_balance).toLocaleString("es-MX", {
                                minimumFractionDigits: 2,
                              })}
                              )
                            </span>
                          )}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>

              {selectedPaymentBankId && (() => {
                const bank = paymentBankAccounts.find((b) => b.id === selectedPaymentBankId)
                if (!bank) return null
                const symbol = selectedExpenseForPayment.currency?.symbol || "$"
                if (bank.current_balance == null) {
                  return (
                    <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
                      No se pudo cargar el saldo de este banco. Revísalo en Bancos antes de pagar.
                    </p>
                  )
                }
                const amount = Number(selectedExpenseForPayment.total_amount || 0)
                const newBalance = bank.current_balance - amount
                return (
                  <div className="rounded-lg bg-muted p-3 text-sm">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">
                        {bank.is_shared ? "Saldo actual (cuenta compartida)" : "Saldo actual"}
                      </span>
                      <span>
                        {symbol}
                        {bank.current_balance.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Monto a pagar</span>
                      <span className="text-destructive">
                        -{symbol}
                        {amount.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                    <div className="mt-1 flex justify-between border-t pt-1 font-medium">
                      <span>Saldo resultante</span>
                      <span className={newBalance < 0 ? "text-destructive" : ""}>
                        {symbol}
                        {newBalance.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                  </div>
                )
              })()}

              <div className="space-y-2">
                <Label htmlFor="payment-invoice-number">Número de factura</Label>
                <Input
                  id="payment-invoice-number"
                  value={paymentInvoiceNumber}
                  onChange={(e) => setPaymentInvoiceNumber(e.target.value)}
                  placeholder="Ej. A-1234"
                  maxLength={100}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="payment-receipt-file">
                  Comprobante de pago {PAYMENT_RECEIPT_REQUIRED ? "" : "(opcional)"}
                </Label>
                <Input
                  id="payment-receipt-file"
                  type="file"
                  accept={PAYMENT_RECEIPT_ACCEPT}
                  onChange={(e) => {
                    const file = e.target.files?.[0] || null
                    const fileError = file ? validatePaymentReceiptFile(file) : null
                    setPaymentError(fileError)
                    setPaymentReceiptFile(fileError ? null : file)
                    if (fileError) e.target.value = ""
                  }}
                />
                <p className="text-xs text-muted-foreground">PDF o imagen, hasta 10 MB.</p>
                {!paymentReceiptFile && !PAYMENT_RECEIPT_REQUIRED && (
                  <p className="text-xs text-amber-600">
                    Si no subes el comprobante, el gasto quedará marcado como &quot;Sin comprobante&quot;.
                  </p>
                )}
              </div>

              {paymentError && (
                <p className="text-sm text-destructive" role="alert">
                  {paymentError}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPaymentDialog(false)}>
              Cancelar
            </Button>
            <Button
              onClick={handleMarkAsPaid}
              disabled={
                saving ||
                !selectedPaymentBankId ||
                !!getPaymentDateError(paymentDate) ||
                (PAYMENT_RECEIPT_REQUIRED && !paymentReceiptFile)
              }
              className="bg-emerald-600 hover:bg-emerald-700"
            >
              {saving ? <Spinner className="mr-2 h-4 w-4" /> : <Wallet className="mr-2 h-4 w-4" />}
              Marcar como pagado
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
