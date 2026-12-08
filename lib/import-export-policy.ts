// Tablas financieras, de nómina y de personal: solo se exportan. Su importación
// queda desactivada (incluido "Actualizar y borrar anteriores") hasta que su
// escritura pase a rutas del servidor (etapas 2 a 5 de docs/migracion-ai-studio.md).
export const IMPORT_BLOCKED_TABLES: ReadonlySet<string> = new Set([
  // Finanzas
  "bank_accounts",
  "bank_movements",
  "payments",
  "expenses",
  "invoices",
  "invoice_items",
  "third_party_payments",
  "commissions",
  "equity_transactions",
  "vendors",
  "vendor_contacts",
  // Nómina
  "payroll_periods",
  "payroll_details",
  "payroll_entries",
  "payroll_payment_receipts",
  "payroll_notes",
  "payroll_history",
  "payroll_staff_payments",
  // Personal
  "staff",
  "staff_documents",
  "salary_change_logs",
  "bonuses",
  "loans",
  "loan_payments",
  "incentives",
  "leave_balances",
  "leave_requests",
])

export function isImportBlocked(tableName: string): boolean {
  return IMPORT_BLOCKED_TABLES.has(tableName)
}

export const IMPORT_BLOCKED_MESSAGE =
  "Importación desactivada para tablas financieras, de nómina y de personal. Solo se pueden exportar."
