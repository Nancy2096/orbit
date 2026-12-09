// Vista previa de scripts/payments_delete_guard.sql. Todo corre en una transacción con ROLLBACK.
// Uso: node --env-file=/vercel/share/.env.project scripts/payments_delete_guard_preview.mjs
import fs from "node:fs"
import pg from "pg"

const sql = fs.readFileSync(new URL("./payments_delete_guard.sql", import.meta.url), "utf8")
const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})

const TABLES = ["payments", "invoices", "commissions", "finance_history", "bank_accounts"]

async function fingerprint() {
  const out = {}
  for (const t of TABLES) {
    const { rows } = await client.query(
      `select count(*)::int n, coalesce(md5(string_agg(md5(x::text), '' order by md5(x::text))), '') h from public.${t} x`,
    )
    out[t] = rows[0]
  }
  return out
}

async function userWithRole(condition) {
  const { rows } = await client.query(
    `select u.id, u.email, r.name role from users u join roles r on r.id = u.role_id
     where coalesce(u.is_active, true) and ${condition} order by u.email limit 1`,
  )
  return rows[0]
}

async function tryDeleteAs(user, paymentId) {
  await client.query("savepoint t")
  try {
    if (user) {
      await client.query("set local role authenticated")
      await client.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: user.id, role: "authenticated" }),
      ])
    }
    const r = await client.query("delete from payments where id = $1", [paymentId])
    return `permitido (${r.rowCount} borrado)`
  } catch (e) {
    return `rechazado: ${e.message}`
  } finally {
    await client.query("rollback to savepoint t")
  }
}

await client.connect()
try {
  await client.query("begin")
  const before = await fingerprint()
  await client.query(sql)
  const after = await fingerprint()

  console.log("== Datos (antes vs. después del SQL) ==")
  let changed = false
  for (const t of TABLES) {
    const same = before[t].n === after[t].n && before[t].h === after[t].h
    if (!same) changed = true
    console.log(`${t}: ${before[t].n} filas, ${same ? "sin cambios" : "CAMBIÓ"}`)
  }
  console.log(changed ? "RESULTADO: hubo cambios de datos" : "RESULTADO: ningún dato cambió")

  console.log("\n== Permisos de ejecución ==")
  const { rows: perms } = await client.query(`
    select f, r, has_function_privilege(r, f, 'execute') can
    from unnest(array['public.payments_can_delete(uuid)','public.payments_delete_guard()']) f,
         unnest(array['anon','authenticated']) r`)
  for (const p of perms) console.log(`${p.r} -> ${p.f}: ${p.can ? "PUEDE ejecutar" : "no puede ejecutar"}`)

  const { rows: pay } = await client.query("select id, payment_number from payments order by created_at desc limit 1")
  const superadmin = await userWithRole("r.name = 'superadmin'")
  const finanzas = await userWithRole("r.name = 'finanzas'")
  const other = await userWithRole("r.name not in ('superadmin', 'finanzas')")

  console.log(`\n== Pruebas de borrado (abono ${pay[0].payment_number}, revertidas) ==`)
  for (const [label, u] of [["superadmin", superadmin], ["finanzas", finanzas], ["otro rol", other]]) {
    if (!u) {
      console.log(`${label}: no hay usuario activo con ese rol`)
      continue
    }
    console.log(`${label} (${u.email}, ${u.role}): ${await tryDeleteAs(u, pay[0].id)}`)
  }
  console.log(`servidor (service_role/scripts): ${await tryDeleteAs(null, pay[0].id)}`)
} finally {
  await client.query("rollback")
  await client.end()
  console.log("\nROLLBACK: nada quedó aplicado.")
}
