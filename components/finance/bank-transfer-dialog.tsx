"use client"

import { useMemo, useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { AlertTriangle, ArrowRight } from "lucide-react"
import { createClient } from "@/lib/supabase/client"
import { bankAccountGroupKey } from "@/lib/bank-account-identity"
import { MIN_RECORD_DATE, MAX_RECORD_DATE } from "@/lib/date-limits"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Checkbox } from "@/components/ui/checkbox"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

interface TransferAccount {
  id: string
  bank_name: string
  account_name: string | null
  account_number: string | null
  clabe: string | null
  currency_id: string
  agency_id: string
  currency: { code: string } | null
  agency: { name: string } | null
}

const one = <T,>(value: T | T[] | null): T | null => (Array.isArray(value) ? (value[0] ?? null) : value)

async function loadAccounts(): Promise<TransferAccount[]> {
  const { data, error } = await createClient()
    .from("bank_accounts")
    .select(
      "id, bank_name, account_name, account_number, clabe, currency_id, agency_id, currency:currencies(code), agency:agencies(name)",
    )
    .eq("is_active", true)
    .order("bank_name")
  if (error) throw new Error(error.message)
  return ((data ?? []) as unknown as (TransferAccount & { currency: unknown; agency: unknown })[]).map((a) => ({
    ...a,
    currency: one(a.currency as TransferAccount["currency"] | TransferAccount["currency"][]),
    agency: one(a.agency as TransferAccount["agency"] | TransferAccount["agency"][]),
  }))
}

interface ResponsibleStaff {
  id: string
  first_name: string
  last_name: string
  position: string | null
}

const SELF = "self"

async function loadResponsibleStaff(): Promise<ResponsibleStaff[]> {
  const { data, error } = await createClient()
    .from("staff")
    .select("id, first_name, last_name, position")
    .eq("is_active", true)
    .eq("employment_status", "active")
    .order("first_name")
  if (error) throw new Error(error.message)
  return (data ?? []) as ResponsibleStaff[]
}

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

const accountLabel = (a: TransferAccount) =>
  `${a.bank_name.trim()} · ${a.agency?.name ?? "Sin agencia"} · ${a.currency?.code ?? ""}`

const money = (value: number, code?: string) =>
  `${value.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${code ?? ""}`.trim()

const EMPTY = { from: "", to: "", fromAmount: "", toAmount: "", fee: "", date: today(), reference: "", description: "" }

type FeeSide = "origin" | "destination"

const isPayoneer = (a?: TransferAccount) => Boolean(a && /payoneer/i.test(a.bank_name))

