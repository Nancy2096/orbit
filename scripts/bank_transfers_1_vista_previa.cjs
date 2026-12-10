// Vista previa de scripts/bank_transfers_2_aplicar.sql sin dejar datos:
// aplica los objetos dentro de una transacción, prueba crear, rechazar, bloquear,
// anular y permisos, y termina en ROLLBACK. Toma una huella antes y después.
// Uso: node --env-file=/vercel/share/.env.project scripts/bank_transfers_1_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const pg = require("pg")

const c = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (s, p = []) => (await c.query(s, p)).rows
const one = async (s, p = []) => (await q(s, p))[0]
const results = []
const log = (caso, ok, detalle) => results.push({ caso, ok, detalle })

const TABLES = ["bank_movements", "bank_accounts", "agencies", "payments", "equity_transactions"]
async function fingerprint() {
  const out = {}
  for (const t of TABLES) {
    const r = await one(
      `select count(*)::int n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from public.${t} x`,
    )
    out[t] = `${r.n} filas · ${r.h.slice(0, 12)}`
  }
  out.bank_transfers = (await one(`select to_regclass('public.bank_transfers')::text r`)).r ?? "no existe"
  return out
}

const applySql = fs
  .readFileSync(path.join(__dirname, "bank_transfers_2_aplicar.sql"), "utf8")
  .replace(/^\s*begin;\s*$/im, "")
  .replace(/^\s*commit;\s*$/im, "")

const accountId = async (agency, bank) =>
  (
    await one(
      `select a.id from bank_accounts a join agencies g on g.id = a.agency_id
        where g.name = $1 and trim(a.bank_name) = $2`,
      [agency, bank],
    )
  ).id
const balance = async (id) => Number((await one(`select balance from bank_account_balances where bank_account_id = $1`, [id])).balance)

async function expectError(caso, sql, params, match) {
  await q("savepoint s")
  try {
    await q(sql, params)
    await q("release savepoint s")
    log(caso, false, "no lo rechazó")
  } catch (e) {
    await q("rollback to savepoint s")
    const ok = !match || match.test(e.message)
    log(caso, ok, `rechazado: ${e.message}`)
  }
}

const CREATE = `select public.bank_transfer_create($1,$2,$3,$4,$5,$6::date,$7,$8,$9,null,'Vista previa') id`

