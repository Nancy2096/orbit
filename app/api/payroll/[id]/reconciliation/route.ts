import { NextRequest, NextResponse } from "next/server"
import {
  canCorrectPaidPayment,
  getPayrollActor,
  getPaidPayrollPermissions,
  loadPeriod,
  syncStaffMovement,
  type SnapshotEntry,
} from "@/lib/payroll-reconciliation-server"

export const runtime = "nodejs"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v)
const cleanReason = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 1000) : "")
const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 120) : "")
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) return bad("Nómina inválida")
  const actor = await getPayrollActor()
  if (!actor) return bad("No autorizado", 401)
  const { service } = actor

  const [legacy, payments, audit, permissions, movements, period] = await Promise.all([
    service.rpc("payroll_is_legacy", { p_period: id }),
    service
      .from("payroll_staff_payments")
      .select("staff_id, actual_payment_date, status, bank_movement_id, cancelled_at, cancel_reason")
      .eq("period_id", id),
    service
      .from("payroll_audit_log")
      .select("id, staff_id, action, reason, before, after, created_at, user:users(first_name, last_name, email)")
      .eq("period_id", id)
      .order("created_at", { ascending: false })
      .limit(300),
    getPaidPayrollPermissions(service, actor.userId, actor.roleName),
    service
      .from("bank_movements")
      .select("id, amount, movement_date, staff_id, source_type, source_id, breakdown, bank_account:bank_accounts(id, bank_name, agency_id, currency_id, currency:currencies(code))")
      .eq("source_type", "payroll_period")
      .eq("source_id", id),
    loadPeriod(service, id),
  ])
  if (payments.error) return bad(payments.error.message, 500)

  const isLegacy = legacy.data === true
  const auditRows = (audit.data ?? []) as AuditLite[]
  const payRows = (payments.data ?? []) as PaymentLite[]
  let movementRows = (movements.data ?? []) as MovementLite[]
  if (!isLegacy) {
    const ids = payRows.map((p) => p.bank_movement_id).filter((v): v is string => !!v)
    movementRows = []
    if (ids.length > 0) {
      const { data } = await service
        .from("bank_movements")
        .select("id, amount, movement_date, staff_id, source_type, source_id, breakdown, bank_account:bank_accounts(id, bank_name, agency_id, currency_id, currency:currencies(code))")
        .in("id", ids)
      movementRows = (data ?? []) as MovementLite[]
    }
  }
  const { staffDates, missingLineBanks } = buildStaffDates(
    isLegacy,
    movementRows,
    payRows,
    auditRows,
    period?.entries_snapshot ?? [],
  )

  // Cuentas a las que se puede mover un pago (la base vuelve a validar moneda y agencia).
  let bankAccounts: { id: string; bank_name: string; account_name: string | null; currency_id: string | null; agency_id: string | null; currency: string | null }[] = []
  if (permissions.correctPayment) {
    const { data } = await service
      .from("bank_accounts")
      .select("id, bank_name, account_name, currency_id, agency_id, currency:currencies(code)")
      .eq("is_active", true)
      .order("bank_name")
    bankAccounts = (data ?? []).map((a) => ({
      id: a.id as string,
      bank_name: a.bank_name as string,
      account_name: (a.account_name as string | null) ?? null,
      currency_id: (a.currency_id as string | null) ?? null,
      agency_id: (a.agency_id as string | null) ?? null,
      currency: one<{ code?: string }>(a.currency)?.code ?? null,
    }))
  }

  return NextResponse.json({
    legacy: isLegacy,
    payments: payRows,
    audit: auditRows,
    permissions,
    staffDates,
    missingLineBanks,
    bankAccounts,
  })
}

interface MovementLite {
  id: string
  amount: number | string
  movement_date: string
  staff_id: string | null
  source_type: string
  source_id: string | null
  breakdown: { items?: { staff_id: string; name: string; amount: number }[] } | null
  bank_account: unknown
}
interface PaymentLite {
  staff_id: string
  actual_payment_date: string | null
  status: string
  bank_movement_id: string | null
}
interface AuditLite {
  staff_id: string | null
  action: string
  created_at: string
}
interface StaffDateRow {
  key: string
  staff_id: string
  name: string
  bank_name: string | null
  currency: string | null
  amount: number | null
  movement_date: string | null
  bank_account_id: string | null
  currency_id: string | null
  agency_id: string | null
  corrected: boolean
  can_revert: boolean
  // "payment": la última corrección fue "Corregir pago"; "date": una corrección de fecha anterior.
  revert_kind: "payment" | "date" | null
}

const one = <T,>(v: unknown): T | null => (Array.isArray(v) ? (v[0] ?? null) : ((v as T) ?? null))

