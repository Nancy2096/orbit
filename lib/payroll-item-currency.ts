export type ItemConversion = {
  mxn: number
  original: number
  code: string
  rate: number | null
  missingRate: boolean
}

const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * Convierte a MXN un bono o incentivo antes de sumarlo a la nómina.
 * Sin moneda se asume MXN. El único tipo de cambio disponible es el
 * payroll_exchange_rate del colaborador (MXN por unidad de su moneda de pago),
 * así que solo se puede convertir si el concepto está en esa misma moneda.
 * Si no hay forma de convertir, el concepto no se suma (mxn = 0) y se marca.
 */
export function convertItemToMxn(
  amount: number | string | null | undefined,
  itemCurrencyCode: string | null | undefined,
  staffPaymentCurrencyCode: string | null | undefined,
  staffExchangeRate: number | string | null | undefined,
): ItemConversion {
  const original = Number(amount || 0)
  const code = (itemCurrencyCode || "MXN").toUpperCase()
  if (code === "MXN") return { mxn: original, original, code, rate: null, missingRate: false }

  const rate = Number(staffExchangeRate || 0)
  const payCode = (staffPaymentCurrencyCode || "MXN").toUpperCase()
  if (payCode !== code || !(rate > 0)) {
    return { mxn: 0, original, code, rate: null, missingRate: true }
  }
  return { mxn: round2(original * rate), original, code, rate, missingRate: false }
}

/**
 * Un préstamo mensual se descuenta una vez al mes: en la nómina mensual o en la
 * segunda quincena (la que paga el mes). Los quincenales, en cada nómina.
 */
export function loanDueInPeriod(
  loanFrequency: string | null | undefined,
  periodType: string | null | undefined,
  periodStart: string,
) {
  if (loanFrequency !== "monthly") return true
  if (periodType === "quincenal") return Number(String(periodStart).slice(8, 10)) > 15
  return true
}

/** Un préstamo solo se descuenta a partir de su fecha de inicio. */
export function loanStartedByPeriodEnd(startDate: string | null | undefined, periodEnd: string) {
  if (!startDate) return true
  return String(startDate).slice(0, 10) <= String(periodEnd).slice(0, 10)
}
