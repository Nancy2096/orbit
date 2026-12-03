"use client"

import { useEffect, useMemo, useState } from "react"
import { createClient } from "@/lib/supabase/client"
import { useAgency } from "@/contexts/agency-context"
import { usePermissions } from "@/components/dashboard/permissions-provider"
import { CommissionReasonDialog } from "@/components/commissions/service-commission-dialogs"
import { formatMoneyCode, totalsByCurrency } from "@/lib/commission-money"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { toast } from "sonner"
import { MoreHorizontal } from "lucide-react"

type Person = { first_name: string | null; last_name: string | null; email?: string | null } | null

interface ServiceCommission {
  id: string
  staff_id: string
  description: string | null
  base_amount: number | null
  commission_percentage: number | null
  commission_amount: number
  status: string
  period_date: string | null
  approved_at: string | null
  paid_at: string | null
  payment_id: string
  source_payment_number: string | null
  paid_outside_payroll: boolean | null
  paid_outside_reason: string | null
  rejection_reason: string | null
  staff: { id: string; first_name: string; last_name: string } | null
  client: { company_name: string | null } | null
  account: { account_name: string | null } | null
  currency: { code: string } | null
  approver: Person
  payment: {
    payment_number: string | null
    payment_date: string | null
    invoice_id: string | null
    invoice: { invoice_number: string | null } | null
  } | null
  account_service: { custom_name: string | null; service: { name: string | null } | null } | null
}

type Action = "approve" | "reject" | "paid_outside"

const statusLabels: Record<string, string> = {
  pending: "Pendiente",
  approved: "Aprobada",
  paid: "Pagada",
  cancelled: "Rechazada",
}

const statusVariants: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  pending: "secondary",
  approved: "outline",
  paid: "default",
  cancelled: "destructive",
}

const currencyOf = (c: ServiceCommission) => c.currency?.code || "MXN"
const personName = (p: Person) => (p ? [p.first_name, p.last_name].filter(Boolean).join(" ") || p.email || "—" : "—")
const serviceName = (c: ServiceCommission) =>
  c.account_service?.custom_name || c.account_service?.service?.name || c.description || "—"
const formatDate = (value: string | null | undefined) =>
  value ? new Date(value.length === 10 ? `${value}T12:00:00` : value).toLocaleDateString("es-MX") : "—"

