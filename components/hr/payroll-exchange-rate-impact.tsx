import { formatRate } from "@/lib/payroll-exchange-rate"

interface ImpactEntry {
  staff_id: string
  net_pay: number
  staff?: { first_name?: string; last_name?: string } | null
  payment_cancelled?: boolean
}

interface Payment {
  code: string
  rate: number
  amount: number
}

const mxn = (n: number) => n.toLocaleString("es-MX", { style: "currency", currency: "MXN" })
const usd = (n: number, code: string) => `${n.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${code}`

export function ExchangeRateImpact<T extends ImpactEntry>({
  rate,
  saved,
  fresh,
  paymentOf,
}: {
  rate: { from: number | null; to: number; reason: string }
  saved: T[]
  fresh: T[]
  paymentOf: (entry: T) => Payment
}) {
  const savedById = new Map(saved.map((e) => [e.staff_id, e]))
  const rows = fresh
    .filter((e) => !e.payment_cancelled && paymentOf(e).code !== "MXN")
    .map((e) => {
      const before = savedById.get(e.staff_id)
      const now = paymentOf(e)
      const prev = before ? paymentOf(before) : null
      return {
        id: e.staff_id,
        name: `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.trim() || e.staff_id,
        code: now.code,
        savedRate: prev && prev.code !== "MXN" ? prev.rate : null,
        savedNet: before ? Number(before.net_pay) || 0 : null,
        freshNet: Number(e.net_pay) || 0,
        freshAmount: now.amount,
      }
    })

  const changed = rate.from !== rate.to
  const totalDiff = rows.reduce((t, r) => t + (r.freshNet - (r.savedNet ?? 0)), 0)

  return (
    <section aria-labelledby="rate-impact-title" className="flex flex-col gap-3 rounded-lg border p-4 text-sm">
      <div className="flex flex-col gap-1">
        <h3 id="rate-impact-title" className="font-medium">
          Tipo de cambio
        </h3>
        <p className={changed ? "font-medium text-foreground" : "text-muted-foreground"}>
          {rate.from == null
            ? `Se guardará por primera vez: ${formatRate(rate.to)} MXN por USD`
            : changed
              ? `Cambia de ${formatRate(rate.from)} a ${formatRate(rate.to)} MXN por USD`
              : `Sin cambio: ${formatRate(rate.to)} MXN por USD`}
        </p>
        {changed && rate.reason && <p className="text-xs text-muted-foreground">{`Motivo: ${rate.reason}`}</p>}
      </div>

      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">Ningún colaborador cobra en dólares en esta nómina.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <caption className="sr-only">Efecto del tipo de cambio en colaboradores que cobran en dólares</caption>
            <thead className="text-left text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-2 font-medium">Colaborador</th>
                <th scope="col" className="py-1 pr-2 text-right font-medium">TC guardado</th>
                <th scope="col" className="py-1 pr-2 text-right font-medium">Neto guardado</th>
                <th scope="col" className="py-1 pr-2 text-right font-medium">Neto nuevo</th>
                <th scope="col" className="py-1 text-right font-medium">A pagar</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const diff = r.savedNet == null ? null : r.freshNet - r.savedNet
                return (
                  <tr key={r.id} className="border-t">
                    <th scope="row" className="py-1 pr-2 text-left font-normal">{r.name}</th>
                    <td className="py-1 pr-2 text-right tabular-nums">{r.savedRate ? formatRate(r.savedRate) : "—"}</td>
                    <td className="py-1 pr-2 text-right tabular-nums">{r.savedNet == null ? "Nuevo" : mxn(r.savedNet)}</td>
                    <td className="py-1 pr-2 text-right tabular-nums">
                      {mxn(r.freshNet)}
                      {diff != null && Math.abs(diff) >= 0.01 && (
                        <span className="block text-muted-foreground">{`${diff > 0 ? "+" : ""}${mxn(diff)}`}</span>
                      )}
                    </td>
                    <td className="py-1 text-right tabular-nums">{usd(r.freshAmount, r.code)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {Math.abs(totalDiff) >= 0.01 && (
            <p className="pt-2 text-right text-xs font-medium">
              {`Diferencia total en pesos: ${totalDiff > 0 ? "+" : ""}${mxn(totalDiff)}`}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
