import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

type DiffEntry = {
  staff_id: string
  staff?: { first_name?: string | null; last_name?: string | null } | null
  base_salary?: number
  bonuses?: number
  commissions?: number
  finiquito?: number
  loanDeductions?: number
  loanDisbursements?: number
  deductions?: number
  taxes?: number
  net_pay?: number
}

const FIELDS: { key: keyof DiffEntry; label: string }[] = [
  { key: "base_salary", label: "Sueldo" },
  { key: "bonuses", label: "Bonos" },
  { key: "commissions", label: "Comisiones" },
  { key: "finiquito", label: "Finiquito" },
  { key: "loanDeductions", label: "Préstamos" },
  { key: "loanDisbursements", label: "Entrega de préstamo" },
  { key: "deductions", label: "Deducciones" },
  { key: "taxes", label: "Impuestos" },
  { key: "net_pay", label: "Neto" },
]

const mxn = (n: number) => new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" }).format(n || 0)
const name = (e: DiffEntry) => `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim() || e.staff_id

export function PayrollPreviewDiff({ saved, preview }: { saved: DiffEntry[]; preview: DiffEntry[] }) {
  const savedById = new Map(saved.map((e) => [e.staff_id, e]))
  const previewById = new Map(preview.map((e) => [e.staff_id, e]))

  const rows: { who: string; changes: string[] }[] = []
  for (const p of preview) {
    const s = savedById.get(p.staff_id)
    if (!s) {
      rows.push({ who: name(p), changes: [`Nuevo en la nómina (neto ${mxn(Number(p.net_pay))})`] })
      continue
    }
    const changes = FIELDS.flatMap(({ key, label }) => {
      const a = Number(s[key] ?? 0)
      const b = Number(p[key] ?? 0)
      return Math.abs(a - b) >= 0.01 ? [`${label}: ${mxn(a)} → ${mxn(b)}`] : []
    })
    if (changes.length) rows.push({ who: name(p), changes })
  }
  for (const s of saved) {
    if (!previewById.has(s.staff_id)) {
      rows.push({ who: name(s), changes: [`Ya no entra en la nómina (neto guardado ${mxn(Number(s.net_pay))})`] })
    }
  }

  const sum = (list: DiffEntry[]) => list.reduce((t, e) => t + Number(e.net_pay ?? 0), 0)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Diferencias contra el cálculo guardado</CardTitle>
        <CardDescription>
          {`Neto guardado ${mxn(sum(saved))} · neto con el cálculo actual ${mxn(sum(preview))} · ${rows.length} colaborador(es) con cambios`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Ningún colaborador cambia de monto.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {rows.map((r) => (
              <li key={r.who} className="rounded-lg border border-border p-3">
                <p className="text-sm font-medium">{r.who}</p>
                <ul className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
                  {r.changes.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
