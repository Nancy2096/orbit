"use client"

import { useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { bankAccountApi, jsonFetcher } from "@/lib/bank-accounts-client"
import type { BankAuditAction, BankAuditEntry, BankGroupRow } from "@/lib/bank-account-identity"
import { formatDateOnly } from "@/lib/date-mx"

interface HistoryAccount {
  ids: string[]
  bank_name: string
  account_name: string
  isShared: boolean
  currency: { code: string; symbol: string } | null
}

const ACTION_LABELS: Record<BankAuditAction, string> = {
  created: "Cuenta creada",
  updated: "Datos editados",
  deactivated: "Cuenta desactivada",
  reactivated: "Cuenta reactivada",
  deleted: "Cuenta borrada",
  initial_balance_set: "Saldo inicial",
}

const FIELD_LABELS: Record<string, string> = {
  currency_id: "Moneda",
  bank_name: "Banco",
  account_name: "Nombre",
  account_number: "Número",
  clabe: "CLABE",
  swift_code: "SWIFT",
  iban: "IBAN",
  account_type: "Tipo",
  is_primary: "Principal",
  notes: "Notas",
}

function formatTimestamp(value: string) {
  return new Date(value).toLocaleString("es-MX", {
    timeZone: "America/Mexico_City",
    dateStyle: "medium",
    timeStyle: "short",
  })
}

function display(value: unknown) {
  if (value === null || value === undefined || value === "") return "vacío"
  if (typeof value === "boolean") return value ? "sí" : "no"
  return String(value)
}

export function BankAccountHistoryDialog({
  account,
  canManage,
  onOpenChange,
  onChanged,
}: {
  account: HistoryAccount | null
  canManage: boolean
  onOpenChange: (open: boolean) => void
  onChanged: () => void
}) {
  const key = account ? `/api/bank-accounts/${account.ids[0]}/history` : null
  const { data, error, isLoading } = useSWR<{ rows: BankGroupRow[]; entries: BankAuditEntry[] }>(key, jsonFetcher)
  const [reason, setReason] = useState("")
  const [deactivating, setDeactivating] = useState(false)

  const money = (value: unknown) => {
    const amount = Number(value) || 0
    return `${account?.currency?.symbol || "$"}${amount.toLocaleString("es-MX", { minimumFractionDigits: 2 })}`
  }

  const handleDeactivate = async () => {
    if (!account) return
    if (reason.trim().length < 5) {
      toast.error("Escribe el motivo (mínimo 5 caracteres)")
      return
    }
    setDeactivating(true)
    try {
      await bankAccountApi(`/api/bank-accounts/${account.ids[0]}`, "PATCH", { is_active: false, reason })
      toast.success("Cuenta desactivada")
      setReason("")
      onChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setDeactivating(false)
    }
  }

  return (
    <Dialog
      open={!!account}
      onOpenChange={(open) => {
        if (!open) setReason("")
        onOpenChange(open)
      }}
    >
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Historial de la cuenta</DialogTitle>
          <DialogDescription>
            {account?.account_name || account?.bank_name}
            {account?.currency?.code ? ` · ${account.currency.code}` : ""}
          </DialogDescription>
        </DialogHeader>

        {isLoading && (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        )}
        {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}

        {data && (
          <div className="flex flex-col gap-4">
            {data.rows.length > 1 && (
              <section className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
                <p className="font-medium">Cuenta compartida</p>
                <p className="text-muted-foreground leading-relaxed">
                  El saldo inicial se captura una vez para la cuenta. Se guarda en una sola agencia y en las demás queda en 0, para no contarlo doble.
                </p>
                <ul className="flex flex-col gap-1">
                  {data.rows.map((row) => (
                    <li key={row.id} className="flex items-center justify-between gap-2">
                      <span>
                        {row.agency || "Sin agencia"}
                        {!row.is_active && <span className="text-muted-foreground"> (inactiva)</span>}
                      </span>
                      <span className="font-medium">{money(row.initial_balance)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section className="flex flex-col gap-2">
              <p className="text-sm font-medium">Cambios registrados</p>
              {data.entries.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Todavía no hay cambios registrados. Los cambios anteriores a esta versión no quedaron guardados.
                </p>
              ) : (
                <ol className="flex flex-col gap-2">
                  {data.entries.map((entry) => (
                    <li key={entry.id} className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Badge variant={entry.action === "initial_balance_set" ? "default" : "secondary"}>
                          {ACTION_LABELS[entry.action] ?? entry.action}
                        </Badge>
                        <span className="text-xs text-muted-foreground">{formatTimestamp(entry.created_at)}</span>
                      </div>
                      {entry.action === "initial_balance_set" && (
                        <p>
                          {money(entry.old_values?.total)} → <span className="font-semibold">{money(entry.new_values?.total)}</span>
                          {entry.balance_date ? ` · saldo al ${formatDateOnly(entry.balance_date)}` : ""}
                        </p>
                      )}
                      {entry.action === "updated" && entry.new_values && (
                        <ul className="text-muted-foreground">
                          {Object.keys(entry.new_values).map((field) => (
                            <li key={field}>
                              {FIELD_LABELS[field] ?? field}: {display(entry.old_values?.[field])} → {display(entry.new_values?.[field])}
                            </li>
                          ))}
                        </ul>
                      )}
                      {entry.reason && <p className="text-muted-foreground leading-relaxed">Motivo: {entry.reason}</p>}
                      <p className="text-xs text-muted-foreground">Por {entry.user_name || "usuario desconocido"}</p>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            {canManage && (
              <section className="flex flex-col gap-2 rounded-lg border border-destructive/40 p-3">
                <p className="text-sm font-medium">Desactivar cuenta</p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Deja de aparecer en Bancos y en los selectores; sus movimientos se conservan.
                  {account?.isShared ? " Aplica a todas las agencias que la comparten." : ""}
                </p>
                <Label htmlFor="deactivate_reason" className="sr-only">
                  Motivo de la desactivación
                </Label>
                <Textarea
                  id="deactivate_reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Motivo (obligatorio)"
                  rows={2}
                  maxLength={1000}
                />
                <Button variant="destructive" size="sm" onClick={handleDeactivate} disabled={deactivating} className="self-end">
                  {deactivating ? "Desactivando..." : "Desactivar"}
                </Button>
              </section>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
