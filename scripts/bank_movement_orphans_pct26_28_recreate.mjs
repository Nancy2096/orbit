// Vuelve a crear los gastos borrados de PCT-2026-00026, 00027 y 00028 para que
// sus salidas de BANREGIO pesos del 06/11/2026 dejen de ser huérfanas.
// Cada gasto se recrea con su id y folio originales (los que guarda el
// movimiento en source_id y reference), así que los movimientos no se tocan.
//
// Respaldo en fix_backup.bank_movement_orphans_pct26_28 y registro en audit_logs.
//
// Uso:
//   node --env-file=/vercel/share/.env.project scripts/bank_movement_orphans_pct26_28_recreate.mjs
//     (vista previa: inserta dentro de una transacción y la revierte)
//   ... --apply --by=correo@dominio --salida-confirmada
//   ... --revert --by=correo@dominio --reason="..."
import pg from "pg"

const CATEGORY_ID = "d906cfc8-f85c-44a1-99a4-c4d8cfe5428a" // Pagos por Cuenta de Clientes
const TARGETS = [
  { movementId: "58a01553-cd7a-4817-bd02-8568a03c72cb", expenseId: "9efecfd3-3f5a-4ad5-ae96-6da98a9831bb", folio: "GAS-2026-00106", pct: "PCT-2026-00026", amount: "10000.00" },
  { movementId: "63c2e9a9-dc62-46eb-ab8b-6756b7822a03", expenseId: "c9632532-12c4-4955-90c0-f93955334295", folio: "GAS-2026-00109", pct: "PCT-2026-00027", amount: "5000.00" },
  { movementId: "e59776f4-b4eb-4e45-8fec-e3a93dee60bf", expenseId: "d8547ff3-a9de-4fef-9f20-c425de53bb2d", folio: "GAS-2026-00110", pct: "PCT-2026-00028", amount: "1800.02" },
]
const BACKUP = "fix_backup.bank_movement_orphans_pct26_28"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const mode = args.apply ? "apply" : args.revert ? "revert" : "preview"

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})

const fmt = (n) => Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))

async function resolveUser(required) {
  const email = args.by
  if (!email || email === true) {
    if (required) throw new Error("Falta --by=correo de quien autoriza")
    return null
  }
  const { rows } = await c.query("select id, email from auth.users where lower(email) = lower($1)", [email])
  if (!rows.length) throw new Error(`No existe el usuario ${email}`)
  return rows[0]
}

