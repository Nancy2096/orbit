"use client"

import Link from "next/link"
import useSWR from "swr"
import { AlertTriangle, UserMinus } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  formatDay,
  terminationTiming,
  type TerminationReviewRow,
  type TerminationStaffLike,
} from "@/lib/payroll-terminations"

const STATUS_LABELS: Record<string, string> = {
  draft: "Borrador",
  calculating: "Calculada",
  approved: "Aprobada",
  paid: "Pagada",
}

const money = (n: number | null) =>
  n === null ? "—" : n.toLocaleString("es-MX", { style: "currency", currency: "MXN" })

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Error")
  return res.json()
}

// Aviso en el detalle de una nómina: bajas anteriores al periodo o dentro de él.
export function TerminationAlert({
  entries,
  statusById,
  startDate,
  endDate,
}: {
  entries: { staff_id: string; staff: TerminationStaffLike & { first_name?: string; last_name?: string } }[]
  statusById: Record<string, TerminationStaffLike>
  startDate: string
  endDate: string
}) {
  const flagged = entries
    .map((e) => {
      const status = statusById[e.staff_id] ?? e.staff
      const timing = terminationTiming(status, startDate, endDate)
      return timing
        ? {
            id: e.staff_id,
            name: `${e.staff.first_name ?? ""} ${e.staff.last_name ?? ""}`.trim(),
            date: status.status_change_date ?? null,
            timing,
          }
        : null
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  const before = flagged.filter((f) => f.timing === "before")
  const within = flagged.filter((f) => f.timing === "within")
  if (flagged.length === 0) return null

  const list = (items: typeof flagged) =>
    items.map((f) => `${f.name} (baja ${formatDay(f.date)})`).join(", ")

  return (
    <div className="flex flex-col gap-3">
      {before.length > 0 && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Colaboradores con baja anterior al periodo</AlertTitle>
          <AlertDescription className="text-pretty">
            {list(before)}. Su baja es anterior al {formatDay(startDate)}, así que no debieron incluirse en esta nómina.
          </AlertDescription>
        </Alert>
      )}
      {within.length > 0 && (
        <Alert>
          <UserMinus className="h-4 w-4" />
          <AlertTitle>Bajas dentro del periodo</AlertTitle>
          <AlertDescription className="text-pretty">
            {list(within)}. Verifica que el sueldo sea proporcional a los días trabajados y que el finiquito sea correcto.
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}

// Revisión global en el listado de nóminas.
export function TerminationsReview() {
  const { data, error, isLoading } = useSWR<{ rows: TerminationReviewRow[] }>("/api/payroll/terminations", fetcher)
  const rows = data?.rows ?? []
  const before = rows.filter((r) => r.timing === "before" && !r.paymentCancelled).length

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserMinus className="h-5 w-5" />
          Nóminas con colaboradores dados de baja
        </CardTitle>
        <CardDescription className="text-pretty">
          Colaboradores con baja antes o durante el periodo. Las bajas anteriores al periodo no debieron pagarse; en las
          bajas dentro del periodo hay que revisar el proporcional y el finiquito.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="h-4 w-4" />
            Revisando nóminas…
          </div>
        ) : error ? (
          <p className="text-sm text-destructive">{error.message}</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No hay nóminas con colaboradores dados de baja.</p>
        ) : (
          <div className="flex flex-col gap-3">
            {before > 0 && (
              <p className="text-sm font-medium text-destructive">
                {before} pago(s) a colaboradores con baja anterior al periodo.
              </p>
            )}
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Nómina</TableHead>
                    <TableHead>Colaborador</TableHead>
                    <TableHead>Baja</TableHead>
                    <TableHead>Situación</TableHead>
                    <TableHead className="text-right">Neto</TableHead>
                    <TableHead className="text-right">Finiquito</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={`${r.periodId}-${r.staffId}`}>
                      <TableCell>
                        <Link href={`/dashboard/hr/payroll/${r.periodId}`} className="font-medium hover:underline">
                          {r.periodName}
                        </Link>
                        <div className="text-xs text-muted-foreground">
                          {STATUS_LABELS[r.status] ?? r.status} · {formatDay(r.startDate)} – {formatDay(r.endDate)}
                        </div>
                      </TableCell>
                      <TableCell>{r.name}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDay(r.terminationDate)}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {r.timing === "before" ? (
                            <Badge variant="destructive">Baja antes del periodo</Badge>
                          ) : (
                            <Badge variant="secondary">Baja dentro del periodo</Badge>
                          )}
                          {!r.inSnapshot && <Badge variant="outline">Sin líneas guardadas</Badge>}
                          {r.paymentCancelled && <Badge variant="outline">Pago cancelado</Badge>}
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{money(r.netPay)}</TableCell>
                      <TableCell className="text-right tabular-nums">{money(r.finiquito)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
