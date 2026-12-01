import { AlertTriangle, Percent } from "lucide-react"
import { cn } from "@/lib/utils"
import { totalTaxPercent, type PayrollTaxConfig } from "@/lib/payroll-tax-config"

interface PayrollTaxRatesSummaryProps {
  config: PayrollTaxConfig
  /** Texto que explica de dónde vienen las tasas. */
  origin: string
  /** Resalta en ámbar cuando las tasas son las de respaldo (0%) o no están guardadas. */
  warning?: boolean
  className?: string
}

export function PayrollTaxRatesSummary({ config, origin, warning, className }: PayrollTaxRatesSummaryProps) {
  const total = totalTaxPercent(config)
  const Icon = warning ? AlertTriangle : Percent

  return (
    <section
      aria-label="Tasas de impuestos de esta nómina"
      className={cn(
        "flex flex-col gap-3 rounded-lg border p-4 text-sm",
        warning ? "border-amber-500/50 bg-amber-500/10" : "bg-muted/40",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon
          aria-hidden="true"
          className={cn("mt-0.5 h-4 w-4 shrink-0", warning ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")}
        />
        <div className="flex flex-col gap-0.5">
          <p className="font-medium">
            Se descontará {total}% del bruto
            {config.otherDeductions > 0 ? ` + $${config.otherDeductions.toLocaleString("es-MX")} fijos` : ""} a cada colaborador
          </p>
          <p className="text-muted-foreground">{origin}</p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        <div className="flex flex-col">
          <dt className="text-xs text-muted-foreground">Impuesto</dt>
          <dd className="font-mono">{config.taxRate}%</dd>
        </div>
        <div className="flex flex-col">
          <dt className="text-xs text-muted-foreground">IMSS</dt>
          <dd className="font-mono">{config.imssRate}%</dd>
        </div>
        <div className="flex flex-col">
          <dt className="text-xs text-muted-foreground">ISR</dt>
          <dd className="font-mono">{config.isrRate}%</dd>
        </div>
        <div className="flex flex-col">
          <dt className="text-xs text-muted-foreground">Otras fijas</dt>
          <dd className="font-mono">${config.otherDeductions.toLocaleString("es-MX")}</dd>
        </div>
      </dl>
    </section>
  )
}
