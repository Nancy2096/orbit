"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

interface ReasonDialogProps {
  open: boolean
  title: string
  summary: string
  confirmLabel: string
  withDate?: boolean
  destructive?: boolean
  saving: boolean
  onClose: () => void
  onConfirm: (values: { reason: string; date: string }) => void
}

export function CommissionReasonDialog({
  open,
  title,
  summary,
  confirmLabel,
  withDate = false,
  destructive = false,
  saving,
  onClose,
  onConfirm,
}: ReasonDialogProps) {
  const [reason, setReason] = useState("")
  const [date, setDate] = useState("")

  useEffect(() => {
    if (open) {
      setReason("")
      setDate(new Date().toISOString().slice(0, 10))
    }
  }, [open])

  const canConfirm = reason.trim().length > 0 && (!withDate || !!date)

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {withDate && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="commission-action-date">Fecha en que se pagó</Label>
              <Input
                id="commission-action-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <Label htmlFor="commission-action-reason">Motivo</Label>
            <Textarea
              id="commission-action-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={withDate ? "Ej. Pagada por transferencia el 30 de noviembre" : "Ej. El pago del cliente se canceló"}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            disabled={!canConfirm || saving}
            onClick={() => onConfirm({ reason: reason.trim(), date })}
          >
            {saving ? "Guardando..." : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