export function BankTransferDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const { data: accounts, error, isLoading } = useSWR(open ? "bank-transfer-accounts" : null, loadAccounts)
  const [form, setForm] = useState(EMPTY)
  const [confirmInter, setConfirmInter] = useState(false)
  const [feeAsExpense, setFeeAsExpense] = useState(false)
  const [responsible, setResponsible] = useState(SELF)
  const [feeSideChoice, setFeeSideChoice] = useState<FeeSide | null>(null)
  const { data: staff, error: staffError } = useSWR(
    open && feeAsExpense ? "bank-transfer-responsible-staff" : null,
    loadResponsibleStaff,
  )
  const [saving, setSaving] = useState(false)

  const byId = useMemo(() => new Map((accounts ?? []).map((a) => [a.id, a])), [accounts])
  const from = byId.get(form.from)
  const to = byId.get(form.to)
  const fromKey = from ? bankAccountGroupKey(from, from.currency_id) : null
  const destinations = (accounts ?? []).filter(
    (a) => a.id !== form.from && (!fromKey || bankAccountGroupKey(a, a.currency_id) !== fromKey),
  )
  const sameCurrency = !from || !to || from.currency_id === to.currency_id
  const interAgency = Boolean(from && to && from.agency_id !== to.agency_id)

  const fromAmount = Number(form.fromAmount)
  const toAmount = sameCurrency ? fromAmount : Number(form.toAmount)
  const fee = form.fee === "" ? 0 : Number(form.fee)
  const feeSide: FeeSide = feeSideChoice ?? (isPayoneer(from) && isPayoneer(to) ? "destination" : "origin")
  const feeAccount = feeSide === "destination" ? to : from
  const feeTooHigh = feeSide === "destination" && fee > 0 && toAmount > 0 && fee >= toAmount
  const valid =
    from &&
    to &&
    fromAmount > 0 &&
    toAmount > 0 &&
    fee >= 0 &&
    !feeTooHigh &&
    form.date &&
    (!interAgency || confirmInter)

  const update = (patch: Partial<typeof EMPTY>) => setForm((f) => ({ ...f, ...patch }))

  const close = (next: boolean) => {
    if (saving) return
    if (!next) {
      setForm({ ...EMPTY, date: today() })
      setConfirmInter(false)
      setFeeAsExpense(false)
      setResponsible(SELF)
      setFeeSideChoice(null)
    }
    onOpenChange(next)
  }

  const submit = async () => {
    if (!valid) return
    setSaving(true)
    try {
      const response = await fetch("/api/bank-transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from_account_id: form.from,
          to_account_id: form.to,
          from_amount: fromAmount,
          to_amount: toAmount,
          fee_amount: fee,
          fee_charged_to: fee > 0 ? feeSide : "origin",
          transfer_date: form.date,
          reference: form.reference,
          description: form.description,
          confirm_inter_agency: confirmInter,
          fee_as_expense: fee > 0 && feeAsExpense,
          expense_staff_id: fee > 0 && feeAsExpense && responsible !== SELF ? responsible : null,
        }),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        toast.error(result.error || "No se pudo registrar el traspaso")
        return
      }
      toast.success(
        fee > 0 && feeAsExpense ? "Traspaso registrado; la comisión quedó como gasto pagado" : "Traspaso registrado",
      )
      setSaving(false)
      close(false)
      onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Traspaso entre cuentas</DialogTitle>
          <DialogDescription>
            Registra la salida en la cuenta origen y la entrada en la destino en un solo paso.
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <div className="flex justify-center py-8">
            <Spinner />
          </div>
        ) : error ? (
          <p className="py-4 text-sm text-destructive">No se pudieron cargar las cuentas.</p>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-end">
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor="transfer-from">Sale de</Label>
                <Select
                  value={form.from}
                  onValueChange={(v) => {
                    const next = byId.get(v)
                    const current = byId.get(form.to)
                    const clash =
                      next &&
                      current &&
                      (current.id === v ||
                        bankAccountGroupKey(current, current.currency_id) === bankAccountGroupKey(next, next.currency_id))
                    update({ from: v, ...(clash ? { to: "" } : {}) })
                    setConfirmInter(false)
                    setFeeSideChoice(null)
                  }}
                >
                  <SelectTrigger id="transfer-from" className="w-full">
                    <SelectValue placeholder="Cuenta origen" />
                  </SelectTrigger>
                  <SelectContent>
                    {(accounts ?? []).map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {accountLabel(a)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <ArrowRight className="hidden h-4 w-4 text-muted-foreground sm:mb-3 sm:block" aria-hidden="true" />
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor="transfer-to">Entra a</Label>
                <Select
                  value={form.to}
                  onValueChange={(v) => {
                    update({ to: v })
                    setConfirmInter(false)
                    setFeeSideChoice(null)
                  }}
                  disabled={!form.from}
                >
                  <SelectTrigger id="transfer-to" className="w-full">
                    <SelectValue placeholder="Cuenta destino" />
                  </SelectTrigger>
                  <SelectContent>
                    {destinations.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {accountLabel(a)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {from ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                No aparece la misma cuenta física de la otra agencia: es el mismo dinero.
              </p>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor="transfer-amount">
                  {sameCurrency ? "Monto" : `Sale (${from?.currency?.code ?? ""})`}
                </Label>
                <Input
                  id="transfer-amount"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="0.01"
                  value={form.fromAmount}
                  onChange={(e) => update({ fromAmount: e.target.value })}
                />
              </div>
              {!sameCurrency ? (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="transfer-to-amount">Entra ({to?.currency?.code ?? ""})</Label>
                  <Input
                    id="transfer-to-amount"
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="0.01"
                    value={form.toAmount}
                    onChange={(e) => update({ toAmount: e.target.value })}
                  />
                </div>
              ) : null}
              <div className="flex flex-col gap-2">
                <Label htmlFor="transfer-fee">Comisión bancaria (opcional)</Label>
                <Input
                  id="transfer-fee"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                  placeholder="0.00"
                  value={form.fee}
                  onChange={(e) => update({ fee: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="transfer-date">Fecha</Label>
                <Input
                  id="transfer-date"
                  type="date"
                  min={MIN_RECORD_DATE}
                  max={MAX_RECORD_DATE}
                  value={form.date}
                  onChange={(e) => update({ date: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-2 sm:col-span-2">
                <Label htmlFor="transfer-reference">Referencia</Label>
                <Input
                  id="transfer-reference"
                  maxLength={200}
                  value={form.reference}
                  onChange={(e) => update({ reference: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-2 sm:col-span-2">
                <Label htmlFor="transfer-description">Descripción</Label>
                <Textarea
                  id="transfer-description"
                  maxLength={500}
                  rows={2}
                  placeholder="Se genera sola si la dejas vacía"
                  value={form.description}
                  onChange={(e) => update({ description: e.target.value })}
                />
              </div>
            </div>

            {fee > 0 ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 text-sm font-medium">La comisión se descuenta de</legend>
                <RadioGroup
                  value={feeSide}
                  onValueChange={(v) => setFeeSideChoice(v as FeeSide)}
                  className="grid gap-2 sm:grid-cols-2"
                >
                  <label className="flex items-center gap-2 text-sm">
                    <RadioGroupItem value="origin" id="fee-side-origin" />
                    {`Origen${from ? ` · ${from.bank_name.trim()}` : ""}`}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <RadioGroupItem value="destination" id="fee-side-destination" />
                    {`Destino${to ? ` · ${to.bank_name.trim()}` : ""}`}
                  </label>
                </RadioGroup>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {feeSide === "destination"
                    ? `La salida de comisión se registra en la cuenta destino, en ${to?.currency?.code ?? "su moneda"} y con la misma fecha.`
                    : `La salida de comisión se registra en la cuenta origen, en ${from?.currency?.code ?? "su moneda"} y con la misma fecha.`}
                  {isPayoneer(from) && isPayoneer(to) ? " Payoneer cobra la comisión en la cuenta destino." : ""}
                </p>
                {feeTooHigh ? (
                  <p className="text-xs text-destructive">La comisión debe ser menor que el monto que entra.</p>
                ) : null}
              </fieldset>
            ) : null}

            {fee > 0 ? (
              <div className="flex flex-col gap-1">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={feeAsExpense} onCheckedChange={(v) => setFeeAsExpense(v === true)} />
                  Registrar la comisión también como gasto
                </label>
                <p className="pl-6 text-xs leading-relaxed text-muted-foreground">
                  Crea un gasto pagado en &quot;Comisiones bancarias&quot; ligado a este traspaso
                  {feeAccount ? `, en ${feeAccount.bank_name.trim()} (${feeAccount.agency?.name ?? "sin agencia"})` : ""}.
                  No crea otro movimiento bancario. Si anulas el traspaso, el gasto se cancela.
                </p>
                {feeAsExpense ? (
                  <div className="flex flex-col gap-2 pl-6 pt-2">
                    <Label htmlFor="transfer-expense-staff">Responsable del gasto</Label>
                    <Select value={responsible} onValueChange={setResponsible}>
                      <SelectTrigger id="transfer-expense-staff" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SELF}>Mi ficha en Personal</SelectItem>
                        {(staff ?? []).map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {`${s.first_name} ${s.last_name}`.trim()}
                            {s.position ? ` · ${s.position}` : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {staffError ? (
                      <p className="text-xs text-destructive">No se pudo cargar Personal; se usará tu ficha.</p>
                    ) : (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Si tu usuario no tiene ficha activa en Personal, elige a quien responde por el gasto.
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}

            {interAgency ? (
              <div className="flex flex-col gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                <p className="flex items-start gap-2 text-sm leading-relaxed">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                  <span>
                    El dinero pasa de {from?.agency?.name} a {to?.agency?.name}. Quedará marcado como traspaso
                    entre agencias.
                  </span>
                </p>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={confirmInter} onCheckedChange={(v) => setConfirmInter(v === true)} />
                  Confirmo que es un traspaso entre agencias
                </label>
              </div>
            ) : null}

            {from && to && fromAmount > 0 && toAmount > 0 ? (
              <div className="rounded-md bg-muted p-3 text-sm leading-relaxed">
                {feeSide === "destination" ? (
                  <>
                    <p>
                      Sale de {from.bank_name.trim()}: {money(fromAmount, from.currency?.code)}
                    </p>
                    <p>
                      Entra a {to.bank_name.trim()}: {money(toAmount - (fee > 0 ? fee : 0), to.currency?.code)}
                      {fee > 0
                        ? ` (${money(toAmount, to.currency?.code)} menos ${money(fee, to.currency?.code)} de comisión)`
                        : ""}
                    </p>
                  </>
                ) : (
                  <>
                    <p>
                      Sale de {from.bank_name.trim()}: {money(fromAmount + (fee > 0 ? fee : 0), from.currency?.code)}
                      {fee > 0 ? ` (incluye ${money(fee, from.currency?.code)} de comisión)` : ""}
                    </p>
                    <p>
                      Entra a {to.bank_name.trim()}: {money(toAmount, to.currency?.code)}
                    </p>
                  </>
                )}
              </div>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={saving}>
            Cancelar
          </Button>
          <Button onClick={submit} disabled={!valid || saving}>
            {saving ? <Spinner /> : null}
            Registrar traspaso
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function VoidBankTransferDialog({
  transferId,
  onOpenChange,
  onVoided,
}: {
  transferId: string | null
  onOpenChange: (open: boolean) => void
  onVoided: () => void
}) {
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)

  const close = (next: boolean) => {
    if (saving) return
    if (!next) setReason("")
    onOpenChange(next)
  }

  const submit = async () => {
    if (!transferId || !reason.trim()) return
    setSaving(true)
    try {
      const response = await fetch(`/api/bank-transfers/${transferId}/void`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        toast.error(result.error || "No se pudo anular el traspaso")
        return
      }
      toast.success("Traspaso anulado; se quitaron sus movimientos")
      setSaving(false)
      close(false)
      onVoided()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={Boolean(transferId)} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Anular traspaso</DialogTitle>
          <DialogDescription>
            Se quitan la salida, la entrada y la comisión de este traspaso. Si la comisión se registró como
            gasto, ese gasto queda cancelado. El traspaso queda anulado con su historial.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="void-reason">Motivo</Label>
          <Textarea
            id="void-reason"
            maxLength={500}
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={saving}>
            Cancelar
          </Button>
          <Button variant="destructive" onClick={submit} disabled={!reason.trim() || saving}>
            {saving ? <Spinner /> : null}
            Anular traspaso
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