export default function ServiceCommissionsPage() {
  const { selectedAgencyId, loading: agencyLoading } = useAgency()
  const { roleName, fullAccess } = usePermissions()
  const supabase = createClient()
  const canAct = fullAccess || roleName === "superadmin" || roleName === "finanzas"

  const [rows, setRows] = useState<ServiceCommission[]>([])
  const [payrollByCommission, setPayrollByCommission] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [staffFilter, setStaffFilter] = useState("all")
  const [statusFilter, setStatusFilter] = useState("all")
  const [currencyFilter, setCurrencyFilter] = useState("all")
  const [dateFrom, setDateFrom] = useState("")
  const [dateTo, setDateTo] = useState("")
  const [target, setTarget] = useState<{ row: ServiceCommission; action: Action } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (selectedAgencyId) load()
    else {
      setRows([])
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAgencyId])

  const load = async () => {
    if (!selectedAgencyId) return
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from("commissions")
        .select(`
          id, staff_id, description, base_amount, commission_percentage, commission_amount, status,
          period_date, approved_at, paid_at, payment_id, source_payment_number,
          paid_outside_payroll, paid_outside_reason, rejection_reason,
          staff:staff(id, first_name, last_name),
          client:clients(company_name),
          account:accounts(account_name),
          currency:currencies(code),
          approver:users!commissions_approved_by_fkey(first_name, last_name, email),
          payment:payments(payment_number, payment_date, invoice_id, invoice:invoices(invoice_number)),
          account_service:account_services(custom_name, service:services(name))
        `)
        .eq("agency_id", selectedAgencyId)
        .not("payment_id", "is", null)
        .order("created_at", { ascending: false })
      if (error) throw error
      const list = (data || []) as unknown as ServiceCommission[]
      setRows(list)

      // Nómina que pagó cada comisión: se busca en la foto guardada de las nóminas pagadas.
      const paidInPayroll = list.filter((c) => c.status === "paid" && !c.paid_outside_payroll)
      if (paidInPayroll.length > 0) {
        const { data: periods } = await supabase
          .from("payroll_periods")
          .select("period_name, entries_snapshot, start_date")
          .eq("agency_id", selectedAgencyId)
          .eq("status", "paid")
          .order("start_date", { ascending: true })
        const found: Record<string, string> = {}
        for (const p of periods || []) {
          const snapshot = typeof p.entries_snapshot === "string" ? p.entries_snapshot : JSON.stringify(p.entries_snapshot ?? "")
          for (const c of paidInPayroll) {
            if (!found[c.id] && snapshot.includes(c.id)) found[c.id] = p.period_name
          }
        }
        setPayrollByCommission(found)
      } else {
        setPayrollByCommission({})
      }
    } catch (error) {
      console.error("Error loading service commissions:", error)
      toast.error("No se pudieron cargar las comisiones de servicios")
    } finally {
      setLoading(false)
    }
  }

  const staffOptions = useMemo(() => {
    const map = new Map<string, string>()
    rows.forEach((r) => r.staff && map.set(r.staff.id, `${r.staff.first_name} ${r.staff.last_name}`))
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]))
  }, [rows])

  const currencyOptions = useMemo(() => Array.from(new Set(rows.map(currencyOf))).sort(), [rows])

  const filtered = rows.filter((r) => {
    if (staffFilter !== "all" && r.staff_id !== staffFilter) return false
    if (statusFilter !== "all" && r.status !== statusFilter) return false
    if (currencyFilter !== "all" && currencyOf(r) !== currencyFilter) return false
    const date = r.payment?.payment_date || r.period_date
    if (dateFrom && (!date || date < dateFrom)) return false
    if (dateTo && (!date || date > dateTo)) return false
    return true
  })

  const totalsFor = (status?: string) =>
    totalsByCurrency(
      status ? filtered.filter((r) => r.status === status) : filtered,
      currencyOf,
      (r) => r.commission_amount,
    )

  const summaryCards = [
    { title: "Total", totals: totalsFor() },
    { title: "Pendientes", totals: totalsFor("pending") },
    { title: "Aprobadas", totals: totalsFor("approved") },
    { title: "Pagadas", totals: totalsFor("paid") },
  ]

  const payrollLabel = (r: ServiceCommission) => {
    if (r.status !== "paid") return "—"
    if (r.paid_outside_payroll) return `Fuera de nómina · ${formatDate(r.paid_at)}`
    return payrollByCommission[r.id] || "Nómina pagada"
  }

  const handleConfirm = async ({ reason, date }: { reason: string; date: string }) => {
    if (!target) return
    const { row, action } = target
    setSaving(true)
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser()
      if (!user) {
        toast.error("Debes iniciar sesión")
        return
      }
      const now = new Date().toISOString()
      const update =
        action === "approve"
          ? { status: "approved", approved_by: user.id, approved_at: now, updated_at: now }
          : action === "reject"
            ? { status: "cancelled", rejection_reason: reason, updated_at: now }
            : {
                status: "paid",
                paid_at: `${date}T12:00:00-06:00`,
                paid_outside_payroll: true,
                paid_outside_reason: reason,
                paid_outside_by: user.id,
                paid_outside_marked_at: now,
                updated_at: now,
              }
      const allowedFrom = action === "approve" ? ["pending"] : ["pending", "approved"]

      const { data: updated, error } = await supabase
        .from("commissions")
        .update(update)
        .eq("id", row.id)
        .in("status", allowedFrom)
        .select("id")
      if (error) throw error
      if (!updated || updated.length === 0) {
        toast.error("La comisión cambió de estado; recarga la página")
        return
      }

      const actionName =
        action === "approve"
          ? "commission_approved"
          : action === "reject"
            ? "commission_rejected"
            : "commission_paid_outside_payroll"
      const actionText =
        action === "approve" ? "aprobada" : action === "reject" ? "rechazada" : "marcada como pagada fuera de nómina"
      const invoiceId = row.payment?.invoice_id
      const { error: historyError } = await supabase.from("finance_history").insert({
        entity_type: invoiceId ? "invoice" : "commission",
        entity_id: invoiceId || row.id,
        action: actionName,
        description: `Comisión de ${personName(row.staff)} ${actionText}: ${serviceName(row)} (${formatMoneyCode(row.commission_amount, currencyOf(row))})`,
        user_id: user.id,
        details: {
          commission_id: row.id,
          payment_id: row.payment_id,
          payment_number: row.payment?.payment_number ?? row.source_payment_number,
          amount: row.commission_amount,
          currency: currencyOf(row),
          previous_status: row.status,
          reason,
          paid_date: action === "paid_outside" ? date : undefined,
          by_email: user.email,
        },
      })
      if (historyError) console.error("Error writing commission history:", historyError)

      toast.success(`Comisión ${actionText}`)
      setTarget(null)
      await load()
    } catch (error) {
      console.error("Error updating service commission:", error)
      toast.error(error instanceof Error ? error.message : "No se pudo actualizar la comisión")
    } finally {
      setSaving(false)
    }
  }

  const dialogCopy: Record<Action, { title: string; confirm: string }> = {
    approve: { title: "Aprobar comisión", confirm: "Aprobar" },
    reject: { title: "Rechazar comisión", confirm: "Rechazar" },
    paid_outside: { title: "Marcar como pagada fuera de nómina", confirm: "Marcar como pagada" },
  }

  if (agencyLoading || loading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Spinner className="size-6" />
      </div>
    )
  }

  return (
    <main className="flex flex-col gap-6 p-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold text-balance">Comisiones Servicios</h1>
        <p className="text-sm text-muted-foreground text-pretty">
          Comisiones generadas por pagos de clientes. Al aprobarse entran en la columna Comisiones servicios de la
          nómina, convertidas a MXN con el tipo de cambio de cada colaborador.
        </p>
      </header>

      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4" aria-label="Totales por moneda">
        {summaryCards.map((card) => (
          <Card key={card.title}>
            <CardHeader className="pb-2">
              <CardDescription>{card.title}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-1">
              {card.totals.length === 0 ? (
                <span className="text-xl font-semibold">{formatMoneyCode(0)}</span>
              ) : (
                card.totals.map((t) => (
                  <span key={t.code} className="text-xl font-semibold tabular-nums">
                    {formatMoneyCode(t.total, t.code)}
                  </span>
                ))
              )}
            </CardContent>
          </Card>
        ))}
      </section>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Filtros</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="flex flex-col gap-2">
            <Label>Asesora</Label>
            <Select value={staffFilter} onValueChange={setStaffFilter}>
              <SelectTrigger aria-label="Filtrar por asesora">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas</SelectItem>
                {staffOptions.map(([id, name]) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label>Estado</Label>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger aria-label="Filtrar por estado">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {Object.entries(statusLabels).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label>Moneda</Label>
            <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
              <SelectTrigger aria-label="Filtrar por moneda">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas</SelectItem>
                {currencyOptions.map((code) => (
                  <SelectItem key={code} value={code}>
                    {code}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="date-from">Pago desde</Label>
            <Input id="date-from" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="date-to">Pago hasta</Label>
            <Input id="date-to" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Asesora</TableHead>
                <TableHead>Cliente</TableHead>
                <TableHead>Cuenta</TableHead>
                <TableHead>Factura</TableHead>
                <TableHead>Folio pago</TableHead>
                <TableHead>Fecha pago</TableHead>
                <TableHead>Servicio</TableHead>
                <TableHead className="text-right">%</TableHead>
                <TableHead className="text-right">Base (sin IVA)</TableHead>
                <TableHead className="text-right">Comisión</TableHead>
                <TableHead>Moneda</TableHead>
                <TableHead>Estado</TableHead>
                <TableHead>Nómina</TableHead>
                <TableHead>Aprobó</TableHead>
                {canAct && <TableHead className="sr-only">Acciones</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={canAct ? 15 : 14} className="py-10 text-center text-muted-foreground">
                    No hay comisiones de servicios con estos filtros.
                  </TableCell>
                </TableRow>
              ) : (
                filtered.map((r) => {
                  const code = currencyOf(r)
                  const open = r.status === "pending" || r.status === "approved"
                  return (
                    <TableRow key={r.id}>
                      <TableCell className="whitespace-nowrap">{personName(r.staff)}</TableCell>
                      <TableCell>{r.client?.company_name || "—"}</TableCell>
                      <TableCell>{r.account?.account_name || "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">{r.payment?.invoice?.invoice_number || "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">
                        {r.payment?.payment_number || r.source_payment_number || "—"}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(r.payment?.payment_date)}</TableCell>
                      <TableCell>{serviceName(r)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.commission_percentage != null ? `${Number(r.commission_percentage)}%` : "—"}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right tabular-nums">
                        {formatMoneyCode(r.base_amount, code)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right font-medium tabular-nums">
                        {formatMoneyCode(r.commission_amount, code)}
                      </TableCell>
                      <TableCell>{code}</TableCell>
                      <TableCell>
                        <Badge
                          variant={statusVariants[r.status] || "outline"}
                          title={r.rejection_reason || r.paid_outside_reason || undefined}
                        >
                          {statusLabels[r.status] || r.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{payrollLabel(r)}</TableCell>
                      <TableCell className="whitespace-nowrap">{personName(r.approver)}</TableCell>
                      {canAct && (
                        <TableCell>
                          {open && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" aria-label="Acciones de la comisión">
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {r.status === "pending" && (
                                  <DropdownMenuItem onClick={() => setTarget({ row: r, action: "approve" })}>
                                    Aprobar
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem onClick={() => setTarget({ row: r, action: "paid_outside" })}>
                                  Pagada fuera de nómina
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  className="text-destructive"
                                  onClick={() => setTarget({ row: r, action: "reject" })}
                                >
                                  Rechazar
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <CommissionReasonDialog
        open={!!target}
        title={target ? dialogCopy[target.action].title : ""}
        confirmLabel={target ? dialogCopy[target.action].confirm : ""}
        summary={
          target
            ? `${personName(target.row.staff)} · ${serviceName(target.row)} · ${formatMoneyCode(
                target.row.commission_amount,
                currencyOf(target.row),
              )}`
            : ""
        }
        withDate={target?.action === "paid_outside"}
        destructive={target?.action === "reject"}
        saving={saving}
        onClose={() => setTarget(null)}
        onConfirm={handleConfirm}
      />
    </main>
  )
}