// Valida cada caso y arma el gasto igual que lo crea la pantalla de pagos por
// cuenta de cliente, ya marcado como pagado con la fecha y banco del movimiento.
async function buildExpenses(requesterId) {
  const out = []
  for (const t of TARGETS) {
    const { rows: mv } = await c.query(
      `select bm.*, ba.bank_name, ag.name agency_name from bank_movements bm
         join bank_accounts ba on ba.id = bm.bank_account_id
         left join agencies ag on ag.id = bm.agency_id
        where bm.id = $1 for update of bm`,
      [t.movementId],
    )
    const m = mv[0]
    if (!m) throw new Error(`${t.folio}: el movimiento ya no existe`)
    const expected = { reference: t.folio, amount: t.amount, movement_type: "salida", source_type: "expense", source_id: t.expenseId }
    for (const [k, v] of Object.entries(expected)) {
      if (String(m[k]) !== v) throw new Error(`${t.folio}: el movimiento cambió (${k} = ${m[k]}, se esperaba ${v})`)
    }

    const { rows: ex } = await c.query(
      "select id, expense_number from expenses where id = $1 or (expense_number = $2 and agency_id = $3)",
      [t.expenseId, t.folio, m.agency_id],
    )
    if (ex.length) throw new Error(`${t.folio}: ya existe un gasto con ese id o folio (${ex[0].expense_number})`)

    const { rows: tp } = await c.query(
      `select tp.*, cl.company_name, i.invoice_number, ag.name agency_name,
         (select count(*) from expenses e where e.third_party_payment_id = tp.id) expenses
         from third_party_payments tp
         left join clients cl on cl.id = tp.client_id
         left join invoices i on i.id = tp.invoice_id
         left join agencies ag on ag.id = tp.agency_id
        where tp.payment_number = $1 and tp.agency_id = $2`,
      [t.pct, m.agency_id],
    )
    const p = tp[0]
    if (!p) throw new Error(`${t.pct}: no existe en la agencia del movimiento`)
    if (p.status !== "invoiced") throw new Error(`${t.pct}: estado ${p.status}, se esperaba invoiced`)
    if (Number(p.expenses) > 0) throw new Error(`${t.pct}: ya tiene un gasto ligado`)
    if (Number(p.original_amount) !== Number(m.amount)) {
      throw new Error(`${t.pct}: monto ${p.original_amount} no coincide con el movimiento ${m.amount}`)
    }

    const commission = Number(p.commission_amount || 0)
    out.push({
      t,
      m,
      p,
      expense: {
        id: t.expenseId,
        agency_id: p.agency_id,
        category_id: CATEGORY_ID,
        project_id: p.project_id || null,
        vendor_name: p.third_party_name,
        expense_date: day(p.payment_date),
        description: `Pago por cuenta de cliente: ${p.company_name || "Cliente"} - ${(p.third_party_concept || p.description || "Pago a proveedor").trim()}`,
        amount: p.original_amount,
        tax_amount: 0,
        total_amount: p.original_amount,
        currency_id: p.currency_id || null,
        payment_method: "transfer",
        is_billable: true,
        is_reimbursable: true,
        status: "paid",
        approval_status: "approved",
        account_id: p.account_id || null,
        expense_number: t.folio,
        requested_by_id: requesterId,
        third_party_payment_id: p.id,
        payment_date: day(m.movement_date),
        paid_at: `${day(m.movement_date)}T12:00:00-06:00`,
        bank_account_id: m.bank_account_id,
        notes:
          `Referencia: ${p.payment_number}\nFactura generada: ${p.invoice_number || "N/A"}\n` +
          `RFC Proveedor: ${p.third_party_rfc || "N/A"}\nCliente: ${p.company_name || "N/A"}\n` +
          `Comisión cobrada: ${Number(p.commission_percentage || 0)}% ($${fmt(commission)})\n` +
          `Recreado el ${new Date().toISOString().slice(0, 10)}: el gasto original se borró al regenerar el pago y su salida bancaria quedó huérfana.`,
      },
    })
  }
  return out
}

