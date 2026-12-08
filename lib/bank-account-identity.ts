// Una misma cuenta bancaria compartida por varias agencias existe como una fila
// por agencia. Se identifican como la misma cuenta por banco, número, CLABE y
// moneda; si no tienen número ni CLABE (p. ej. Payoneer), por nombre de cuenta.
// La función SQL bank_account_set_initial_balance usa exactamente esta regla.
export interface BankIdentityFields {
  bank_name: string | null
  account_name: string | null
  account_number: string | null
  clabe: string | null
}

export function bankAccountGroupKey(account: BankIdentityFields, currencyKey: string): string {
  const number = (account.account_number || "").trim()
  const clabe = (account.clabe || "").trim()
  const hasIdentifier = Boolean(number || clabe)
  return [
    (account.bank_name || "").trim().toLowerCase(),
    number,
    clabe,
    currencyKey,
    hasIdentifier ? "" : (account.account_name || "").trim().toLowerCase(),
  ].join("|")
}

export const BANK_ACCOUNT_TYPES = ["checking", "savings", "investment"] as const

export type BankAuditAction =
  | "created"
  | "updated"
  | "deactivated"
  | "reactivated"
  | "deleted"
  | "initial_balance_set"

export interface BankAuditEntry {
  id: string
  action: BankAuditAction
  old_values: Record<string, unknown> | null
  new_values: Record<string, unknown> | null
  reason: string | null
  balance_date: string | null
  user_name: string | null
  created_at: string
}

export interface BankGroupRow {
  id: string
  agency: string | null
  initial_balance: number
  initial_balance_date: string | null
  is_active: boolean
}
