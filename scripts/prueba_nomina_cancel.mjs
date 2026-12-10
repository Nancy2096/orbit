// 'Prueba nomina' (15 al 29/11/2026): cambiar a cancelada. No se puede borrar porque tiene una entrada
// en payroll_audit_log (tipo de cambio rellenado el 07/12), que la base protege con ON DELETE RESTRICT.
//   Vista previa (no guarda nada): node --env-file=/vercel/share/.env.project scripts/prueba_nomina_cancel.mjs
//   Aplicar:   ... --apply --by=correo@agencia.com
//   Revertir:  ... --revert --by=correo@agencia.com
// Respaldo en fix_backup.prueba_nomina_cancel y en /vercel/share/backups/; registro en payroll_history y
// audit_logs (payroll_audit_log no admite la acción de cancelar un periodo completo).
import fs from "node:fs"
import path from "node:path"
import pg from "pg"

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=")
    return [k, v.length ? v.join("=") : true]
  }),
)
const MODE = args.apply ? "apply" : args.revert ? "revert" : "preview"

const PERIOD_ID = "e7abd755-8b8a-416b-b10f-04a48452d512"
const PERIOD_NAME = "Prueba nomina"
const BACKUP_DIR = "/vercel/share/backups"
const BACKUP_TABLE = "fix_backup.prueba_nomina_cancel"

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows

const linkCounts = async () => {
  const [row] = await q(
    `select
       (select count(*)::int from payroll_details d where d.payroll_period_id = $1) lineas,
       (select count(*)::int from loan_payments lp where lp.payroll_period_id = $1
          or lp.payroll_detail_id in (select id from payroll_details where payroll_period_id = $1)) pagos_prestamo,
       (select count(*)::int from loans l where l.disbursed_payroll_period_id = $1) prestamos_desembolsados,
       (select count(*)::int from incentives i where i.payroll_period_id = $1) incentivos,
       (select count(*)::int from bonuses b where b.payroll_detail_id in (select id from payroll_details where payroll_period_id = $1)) bonos,
       (select count(*)::int from commissions c where c.payroll_detail_id in (select id from payroll_details where payroll_period_id = $1)) comisiones,
       (select count(*)::int from payroll_staff_payments s where s.period_id = $1) pagos_colaborador,
       (select count(*)::int from payroll_payment_receipts r where r.period_id = $1) recibos,
       (select count(*)::int from bank_movements m where m.source_id = $1
          or m.source_id in (select id from payroll_staff_payments where period_id = $1)) movimientos,
       (select count(*)::int from payroll_audit_log a where a.period_id = $1) registro_detallado,
       (select count(*)::int from payroll_history h where h.payroll_period_id = $1) historial`,
    [PERIOD_ID],
  )
  return row
}

const getPeriod = async () =>
  (await q(
    `select id, agency_id, period_name, status, start_date::text, end_date::text, payment_date::text,
            total_gross, total_net, updated_at
       from payroll_periods where id = $1`,
    [PERIOD_ID],
  ))[0]

const findUser = async (email) => {
  if (!email || email === true) throw new Error("Falta --by=correo")
  const [user] = await q(`select id, email from auth.users where lower(email) = lower($1)`, [email])
  if (!user) throw new Error(`No existe el usuario ${email}`)
  return user
}

const record = async (user, period, action, description, before, after) => {
  await q(
    `insert into payroll_history (payroll_period_id, action, description, details, user_id)
     values ($1, $2, $3, $4, $5)`,
    [PERIOD_ID, action, description, { before, after, by: user.email }, user.id],
  )
  await q(
    `insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name, old_values, new_values)
     values ($1, $2, $3, 'update', 'payroll_period', $4, $5, $6, $7)`,
    [period.agency_id, user.id, user.email, PERIOD_ID, PERIOD_NAME, before, after],
  )
}

const show = async (label) => {
  console.log(`\n== ${label} ==`)
  console.log("Nómina:", await getPeriod())
  console.log("Ligas:", await linkCounts())
}

await client.connect()
try {
  if (MODE === "preview") {
    await client.query("begin read only")
    await show("Vista previa (no se guarda nada)")
    await client.query("rollback")
  } else if (MODE === "apply") {
    const user = await findUser(args.by)
    await client.query("begin")
    const period = await getPeriod()
    const links = await linkCounts()
    const problems = []
    if (!period) problems.push("no existe la nómina")
    else {
      if (period.period_name !== PERIOD_NAME) problems.push(`nombre ${period.period_name}`)
      if (period.start_date !== "2026-11-15" || period.end_date !== "2026-11-29") problems.push("fechas distintas")
      if (period.status === "paid" || period.status === "cancelled") problems.push(`estado ${period.status}`)
    }
    for (const k of ["lineas", "pagos_prestamo", "prestamos_desembolsados", "incentivos", "bonos", "comisiones", "pagos_colaborador", "recibos", "movimientos"]) {
      if (links[k] !== 0) problems.push(`${k} = ${links[k]}`)
    }
    if (problems.length) throw new Error(`No se aplica: ${problems.join("; ")}`)

    await show("Antes")
    await q(`create schema if not exists fix_backup`)
    await q(`create table if not exists ${BACKUP_TABLE} as select now() backed_up_at, * from payroll_periods where false`)
    await q(`insert into ${BACKUP_TABLE} select now(), * from payroll_periods where id = $1`, [PERIOD_ID])
    const [full] = await q(`select * from payroll_periods where id = $1`, [PERIOD_ID])
    fs.mkdirSync(BACKUP_DIR, { recursive: true })
    const file = path.join(BACKUP_DIR, `prueba_nomina_cancel_${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
    fs.writeFileSync(file, JSON.stringify({ period: full, links }, null, 2))

    await q(`update payroll_periods set status = 'cancelled', updated_at = now() where id = $1`, [PERIOD_ID])
    await record(user, period, "cancelled", "Nómina de prueba cancelada (no se puede borrar: tiene registro detallado)",
      { status: period.status }, { status: "cancelled" })
    await client.query("commit")
    await show("Después")
    console.log(`\nRespaldo: ${BACKUP_TABLE} y ${file}`)
  } else {
    const user = await findUser(args.by)
    await client.query("begin")
    const period = await getPeriod()
    const [backup] = await q(`select status from ${BACKUP_TABLE} where id = $1 order by backed_up_at desc limit 1`, [PERIOD_ID])
    if (!backup) throw new Error("No hay respaldo")
    if (period.status !== "cancelled") throw new Error(`Estado actual ${period.status}; no se revierte`)
    await q(`update payroll_periods set status = $2, updated_at = now() where id = $1`, [PERIOD_ID, backup.status])
    await record(user, period, "cancel_reverted", "Se revirtió la cancelación de la nómina de prueba",
      { status: "cancelled" }, { status: backup.status })
    await client.query("commit")
    await show("Después de revertir")
  }
} catch (error) {
  await client.query("rollback").catch(() => {})
  console.error(error.message)
  process.exitCode = 1
} finally {
  await client.end()
}
