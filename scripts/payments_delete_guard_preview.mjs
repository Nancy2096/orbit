// Vista previa y aplicación de scripts/payments_delete_guard.sql.
// Vista previa (todo con ROLLBACK):
//   node --env-file=/vercel/share/.env.project scripts/payments_delete_guard_preview.mjs
// Aplicar (solo hace COMMIT si ningún dato cambió y los permisos quedan cerrados):
//   node --env-file=/vercel/share/.env.project scripts/payments_delete_guard_preview.mjs --apply
// Verificar lo ya aplicado (pruebas con ROLLBACK, sin volver a correr el SQL):
//   node --env-file=/vercel/share/.env.project scripts/payments_delete_guard_preview.mjs --verify
import fs from "node:fs"
import pg from "pg"

const APPLY = process.argv.includes("--apply")
const VERIFY = process.argv.includes("--verify")
const sql = fs.readFileSync(new URL("./payments_delete_guard.sql", import.meta.url), "utf8")
const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})

const TABLES = ["payments", "invoices", "commissions", "finance_history", "bank_accounts"]
const FUNCTIONS = ["public.payments_can_delete(uuid)", "public.payments_delete_guard()"]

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

function compare(before, after) {
  let changed = false
  for (const t of TABLES) {
    const same = before[t].n === after[t].n && before[t].h === after[t].h
    if (!same) changed = true
    console.log(`${t}: ${before[t].n} filas, ${same ? "sin cambios" : "CAMBIÓ"}`)
  }
  return changed
}

async function checkPermissions() {
  const { rows } = await client.query(
    `select f, r, has_function_privilege(r, f, 'execute') can
     from unnest($1::text[]) f, unnest(array['anon','authenticated']) r`,
    [FUNCTIONS],
  )
  let open = false
  for (const p of rows) {
    if (p.can) open = true
    console.log(`${p.r} -> ${p.f}: ${p.can ? "PUEDE ejecutar" : "no puede ejecutar"}`)
  }
  for (const [label, q] of [
    ["authenticated llama payments_can_delete()", "select public.payments_can_delete(gen_random_uuid())"],
    ["anon llama payments_can_delete()", "select public.payments_can_delete(gen_random_uuid())"],
  ]) {
    const role = label.split(" ")[0]
    await client.query("savepoint p")
    try {
      await client.query(`set local role ${role}`)
      await client.query(q)
      open = true
      console.log(`${label}: PERMITIDO`)
    } catch (e) {
      console.log(`${label}: rechazado (${e.message})`)
    } finally {
      await client.query("rollback to savepoint p")
    }
  }
  return open
}

async function tryDeleteAs(role, user, paymentId) {
  await client.query("savepoint t")
  try {
    if (role) {
      await client.query(`set local role ${role}`)
      await client.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify(user ? { sub: user.id, role } : { role }),
      ])
    }
    const r = await client.query("delete from payments where id = $1", [paymentId])
    return { ok: r.rowCount === 1, text: `permitido (${r.rowCount} borrado)` }
  } catch (e) {
    return { ok: false, text: `rechazado: ${e.message}` }
  } finally {
    await client.query("rollback to savepoint t")
  }
}

async function deleteTests() {
  const { rows: pay } = await client.query("select id, payment_number from payments order by created_at desc limit 1")
  const { rows: users } = await client.query(
    `select distinct on (r.name) u.id, u.email, r.name role
     from users u join roles r on r.id = u.role_id
     where coalesce(u.is_active, true) order by r.name, u.email`,
  )
  console.log(`\n== Pruebas de borrado (abono ${pay[0].payment_number}, cada una revertida) ==`)
  let wrong = false
  for (const u of users) {
    const expected = ["superadmin", "finanzas"].includes(u.role)
    const r = await tryDeleteAs("authenticated", u, pay[0].id)
    if (r.ok !== expected) wrong = true
    console.log(`${u.role} (${u.email}): ${r.text} ${r.ok === expected ? "[ok]" : "[INESPERADO]"}`)
  }
  const anon = await tryDeleteAs("anon", null, pay[0].id)
  if (anon.ok) wrong = true
  console.log(`anon (sin sesión): ${anon.text} ${anon.ok ? "[INESPERADO]" : "[ok]"}`)
  const server = await tryDeleteAs(null, null, pay[0].id)
  console.log(`servidor (service_role/scripts): ${server.text}`)
  return wrong
}

await client.connect()
try {
  if (!VERIFY) {
    await client.query("begin")
    const before = await fingerprint()
    await client.query(sql)
    const after = await fingerprint()
    console.log("== Datos (antes vs. después del SQL) ==")
    const changed = compare(before, after)
    console.log(changed ? "RESULTADO: hubo cambios de datos" : "RESULTADO: ningún dato cambió")
    console.log("\n== Permisos de ejecución ==")
    const open = await checkPermissions()
    if (APPLY) {
      if (changed || open) {
        await client.query("rollback")
        console.log("\nNO SE APLICÓ: cambió algún dato o los permisos no quedaron cerrados. ROLLBACK.")
        process.exitCode = 1
      } else {
        await client.query("commit")
        console.log("\nCOMMIT: SQL aplicado.")
      }
    } else {
      await deleteTests()
      await client.query("rollback")
      console.log("\nROLLBACK: nada quedó aplicado.")
    }
  } else {
    await client.query("begin")
    const { rows: trg } = await client.query(
      `select tgname from pg_trigger where tgrelid = 'public.payments'::regclass and tgname = 'payments_00_delete_guard'`,
    )
    console.log(`Trigger payments_00_delete_guard: ${trg.length ? "instalado" : "NO EXISTE"}`)
    console.log("\n== Permisos de ejecución ==")
    await checkPermissions()
    const before = await fingerprint()
    const wrong = await deleteTests()
    const after = await fingerprint()
    console.log("\n== Datos tras las pruebas (antes del rollback) ==")
    compare(before, after)
    await client.query("rollback")
    console.log(`\n${wrong ? "HAY RESULTADOS INESPERADOS" : "Todo como se esperaba"}. ROLLBACK: las pruebas no dejaron cambios.`)
  }
} catch (e) {
  await client.query("rollback").catch(() => {})
  console.error("ERROR, ROLLBACK:", e.message)
  process.exitCode = 1
} finally {
  await client.end()
}