;(async () => {
  await c.connect()
  const before = await fingerprint()
  const today = (await one(`select current_date::text d`)).d

  await q("begin")
  try {
    await q(applySql)
    log("Aplicar objetos", true, "tabla, funciones, bloqueo y permisos creados")

    const pesosA4R = await accountId("A4R", "BANREGIO pesos")
    const naranjaA4R = await accountId("A4R", "BANREGIO Naranja")
    const usdA4R = await accountId("A4R", "BANREGIO USD")
    const pesosMKT = await accountId("MKTnDigital", "BANREGIO pesos")
    const naranjaMKT = await accountId("MKTnDigital", "BANREGIO Naranja")

    const b0 = {
      pesosA4R: await balance(pesosA4R),
      naranjaA4R: await balance(naranjaA4R),
      usdA4R: await balance(usdA4R),
      naranjaMKT: await balance(naranjaMKT),
    }

    // 1. Misma moneda, misma agencia, con comisión.
    const t1 = (await one(CREATE, [pesosA4R, naranjaA4R, 1000, 1000, 12.5, today, "REF-1", null, false])).id
    const movs1 = await q(
      `select movement_type, category, amount::numeric from bank_movements where source_type='bank_transfer' and source_id=$1 order by movement_type, category`,
      [t1],
    )
    const d1from = Math.round((b0.pesosA4R - (await balance(pesosA4R))) * 100) / 100
    const d1to = Math.round(((await balance(naranjaA4R)) - b0.naranjaA4R) * 100) / 100
    log(
      "Crear traspaso MXN con comisión (A4R pesos → A4R Naranja)",
      movs1.length === 3 && d1from === 1012.5 && d1to === 1000,
      `${movs1.map((m) => `${m.movement_type}/${m.category} ${m.amount}`).join(", ")} · origen −${d1from}, destino +${d1to}`,
    )

    // 2. Misma cuenta física entre agencias.
    await expectError(
      "Rechaza la misma cuenta física (A4R pesos → MKT pesos)",
      CREATE,
      [pesosA4R, pesosMKT, 100, 100, 0, today, null, null, true],
      /misma cuenta física/,
    )
    // 3. Misma cuenta.
    await expectError("Rechaza origen = destino", CREATE, [pesosA4R, pesosA4R, 100, 100, 0, today, null, null, false], /misma/)
    // 4. Entre agencias sin confirmar.
    await expectError(
      "Rechaza entre agencias sin confirmar (A4R pesos → MKT Naranja)",
      CREATE,
      [pesosA4R, naranjaMKT, 100, 100, 0, today, null, null, false],
      /entre agencias/,
    )
    // 5. Entre agencias confirmado.
    const t5 = (await one(CREATE, [pesosA4R, naranjaMKT, 250, 250, 0, today, null, null, true])).id
    const r5 = await one(`select is_inter_agency from bank_transfers where id=$1`, [t5])
    const m5 = await one(`select description from bank_movements where source_id=$1 and movement_type='ingreso'`, [t5])
    log("Crea entre agencias confirmado y lo marca", r5.is_inter_agency === true && /entre agencias/.test(m5.description), m5.description)
    // 6. Monedas distintas.
    const t6 = (await one(CREATE, [pesosA4R, usdA4R, 1800, 100, 0, today, null, null, false])).id
    const d6 = Math.round(((await balance(usdA4R)) - b0.usdA4R) * 100) / 100
    log("Crea MXN → USD con montos distintos", d6 === 100, `USD +${d6} por 1800 MXN`)
    await expectError(
      "Rechaza misma moneda con montos distintos",
      CREATE,
      [pesosA4R, naranjaA4R, 100, 90, 0, today, null, null, false],
      /deben ser iguales/,
    )
    await expectError("Rechaza monto con tres decimales", CREATE, [pesosA4R, naranjaA4R, 10.005, 10.005, 0, today, null, null, false], /inválidos/)
    await expectError("Rechaza comisión negativa", CREATE, [pesosA4R, naranjaA4R, 10, 10, -1, today, null, null, false], /inválidos/)

    // 7. Bloqueo de edición directa.
    const mid = (await one(`select id from bank_movements where source_id=$1 limit 1`, [t1])).id
    await expectError("Bloquea borrar a mano un movimiento de traspaso", `delete from bank_movements where id=$1`, [mid], /solo se anulan/)
    await expectError("Bloquea editar a mano un movimiento de traspaso", `update bank_movements set amount=1 where id=$1`, [mid], /solo se anulan/)
    await expectError(
      "Bloquea insertar a mano un movimiento de traspaso",
      `insert into bank_movements (bank_account_id, movement_type, category, amount, movement_date, source_type, source_id) values ($1,'ingreso','traspaso',5,current_date,'bank_transfer',$2)`,
      [pesosA4R, t1],
      /solo se crean/,
    )
    await expectError("Bloquea borrar la cuenta con traspasos", `delete from bank_accounts where id=$1`, [naranjaA4R])

    // 8. Anular.
    const removed = (await one(`select public.bank_transfer_void($1,'Prueba de anulación',null,'Vista previa') n`, [t1])).n
    const left = (await one(`select count(*)::int n from bank_movements where source_id=$1`, [t1])).n
    const v = await one(`select status, jsonb_array_length(history) h, void_reason from bank_transfers where id=$1`, [t1])
    log("Anular quita los 3 movimientos y deja el traspaso anulado", removed === 3 && left === 0 && v.status === "voided" && v.h === 2, `quitó ${removed}, quedan ${left}, estado ${v.status}, historial ${v.h} entradas`)
    await expectError("Rechaza anular dos veces", `select public.bank_transfer_void($1,'otra vez',null,'x')`, [t1], /ya está anulado/)
    await expectError("Rechaza anular sin motivo", `select public.bank_transfer_void($1,'  ',null,'x')`, [t5], /motivo/)
    await q(`select public.bank_transfer_void($1,'Prueba',null,'Vista previa')`, [t5])
    await q(`select public.bank_transfer_void($1,'Prueba',null,'Vista previa')`, [t6])
    const back =
      (await balance(pesosA4R)) === b0.pesosA4R &&
      (await balance(naranjaA4R)) === b0.naranjaA4R &&
      (await balance(usdA4R)) === b0.usdA4R &&
      (await balance(naranjaMKT)) === b0.naranjaMKT
    log("Al anular todo, los saldos regresan exactos", back, JSON.stringify(b0))

    // 9. Permisos.
    for (const role of ["authenticated", "anon"]) {
      await expectError(
        `${role} no puede ejecutar bank_transfer_create`,
        `set local role ${role}; ${CREATE.replace("$1,$2,$3,$4,$5,$6::date,$7,$8,$9", `'${pesosA4R}','${naranjaA4R}',1,1,0,current_date,null,null,false`)}`,
        [],
        /permission denied/,
      )
      await expectError(
        `${role} no puede ejecutar bank_transfer_void`,
        `set local role ${role}; select public.bank_transfer_void('${t1}','x',null,'x')`,
        [],
        /permission denied/,
      )
      await expectError(
        `${role} no puede insertar en bank_transfers`,
        `set local role ${role}; insert into bank_transfers (from_account_id,to_account_id,from_amount,to_amount,transfer_date,is_inter_agency) values ('${pesosA4R}','${naranjaA4R}',1,1,current_date,false)`,
        [],
        /permission denied|row-level security/,
      )
    }
    await q("savepoint s")
    await q("set local role authenticated")
    const visible = (await one(`select count(*)::int n from bank_transfers`)).n
    await q("rollback to savepoint s")
    log("authenticated puede leer traspasos", visible === 3, `${visible} visibles`)
  } catch (e) {
    log("Error inesperado", false, e.message)
  } finally {
    await q("rollback")
  }

  const after = await fingerprint()
  const same = JSON.stringify(before) === JSON.stringify(after)
  console.log("\nResultados")
  for (const r of results) console.log(`${r.ok ? "OK   " : "FALLA"} ${r.caso}\n      ${r.detalle}`)
  console.log(`\n${results.filter((r) => r.ok).length} de ${results.length} pasan`)
  console.log("\nHuella antes / después")
  for (const t of Object.keys(before)) console.log(`  ${t.padEnd(22)} ${before[t]}  |  ${after[t]}`)
  console.log(same ? "\nHuellas idénticas: no quedó nada en la base." : "\nATENCIÓN: las huellas cambiaron.")
  await c.end()
  process.exit(same && results.every((r) => r.ok) ? 0 : 1)
})().catch(async (e) => {
  console.error(e)
  await c.end().catch(() => {})
  process.exit(1)
})
