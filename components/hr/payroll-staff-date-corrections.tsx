"use client"

import { useState } from "react"
import { toast } from "sonner"
import { CalendarClock, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE } from "@/lib/date-limits"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { postReconciliation, todayInMexico } from "@/components/hr/payroll-reconciliation"

export interface StaffDateRow {
  key: string
  staff_id: string
  name: string
  bank_name: string | null
  currency: string | null
  amount: number | null
  movement_date: string | null
  bank_account_id: string | null
  currency_id: string | null
  agency_id: string | null
  corrected: boolean
  can_revert: boolean
  revert_kind: "payment" | "date" | null
}

export interface PaymentBankAccount {
  id: string
  bank_name: string
  account_name: string | null
  currency_id: string | null
  agency_id: string | null
  currency: string | null
}

const NO_BANK_CHANGE = "__same__"

const fmtMoney = (n: number | null, code: string | null) =>
  n == null
    ? "—"
    : `${n.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${code || "MXN"}`

const fmtDay = (d: string | null) => {
  if (!d) return "—"
  const [y, m, day] = d.slice(0, 10).split("-").map(Number)
  return new Date(y, m - 1, day).toLocaleDateString("es-MX", { day: "2-digit", month: "short", year: "numeric" })
}

// Motivo + nombre de quien hace el cambio (la cuenta de finanzas es compartida).
function ReasonAndName({
  idPrefix,
  reason,
  actorName,
  onReason,
  onActorName,
}: {
  idPrefix: string
  reason: string
  actorName: string
  onReason: (v: string) => void
  onActorName: (v: string) => void
}) {
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-reason`}>Motivo</Label>
        <Textarea
          id={`${idPrefix}-reason`}
          rows={3}
          maxLength={1000}
          value={reason}
          onChange={(e) => onReason(e.target.value)}
          placeholder="Por ejemplo: el banco aplicó el pago al día siguiente"
        />
        <p className="text-xs text-muted-foreground">Mínimo 5 caracteres.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-name`}>Nombre de quien hace el cambio</Label>
        <Input
          id={`${idPrefix}-name`}
          value={actorName}
          maxLength={120}
          autoComplete="name"
          onChange={(e) => onActorName(e.target.value)}
          placeholder="Nombre y apellido"
        />
      </div>
    </>
  )
}

