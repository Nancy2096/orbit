const numberFormat = new Intl.NumberFormat("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Muestra siempre la moneda como código: "USD 13.35", nunca "$13.35". */
export function formatMoneyCode(amount: number | string | null | undefined, code: string | null | undefined = "MXN") {
  return `${(code || "MXN").toUpperCase()} ${numberFormat.format(Number(amount || 0))}`
}

export type CurrencyTotal = { code: string; total: number; count: number }

/** Suma importes agrupados por moneda; nunca mezcla monedas distintas en un mismo total. */
export function totalsByCurrency<T>(
  items: T[],
  getCode: (item: T) => string | null | undefined,
  getAmount: (item: T) => number | string | null | undefined,
): CurrencyTotal[] {
  const map = new Map<string, CurrencyTotal>()
  for (const item of items) {
    const code = (getCode(item) || "MXN").toUpperCase()
    const entry = map.get(code) || { code, total: 0, count: 0 }
    entry.total += Number(getAmount(item) || 0)
    entry.count += 1
    map.set(code, entry)
  }
  const order = (code: string) => (code === "MXN" ? 0 : code === "USD" ? 1 : 2)
  return Array.from(map.values()).sort((a, b) => order(a.code) - order(b.code) || a.code.localeCompare(b.code))
}