async function insertExpense(e) {
  const cols = Object.keys(e)
  await c.query(
    `insert into expenses (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((k) => e[k]),
  )
}

async function orphanCount() {
  const { rows } = await c.query(
    `select count(*) n from bank_movements bm
      where bm.source_type = 'expense' and not exists (select 1 from expenses e where e.id = bm.source_id)`,
  )
  return Number(rows[0].n)
}

async function defaultRequester() {
  const { rows } = await c.query(
    `select requested_by_id from expenses where category_id = $1 group by 1 order by count(*) desc limit 1`,
    [CATEGORY_ID],
  )
  return rows[0]?.requested_by_id
}

function printPlan(items) {
  for (const { t, m, p, expense } of items) {
    console.log(`${t.folio} → ${t.pct} · ${p.company_name} · ${p.agency_name}`)
    console.log(`  Movimiento: ${m.bank_name} (${m.agency_name}) · salida ${fmt(m.amount)} · ${day(m.movement_date)}`)
    console.log(`  Gasto a crear: ${expense.vendor_name} · ${expense.description}`)
    console.log(`  ${fmt(expense.total_amount)} · pagado ${expense.payment_date} · factura ${p.invoice_number}`)
  }
}

async function preview() {
  const user = await resolveUser(false)
  await c.query("begin")
  try {
    const items = await buildExpenses(user?.id || (await defaultRequester()))
    printPlan(items)
    const before = await orphanCount()
    for (const i of items) await insertExpense(i.expense)
    const after = await orphanCount()
    console.log(`Movimientos de gasto huérfanos: ${before} → ${after}`)
    console.log("Los movimientos bancarios no cambian; el saldo de BANREGIO pesos queda igual.")
  } finally {
    await c.query("rollback")
  }
  console.log("Vista previa: no se cambió nada.")
}

async function ensureBackupTable() {
  await c.query(`
    create schema if not exists fix_backup;
    create table if not exists ${BACKUP} (
      id serial primary key,
      expenses jsonb not null,
      applied_by uuid not null,
      applied_at timestamptz not null default now(),
      reverted_by uuid,
      reverted_at timestamptz,
      revert_reason text
    );
    revoke all on schema fix_backup from anon, authenticated;
    revoke all on all tables in schema fix_backup from anon, authenticated;
  `)
}

async function apply() {
  if (!args["salida-confirmada"]) {
    throw new Error("Falta --salida-confirmada: finanzas debe confirmar que las 3 salidas del 06/11 están en el estado de cuenta")
  }
  const user = await resolveUser(true)
  await c.query("begin")
  try {
    await ensureBackupTable()
    const { rows: open } = await c.query(`select 1 from ${BACKUP} where reverted_at is null`)
    if (open.length) throw new Error("Ya hay una aplicación sin revertir")
    const items = await buildExpenses(user.id)
    const before = await orphanCount()
    for (const i of items) await insertExpense(i.expense)
    await c.query(`insert into ${BACKUP} (expenses, applied_by) values ($1, $2)`, [
      JSON.stringify(items.map((i) => i.expense)),
      user.id,
    ])
    for (const { expense, p } of items) {
      await c.query(
        `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
         values ($1, $2, $3, 'create', 'expense', $4, $5, null, $6)`,
        [expense.agency_id, user.id, user.email, expense.id, `${expense.expense_number} · ${p.payment_number} (recreado)`,
          { ...expense, reason: "Gasto borrado al regenerar el pago por cuenta de cliente; su salida bancaria quedó huérfana" }],
      )
    }
    const after = await orphanCount()
    await c.query("commit")
    console.log(`Aplicado. Gastos recreados: ${items.map((i) => i.t.folio).join(", ")}. Huérfanos ${before} → ${after}.`)
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

async function revert() {
  const user = await resolveUser(true)
  const reason = args.reason
  if (!reason || reason === true) throw new Error('Falta --reason="..."')
  await c.query("begin")
  try {
    const { rows } = await c.query(`select * from ${BACKUP} where reverted_at is null order by id desc limit 1 for update`)
    if (!rows.length) throw new Error("No hay aplicación pendiente de revertir")
    const b = rows[0]
    const ids = b.expenses.map((e) => e.id)
    // Solo los movimientos de estos gastos deben apuntarles; si alguien
    // agregó otro (por ejemplo, editando el gasto), no se borra a ciegas.
    const { rows: moves } = await c.query(
      "select source_id, count(*) n from bank_movements where source_type = 'expense' and source_id = any($1) group by 1",
      [ids],
    )
    const extra = moves.filter((r) => Number(r.n) !== 1)
    if (extra.length) throw new Error(`Hay gastos con movimientos distintos a 1: ${JSON.stringify(extra)}`)
    await c.query("delete from expenses where id = any($1)", [ids])
    await c.query(`update ${BACKUP} set reverted_by = $2, reverted_at = now(), revert_reason = $3 where id = $1`, [b.id, user.id, reason])
    for (const e of b.expenses) {
      await c.query(
        `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
         values ($1, $2, $3, 'delete', 'expense', $4, $5, $6, $7)`,
        [e.agency_id, user.id, user.email, e.id, `${e.expense_number} (reversión)`, e, { revert_reason: reason }],
      )
    }
    await c.query("commit")
    console.log("Revertido: se borraron los 3 gastos recreados; los movimientos quedan como estaban.")
  } catch (e) {
    await c.query("rollback")
    throw e
  }
}

await c.connect()
try {
  if (mode === "apply") await apply()
  else if (mode === "revert") await revert()
  else await preview()
} finally {
  await c.end()
}