export function StaffDateCorrections({
  periodId,
  legacy,
  rows,
  missingLineBanks,
  bankAccounts,
  onChanged,
}: {
  periodId: string
  legacy: boolean
  rows: StaffDateRow[]
  missingLineBanks: string[]
  bankAccounts: PaymentBankAccount[]
  onChanged: () => void | Promise<void>
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [correctOpen, setCorrectOpen] = useState(false)
  const [revertRow, setRevertRow] = useState<StaffDateRow | null>(null)
  const [date, setDate] = useState("")
  const [bankId, setBankId] = useState(NO_BANK_CHANGE)
  const [reason, setReason] = useState("")
  const [actorName, setActorName] = useState("")
  const [busy, setBusy] = useState(false)

  const staffIds = Array.from(new Set(rows.map((r) => r.staff_id)))
  const allSelected = staffIds.length > 0 && staffIds.every((id) => selected.has(id))
  const validText = reason.trim().length >= 5 && actorName.trim().length >= 3

  // Solo se ofrece cambio de banco si todos los seleccionados están en la misma moneda y agencia.
  const selectedRows = rows.filter((r) => selected.has(r.staff_id))
  const currencies = new Set(selectedRows.map((r) => r.currency_id ?? ""))
  const agencies = new Set(selectedRows.map((r) => r.agency_id ?? ""))
  const sameGroup = selectedRows.length > 0 && currencies.size === 1 && agencies.size === 1 && !currencies.has("")
  const groupCurrency = sameGroup ? selectedRows[0].currency_id : null
  const groupAgency = sameGroup ? selectedRows[0].agency_id : null
  const bankOptions = sameGroup
    ? bankAccounts.filter((a) => a.currency_id === groupCurrency && a.agency_id === groupAgency)
    : []
  const selectedBanks = new Set(selectedRows.map((r) => r.bank_account_id))
  const newBank = bankId === NO_BANK_CHANGE ? null : bankId
  const bankIsNoop = newBank !== null && selectedBanks.size === 1 && selectedBanks.has(newBank)
  const validCorrect =
    (!!date || (!!newBank && !bankIsNoop)) && (!date || date <= todayInMexico()) && validText && selected.size > 0

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const resetForm = () => {
    setReason("")
    setDate("")
    setBankId(NO_BANK_CHANGE)
  }

  const submitCorrect = async () => {
    if (!validCorrect || busy) return
    setBusy(true)
    try {
      const { results } = await postReconciliation(periodId, {
        action: "correct_staff_payment",
        date: date || null,
        bankAccountId: newBank,
        staffIds: Array.from(selected),
        reason: reason.trim(),
        actorName: actorName.trim(),
      })
      const failed = (results as { error?: string }[]).filter((r) => r.error)
      const done = (results as unknown[]).length - failed.length
      if (done > 0) toast.success(`Pago corregido para ${done} colaborador(es)`)
      if (failed.length > 0) toast.error(`${failed.length} sin cambio: ${failed[0].error}`)
      setSelected(new Set())
      resetForm()
      setCorrectOpen(false)
      await onChanged()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo corregir el pago")
    } finally {
      setBusy(false)
    }
  }

  const submitRevert = async () => {
    if (!revertRow || !validText || busy) return
    setBusy(true)
    try {
      await postReconciliation(periodId, {
        action: revertRow.revert_kind === "payment" ? "revert_staff_payment" : "revert_staff_date",
        staffId: revertRow.staff_id,
        reason: reason.trim(),
        actorName: actorName.trim(),
      })
      toast.success(`Corrección de ${revertRow.name} revertida`)
      resetForm()
      setRevertRow(null)
      await onChanged()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo revertir")
    } finally {
      setBusy(false)
    }
  }

  const description = legacy
    ? "Nómina del esquema anterior: al corregir fecha o banco, la línea del colaborador se separa del movimiento agrupado. Los montos no cambian."
    : "Cambia la fecha y/o el banco del pago y de su movimiento bancario. El monto no cambia."

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="h-4 w-4" />
          Fechas de pago por colaborador
        </CardTitle>
        <CardDescription className="text-pretty">{description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {legacy && missingLineBanks.length > 0 && (
          <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground text-pretty">
            {rows.length === 0 ? "Esta nómina no tiene" : "Algunos movimientos no tienen"} el desglose por
            colaborador ({Array.from(new Set(missingLineBanks)).join(", ")}). La corrección por colaborador estará
            disponible cuando se reconstruya su desglose.
          </p>
        )}

        {rows.length > 0 && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="staff-date-all"
                  checked={allSelected}
                  onCheckedChange={(v) => setSelected(v === true ? new Set(staffIds) : new Set())}
                />
                <Label htmlFor="staff-date-all" className="text-sm font-normal">
                  Seleccionar todos ({selected.size} de {staffIds.length})
                </Label>
              </div>
              <Button disabled={selected.size === 0} onClick={() => setCorrectOpen(true)}>
                Corregir pago
              </Button>
            </div>

            <ul className="divide-y rounded-md border">
              {rows.map((r) => (
                <li key={r.key} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                  <Checkbox
                    id={`sd-${r.key}`}
                    checked={selected.has(r.staff_id)}
                    onCheckedChange={(v) => toggle(r.staff_id, v === true)}
                    aria-label={`Seleccionar a ${r.name}`}
                  />
                  <div className="flex min-w-40 flex-1 flex-col">
                    <label htmlFor={`sd-${r.key}`} className="font-medium">
                      {r.name}
                    </label>
                    <span className="text-xs text-muted-foreground">
                      {r.bank_name || "Sin movimiento bancario"} · {fmtMoney(r.amount, r.currency)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="tabular-nums">{fmtDay(r.movement_date)}</span>
                    {r.corrected && <Badge variant="secondary">Corregida</Badge>}
                    {r.can_revert && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setRevertRow(r)}
                        aria-label={`Revertir corrección de ${r.name}`}
                      >
                        <Undo2 className="mr-1 h-3.5 w-3.5" />
                        Revertir
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        {rows.length === 0 && !(legacy && missingLineBanks.length > 0) && (
          <p className="text-sm text-muted-foreground">
            {legacy
              ? "No hay colaboradores con desglose en esta nómina."
              : "Aún no hay fechas reales capturadas. Captúralas en la tabla de la nómina."}
          </p>
        )}
      </CardContent>

      <Dialog open={correctOpen} onOpenChange={(o) => !busy && setCorrectOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Corregir pago</DialogTitle>
            <DialogDescription className="text-pretty">
              {selected.size} colaborador(es). Cambia la fecha, el banco o ambos.{" "}
              {legacy ? "Su línea se separa del movimiento agrupado. " : ""}Los montos no cambian. Queda registrado en
              la bitácora.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-date-new">Fecha real de pago</Label>
              <Input
                id="staff-date-new"
                type="date"
                className="w-44"
                value={date}
                min={MIN_RECORD_DATE}
                max={todayInMexico()}
                onChange={(e) => setDate(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">Déjala vacía para conservar la fecha actual.</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-bank-new">Banco de salida</Label>
              <Select value={bankId} onValueChange={setBankId} disabled={!sameGroup}>
                <SelectTrigger id="staff-bank-new" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_BANK_CHANGE}>Sin cambio de banco</SelectItem>
                  {bankOptions.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.bank_name}
                      {a.account_name ? ` · ${a.account_name}` : ""} ({a.currency || "—"})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground text-pretty">
                {sameGroup
                  ? "Solo cuentas activas de la misma moneda y agencia."
                  : "Para cambiar el banco, selecciona colaboradores de la misma moneda y agencia."}
                {bankIsNoop ? " Ya están en esa cuenta." : ""}
              </p>
            </div>
            <ReasonAndName
              idPrefix="staff-date"
              reason={reason}
              actorName={actorName}
              onReason={setReason}
              onActorName={setActorName}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCorrectOpen(false)} disabled={busy}>
              Cancelar
            </Button>
            <Button onClick={submitCorrect} disabled={!validCorrect || busy}>
              {busy && <Spinner className="mr-2 h-4 w-4" />}
              Guardar corrección
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revertRow} onOpenChange={(o) => !busy && !o && setRevertRow(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revertir corrección</DialogTitle>
            <DialogDescription className="text-pretty">
              {revertRow?.revert_kind === "payment"
                ? `La fecha y el banco del pago de ${revertRow?.name ?? ""} regresan a los que tenía antes de la última corrección. Los montos no cambian.`
                : legacy
                  ? `La línea de ${revertRow?.name ?? ""} vuelve al movimiento de ${revertRow?.bank_name ?? "su banco"} y se borra el movimiento separado. El total no cambia.`
                  : `La fecha de ${revertRow?.name ?? ""} regresa a la que tenía antes de la última corrección.`}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <ReasonAndName
              idPrefix="staff-revert"
              reason={reason}
              actorName={actorName}
              onReason={setReason}
              onActorName={setActorName}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevertRow(null)} disabled={busy}>
              Cancelar
            </Button>
            <Button onClick={submitRevert} disabled={!validText || busy}>
              {busy && <Spinner className="mr-2 h-4 w-4" />}
              Revertir
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