const STAFF_CORRECTION_ACTIONS = [
  "payment_corrected",
  "payment_correction_reverted",
  "payment_date_set",
  "payment_date_corrected",
  "payment_date_reverted",
  "staff_payment_date_split",
  "staff_payment_date_unsplit",
  "bank_movement_account_corrected",
  "bank_movement_account_reverted",
]

// Fecha, banco y monto por colaborador para el botón "Corregir pago".
// Esquema anterior: solo colaboradores con línea en el desglose (o ya separados).
function buildStaffDates(
  legacy: boolean,
  movements: MovementLite[],
  payments: PaymentLite[],
  audit: AuditLite[],
  snapshot: SnapshotEntry[],
) {
  const nameOf = (staffId: string) => {
    const e = snapshot.find((x) => x.staff_id === staffId)
    return e ? `${e.staff?.first_name ?? ""} ${e.staff?.last_name ?? ""}`.replace(/\s+/g, " ").trim() : "Colaborador"
  }
  const bankOf = (m: MovementLite) => {
    const acct = one<{ id?: string; bank_name?: string; agency_id?: string | null; currency_id?: string | null; currency?: unknown }>(
      m.bank_account,
    )
    return {
      bank: acct?.bank_name ?? null,
      code: one<{ code?: string }>(acct?.currency)?.code ?? null,
      account: { bank_account_id: acct?.id ?? null, currency_id: acct?.currency_id ?? null, agency_id: acct?.agency_id ?? null },
    }
  }
  // El audit viene del más reciente al más antiguo.
  const lastAction = new Map<string, string>()
  for (const a of audit) {
    if (!a.staff_id || lastAction.has(a.staff_id) || !STAFF_CORRECTION_ACTIONS.includes(a.action)) continue
    lastAction.set(a.staff_id, a.action)
  }
  const rows: StaffDateRow[] = []
  const missingLineBanks: string[] = []

  if (legacy) {
    for (const m of movements) {
      if (m.source_type !== "payroll_period") continue
      const { bank, code, account } = bankOf(m)
      const items = Array.isArray(m.breakdown?.items) ? m.breakdown!.items! : []
      if (m.staff_id) {
        const last = lastAction.get(m.staff_id)
        const kind = last === "payment_corrected" ? "payment" : last === "staff_payment_date_split" ? "date" : null
        rows.push({
          key: m.id,
          staff_id: m.staff_id,
          name: items[0]?.name || nameOf(m.staff_id),
          bank_name: bank,
          currency: code,
          amount: Number(m.amount),
          movement_date: m.movement_date,
          ...account,
          corrected: true,
          can_revert: kind !== null,
          revert_kind: kind,
        })
        continue
      }
      if (items.length === 0) {
        if (Number(m.amount) > 0) missingLineBanks.push(bank || "Banco")
        continue
      }
      for (const it of items) {
        if (!(Number(it.amount) > 0)) continue
        rows.push({
          key: `${m.id}:${it.staff_id}`,
          staff_id: it.staff_id,
          name: it.name || nameOf(it.staff_id),
          bank_name: bank,
          currency: code,
          amount: Number(it.amount),
          movement_date: m.movement_date,
          ...account,
          corrected: false,
          can_revert: false,
          revert_kind: null,
        })
      }
    }
  } else {
    const movById = new Map(movements.map((m) => [m.id, m]))
    const noAccount = { bank_account_id: null, currency_id: null, agency_id: null }
    for (const p of payments) {
      if (!p.actual_payment_date || p.status === "cancelled") continue
      const m = p.bank_movement_id ? movById.get(p.bank_movement_id) : undefined
      const { bank, code, account } = m ? bankOf(m) : { bank: null, code: null, account: noAccount }
      const last = lastAction.get(p.staff_id)
      const kind = last === "payment_corrected" ? "payment" : last === "payment_date_corrected" ? "date" : null
      rows.push({
        key: p.staff_id,
        staff_id: p.staff_id,
        name: nameOf(p.staff_id),
        bank_name: bank,
        currency: code,
        amount: m ? Number(m.amount) : null,
        movement_date: p.actual_payment_date,
        ...account,
        corrected: kind !== null || last === "bank_movement_account_corrected",
        can_revert: kind !== null,
        revert_kind: kind,
      })
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, "es"))
  return { staffDates: rows, missingLineBanks }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) return bad("Nómina inválida")
  const actor = await getPayrollActor()
  if (!actor) return bad("No autorizado", 401)
  const { service, userId } = actor

  const body = await req.json().catch(() => null)
  const action = typeof body?.action === "string" ? body.action : ""

  const period = await loadPeriod(service, id)
  if (!period) return bad("Nómina no encontrada", 404)

  try {
    switch (action) {
      // Recalcula el movimiento de un colaborador tras subir o quitar su comprobante.
      case "sync": {
        if (!isUuid(body.staffId)) return bad("Colaborador inválido")
        if (period.status !== "paid") return NextResponse.json({ skipped: true })
        const { data: legacy } = await service.rpc("payroll_is_legacy", { p_period: id })
        if (legacy === true) return NextResponse.json({ skipped: true })
        const result = await syncStaffMovement(service, period, body.staffId, userId)
        return NextResponse.json(result)
      }

      // Captura la PRIMERA fecha real de pago. Las correcciones van por "correct_staff_date",
      // que solo mueve la fecha sin recrear el movimiento.
      case "set_date": {
        const date = typeof body.date === "string" ? body.date : ""
        if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) return bad("Fecha inválida")
        const staffIds: string[] = Array.isArray(body.staffIds) ? body.staffIds.filter(isUuid).slice(0, 500) : []
        if (staffIds.length === 0) return bad("Sin colaboradores")
        const active = new Set(
          (period.entries_snapshot || []).filter((e) => !e.payment_cancelled).map((e) => e.staff_id),
        )
        const { data: existing } = await service
          .from("payroll_staff_payments")
          .select("staff_id, actual_payment_date")
          .eq("period_id", id)
          .in("staff_id", staffIds)
        const hasDate = new Set(
          (existing || []).filter((p) => p.actual_payment_date).map((p) => p.staff_id as string),
        )
        const results: {
          staffId: string
          status?: string
          warning?: string | null
          error?: string
          skipped?: boolean
        }[] = []
        for (const staffId of staffIds) {
          if (!active.has(staffId)) continue
          if (hasDate.has(staffId)) {
            results.push({ staffId, skipped: true })
            continue
          }
          try {
            const r = await syncStaffMovement(service, period, staffId, userId, { paymentDate: date })
            results.push({ staffId, status: r.status, warning: r.warning })
          } catch (e) {
            results.push({ staffId, error: e instanceof Error ? e.message : "Error" })
          }
        }
        return NextResponse.json({ results })
      }

      // Corrige la fecha de uno o varios colaboradores (solo fecha; en el esquema anterior
      // separa su línea del movimiento agrupado).
      case "correct_staff_date": {
        const date = typeof body.date === "string" ? body.date : ""
        if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) return bad("Fecha inválida")
        const staffIds: string[] = Array.isArray(body.staffIds)
          ? Array.from(new Set<string>(body.staffIds.filter(isUuid))).slice(0, 500)
          : []
        if (staffIds.length === 0) return bad("Sin colaboradores")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const actorName = cleanName(body.actorName)
        if (actorName.length < 3) return bad("Escribe el nombre de quien hace el cambio")
        const results: { staffId: string; mode?: string; error?: string }[] = []
        for (const staffId of staffIds) {
          const { data, error } = await service.rpc("payroll_correct_staff_date", {
            p_period: id,
            p_staff: staffId,
            p_date: date,
            p_reason: reason,
            p_actor_name: actorName,
            p_user: userId,
          })
          if (error) results.push({ staffId, error: error.message })
          else results.push({ staffId, mode: (data as { mode?: string } | null)?.mode })
        }
        return NextResponse.json({ results })
      }

      // "Corregir pago": fecha y/o banco de uno o varios colaboradores. Solo superadmin y
      // finanzas; nunca cambia montos (la función de la base lo verifica).
      case "correct_staff_payment": {
        if (!canCorrectPaidPayment(actor.roleName)) return bad("Solo superadmin y finanzas pueden corregir pagos", 403)
        const rawDate = typeof body.date === "string" ? body.date : ""
        if (rawDate && (!DATE_RE.test(rawDate) || Number.isNaN(Date.parse(rawDate)))) return bad("Fecha inválida")
        const bankAccountId = body.bankAccountId == null || body.bankAccountId === "" ? null : body.bankAccountId
        if (bankAccountId !== null && !isUuid(bankAccountId)) return bad("Cuenta inválida")
        if (!rawDate && !bankAccountId) return bad("Indica la nueva fecha o el nuevo banco")
        const staffIds: string[] = Array.isArray(body.staffIds)
          ? Array.from(new Set<string>(body.staffIds.filter(isUuid))).slice(0, 500)
          : []
        if (staffIds.length === 0) return bad("Sin colaboradores")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const actorName = cleanName(body.actorName)
        if (actorName.length < 3) return bad("Escribe el nombre de quien hace el cambio")
        const results: { staffId: string; mode?: string; error?: string }[] = []
        for (const staffId of staffIds) {
          const { data, error } = await service.rpc("payroll_correct_staff_payment", {
            p_period: id,
            p_staff: staffId,
            p_date: rawDate || null,
            p_bank_account: bankAccountId,
            p_reason: reason,
            p_actor_name: actorName,
            p_user: userId,
          })
          if (error) results.push({ staffId, error: error.message })
          else results.push({ staffId, mode: (data as { mode?: string } | null)?.mode })
        }
        return NextResponse.json({ results })
      }

      case "revert_staff_payment": {
        if (!canCorrectPaidPayment(actor.roleName)) return bad("Solo superadmin y finanzas pueden revertir pagos", 403)
        if (!isUuid(body.staffId)) return bad("Colaborador inválido")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const actorName = cleanName(body.actorName)
        if (actorName.length < 3) return bad("Escribe el nombre de quien hace el cambio")
        const { data, error } = await service.rpc("payroll_revert_staff_payment", {
          p_period: id,
          p_staff: body.staffId,
          p_reason: reason,
          p_actor_name: actorName,
          p_user: userId,
        })
        if (error) return bad(error.message)
        return NextResponse.json(data)
      }

      case "revert_staff_date": {
        if (!isUuid(body.staffId)) return bad("Colaborador inválido")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const actorName = cleanName(body.actorName)
        if (actorName.length < 3) return bad("Escribe el nombre de quien hace el cambio")
        const { data, error } = await service.rpc("payroll_revert_staff_date", {
          p_period: id,
          p_staff: body.staffId,
          p_reason: reason,
          p_actor_name: actorName,
          p_user: userId,
        })
        if (error) return bad(error.message)
        return NextResponse.json(data)
      }

      // Corrige la fecha de pago de una nómina del esquema anterior (solo fecha, no montos).
      case "set_period_date": {
        const date = typeof body.date === "string" ? body.date : ""
        if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) return bad("Fecha inválida")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const { data, error } = await service.rpc("payroll_correct_payment_date", {
          p_period: id,
          p_date: date,
          p_reason: reason,
          p_user: userId,
        })
        if (error) return bad(error.message)
        return NextResponse.json(data)
      }

      // Edita el renglón de un colaborador en una nómina pagada (montos recalculados aquí).
      case "edit_entry": {
        if (!isUuid(body.staffId)) return bad("Colaborador inválido")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const old = (period.entries_snapshot || []).find((e) => e.staff_id === body.staffId)
        if (!old) return bad("El colaborador no está en esta nómina")

        const num = (v: unknown) => {
          const n = Number(v)
          return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : null
        }
        const v = body.values || {}
        const base = num(v.base_salary)
        const bonuses = num(v.bonuses)
        const commissions = num(v.commissions)
        const deductions = num(v.deductions)
        if ([base, bonuses, commissions, deductions].some((n) => n === null)) return bad("Montos inválidos")

        const cfg = period.tax_config || {}
        const rate = ((cfg.taxRate ?? 10) + (cfg.imssRate ?? 3) + (cfg.isrRate ?? 0)) / 100
        const gross = base! + bonuses! + commissions! + (Number(old.finiquito) || 0)
        const taxes = Math.round(gross * rate * 100) / 100
        const net = Math.round((gross - deductions! - (Number(old.loanDeductions) || 0) - taxes) * 100) / 100
        const newEntry: SnapshotEntry = {
          ...old,
          base_salary: base!,
          bonuses: bonuses!,
          commissions: commissions!,
          deductions: deductions!,
          gross_pay: gross,
          taxes,
          net_pay: net,
          paid_amount: null,
          paid_currency_code: null,
        }

        const { error } = await service.rpc("payroll_edit_paid_entry", {
          p_period: id,
          p_staff: body.staffId,
          p_new_entry: newEntry,
          p_reason: reason,
          p_user: userId,
        })
        if (error) return bad(error.message)

        const refreshed = await loadPeriod(service, id)
        const sync = refreshed ? await syncStaffMovement(service, refreshed, body.staffId, userId) : null
        return NextResponse.json({ entry: newEntry, sync })
      }

      case "cancel_staff": {
        if (!isUuid(body.staffId)) return bad("Colaborador inválido")
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const { data, error } = await service.rpc("payroll_cancel_staff_payment", {
          p_period: id,
          p_staff: body.staffId,
          p_reason: reason,
          p_user: userId,
        })
        if (error) return bad(error.message)
        return NextResponse.json({ released: data })
      }

      case "cancel_period": {
        const reason = cleanReason(body.reason)
        if (reason.length < 5) return bad("El motivo debe tener al menos 5 caracteres")
        const { error } = await service.rpc("payroll_cancel_period_payment", {
          p_period: id,
          p_reason: reason,
          p_user: userId,
        })
        if (error) return bad(error.message)
        return NextResponse.json({ ok: true })
      }

      default:
        return bad("Acción no válida")
    }
  } catch (e) {
    return bad(e instanceof Error ? e.message : "Error inesperado", 500)
  }
}
