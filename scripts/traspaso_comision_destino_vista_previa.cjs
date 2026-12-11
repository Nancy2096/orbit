// Traspasos con comisión en destino + corrección del traspaso 2cf884a9 (Payoneer 2 → Payoneer 1).
// VISTA PREVIA. Corre los cuatro scripts (aplicar y revertir) dentro de una transacción y la
// deshace al final: no guarda nada.
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/traspaso_comision_destino_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const pg = require("pg")

const P1 = "bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e"
const P2 = "fe68695f-bd31-4435-878e-59c6661a27d5"
const PESOS_A4R = "b4c594e8-e079-4439-bdcf-938a67da537c"
const NARANJA_A4R = "e8627a3b-6700-44db-b241-823c18f63423"
const NARANJA_MKT = "21fa4857-cef5-4ffb-aa59-1cbbd1cef0dc"
const TRANSFER = "2cf884a9-0862-4174-ac6d-320ffcec723a"
const FEE_MOVEMENT = "a2c90138-37ad-4b3a-bbb6-a90913134497"
const TEST_USER = "a5dc2b7a-271c-440b-8a34-03f9d3b69081"
const TEST_STAFF = "9eb76d7c-e9e4-4fde-b21a-7125d587f9b6"
const SIG13 = "uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid"
const SIG14 = `${SIG13}, text`

const body = (file) =>
  fs
    .readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^\s*begin;\s*$/m, "")
    .replace(/^\s*commit;\s*$/m, "")

const results = []
const check = (ok, label) => results.push(`${ok ? "OK   " : "FALLA"} ${label}`)

const client = new pg.Client({
  connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/\?.*$/, ""),
  ssl: { rejectUnauthorized: false },
})
const q = async (sql, params = []) => (await client.query(sql, params)).rows
const one = async (sql, params = []) => (await q(sql, params))[0]

const balances = async () => {
  const rows = await q(`select bank_account_id, balance from public.bank_account_balances where bank_account_id = any($1)`, [[P1, P2]])
  const byId = Object.fromEntries(rows.map((r) => [r.bank_account_id, Number(r.balance)]))
  return { p1: byId[P1], p2: byId[P2] }
}

const transferMovements = () =>
  q(
    `select m.id, b.bank_name as cuenta, ag.name as agencia, m.movement_type as tipo, m.category as categoria,
            m.amount::text as monto, m.movement_date::text as fecha
       from public.bank_movements m
       join public.bank_accounts b on b.id = m.bank_account_id
       left join public.agencies ag on ag.id = m.agency_id
      where m.source_type = 'bank_transfer' and m.source_id = $1
      order by m.category, m.movement_type`,
    [TRANSFER],
  )

const fingerprint = async () =>
  one(
    `select
       (select md5(string_agg(t::text, '|' order by t.id)) from public.bank_transfers t) as transfers,
       (select md5(string_agg(m::text, '|' order by m.id)) from public.bank_movements m where m.source_type = 'bank_transfer') as movements,
       (select count(*)::text from public.expenses) as expenses,
       (select md5(string_agg(c::text, '|' order by c.agency_id)) from public.expense_folio_counters c) as folios,
       (select string_agg(pg_get_function_identity_arguments(p.oid), ' / ') from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.proname = 'bank_transfer_create') as fn_args,
       (select count(*)::text from information_schema.columns
         where table_schema = 'public' and table_name = 'bank_transfers' and column_name = 'fee_charged_to') as fee_col,
       (select count(*)::text from pg_tables where schemaname = 'fix_backup' and tablename like '%2cf884a9%') as backups`,
  )

const privileges = (sig) =>
  one(
    `select has_function_privilege('anon', $1, 'execute') as anon,
            has_function_privilege('authenticated', $1, 'execute') as authenticated,
            has_function_privilege('service_role', $1, 'execute') as service_role`,
    [`public.bank_transfer_create(${sig})`],
  )

const create = (args) => {
  const base = {
    p_from_account_id: null, p_to_account_id: null, p_from_amount: null, p_to_amount: null,
    p_fee_amount: 0, p_transfer_date: "2026-12-10", p_reference: "VISTA-PREVIA", p_description: null,
    p_confirm_inter_agency: false, p_fee_as_expense: false, p_user_id: TEST_USER,
    p_user_name: "Vista previa", p_expense_staff_id: null, ...args,
  }
  const keys = Object.keys(base)
  const sql = `select public.bank_transfer_create(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as id`
  return one(sql, keys.map((k) => base[k])).then((r) => r.id)
}

const feeMovement = (transferId) =>
  one(
    `select m.bank_account_id, m.agency_id, m.amount::text as amount, m.movement_date::text as fecha
       from public.bank_movements m
      where m.source_type = 'bank_transfer' and m.source_id = $1 and m.category = 'comision_bancaria'`,
    [transferId],
  )

const agencyOf = async (accountId) => (await one(`select agency_id from public.bank_accounts where id = $1`, [accountId])).agency_id

const expectError = async (fn, fragment, label) => {
  await client.query("savepoint e")
  try {
    await fn()
    check(false, `${label} (no falló)`)
  } catch (e) {
    check(String(e.message).includes(fragment), `${label}: "${e.message}"`)
  }
  await client.query("rollback to savepoint e")
}

;(async () => {
  await client.connect()
  const fpStart = await fingerprint()
  const balStart = await balances()
  const movStart = await transferMovements()
  const transferStart = await one(`select status, fee_amount::text as fee, history from public.bank_transfers where id = $1`, [TRANSFER])
  const p1Agency = await agencyOf(P1)
  const mktAgency = await agencyOf(NARANJA_MKT)

  await client.query("begin")
  let balApplied
  let movApplied
  try {
    // 1) Función nueva.
    await client.query(body("traspaso_comision_destino_aplicar.sql"))
    const fp = await fingerprint()
    check(fp.fn_args.split(", ").length === 14, "Queda una sola bank_transfer_create con 14 parámetros")
    check(!fp.fn_args.includes(" / "), "No queda la versión anterior de 13 parámetros")
    check(fp.fee_col === "1", "Existe bank_transfers.fee_charged_to")
    const priv = await privileges(SIG14)
    check(priv.anon === false && priv.authenticated === false, "anon y authenticated no pueden ejecutar la función")
    check(priv.service_role === true, "service_role sí puede ejecutarla")
    const unsetDefault = await one(`select count(*)::int as n from public.bank_transfers where fee_charged_to <> 'origin'`)
    check(unsetDefault.n === 0, "Los traspasos existentes quedan con la comisión en origen")

    // 2) Pruebas de la función (se deshacen con el savepoint).
    await client.query("savepoint pruebas")
    const tDest = await create({ p_from_account_id: P2, p_to_account_id: P1, p_from_amount: 10, p_to_amount: 10, p_fee_amount: 0.5, p_fee_charged_to: "destination" })
    const fDest = await feeMovement(tDest)
    check(fDest.bank_account_id === P1 && fDest.agency_id === p1Agency && fDest.amount === "0.50" && fDest.fecha === "2026-12-10", "Destino: la comisión sale de Payoneer 1, misma agencia, moneda y fecha")
    const rowDest = await one(`select fee_charged_to, history->0->>'fee_account_id' as fee_account from public.bank_transfers where id = $1`, [tDest])
    check(rowDest.fee_charged_to === "destination" && rowDest.fee_account === P1, "Destino: el traspaso guarda fee_charged_to y la cuenta en el historial")

    const tDefault = await create({ p_from_account_id: P2, p_to_account_id: P1, p_from_amount: 10, p_to_amount: 10, p_fee_amount: 0.5 })
    const fDefault = await feeMovement(tDefault)
    check(fDefault.bank_account_id === P2, "Sin el parámetro (código anterior): la comisión sigue saliendo del origen")

    const tExp = await create({ p_from_account_id: PESOS_A4R, p_to_account_id: NARANJA_A4R, p_from_amount: 100, p_to_amount: 100, p_fee_amount: 5, p_fee_as_expense: true, p_expense_staff_id: TEST_STAFF, p_fee_charged_to: "destination" })
    const exp = await one(`select e.bank_account_id, e.agency_id, e.exchange_rate::text as rate, e.total_amount::text as total, e.vendor_name, e.currency_id, b.currency_id as acc_currency
                             from public.expenses e join public.bank_accounts b on b.id = e.bank_account_id where e.bank_transfer_id = $1`, [tExp])
    check(exp && exp.bank_account_id === NARANJA_A4R && exp.agency_id === (await agencyOf(NARANJA_A4R)) && exp.currency_id === exp.acc_currency, "Gasto en destino: cuenta, agencia y moneda de la cuenta destino")
    check(exp && Number(exp.rate) === 1 && exp.total === "5.00" && exp.vendor_name === "BANREGIO Naranja", "Gasto en destino: 5.00 MXN, tipo de cambio 1, proveedor = banco destino")

    const tInter = await create({ p_from_account_id: PESOS_A4R, p_to_account_id: NARANJA_MKT, p_from_amount: 100, p_to_amount: 100, p_fee_amount: 3, p_confirm_inter_agency: true, p_fee_as_expense: true, p_expense_staff_id: TEST_STAFF, p_fee_charged_to: "destination" })
    const fInter = await feeMovement(tInter)
    const expInter = await one(`select agency_id, bank_account_id from public.expenses where bank_transfer_id = $1`, [tInter])
    check(fInter.agency_id === mktAgency && expInter.agency_id === mktAgency && expInter.bank_account_id === NARANJA_MKT, "Entre agencias en destino: comisión y gasto quedan en la agencia destino (MKTnDigital)")

    await expectError(() => create({ p_from_account_id: P2, p_to_account_id: P1, p_from_amount: 10, p_to_amount: 10, p_fee_amount: 10, p_fee_charged_to: "destination" }), "menor que el monto que entra", "Destino: rechaza comisión igual o mayor al monto que entra")
    await expectError(() => create({ p_from_account_id: P2, p_to_account_id: P1, p_from_amount: 10, p_to_amount: 10, p_fee_amount: 1, p_fee_charged_to: "x" }), "origen o de la destino", "Rechaza un valor distinto de origen/destino")
    await expectError(() => client.query(`insert into public.bank_transfers (from_account_id, to_account_id, from_amount, to_amount, transfer_date, is_inter_agency, fee_charged_to) values ($1, $2, 1, 1, current_date, false, 'otro')`, [P2, P1]), "fee_charged_to_check", "La restricción de la columna rechaza otros valores")

    await client.query(`select public.bank_transfer_void(p_transfer_id => $1, p_reason => 'Vista previa', p_user_id => $2, p_user_name => 'Vista previa')`, [tDest, TEST_USER])
    const leftDest = await one(`select count(*)::int as n from public.bank_movements where source_type = 'bank_transfer' and source_id = $1`, [tDest])
    check(leftDest.n === 0, "Anular un traspaso con comisión en destino quita sus 3 movimientos")
    await client.query("rollback to savepoint pruebas")

    // 3) Corrección del traspaso 2cf884a9.
    const balBefore = await balances()
    await client.query(body("traspaso_2cf884a9_comision_destino_aplicar.sql"))
    balApplied = await balances()
    movApplied = await transferMovements()
    const fee = movApplied.find((m) => m.id === FEE_MOVEMENT)
    const tr = await one(`select fee_charged_to, jsonb_array_length(history) as n, history->-1->>'action' as last, status from public.bank_transfers where id = $1`, [TRANSFER])
    check(Math.abs(balApplied.p1 - (balBefore.p1 - 2)) < 0.001, "Payoneer 1 baja 2.00")
    check(Math.abs(balApplied.p2 - (balBefore.p2 + 2)) < 0.001, "Payoneer 2 sube 2.00")
    check(fee && fee.cuenta === "Payoneer 1" && fee.agencia === "A4R" && fee.monto === "2.00" && fee.fecha === "2026-10-21", "La salida de comisión queda en Payoneer 1 (A4R), 2.00 USD, 21/10/2026")
    check(movApplied.length === 3 && movApplied.filter((m) => m.categoria === "traspaso").every((m) => movStart.some((s) => s.id === m.id && s.cuenta === m.cuenta && s.monto === m.monto)), "Los dos movimientos de traspaso no cambian (mismos IDs, cuentas y montos)")
    check(tr.fee_charged_to === "destination" && tr.status === "active" && tr.n === transferStart.history.length + 1 && tr.last === "fee_moved_to_destination", "El traspaso sigue activo, con la comisión en destino y la corrección en su historial")
    const bk = await one(`select (select count(*)::int from fix_backup.bank_movement_2cf884a9_20261210_comision) as m,
                                 (select count(*)::int from fix_backup.bank_transfer_2cf884a9_20261210_comision) as t,
                                 has_table_privilege('anon', 'fix_backup.bank_movement_2cf884a9_20261210_comision', 'select') as anon`)
    check(bk.m === 1 && bk.t === 1 && bk.anon === false, "Respaldo creado (1 movimiento, 1 traspaso) y anon no puede leerlo")
    await expectError(() => client.query(body("traspaso_2cf884a9_comision_destino_aplicar.sql")), "ya se aplicó", "Aplicar la corrección dos veces se detiene")
    await expectError(() => client.query(body("traspaso_comision_destino_revertir.sql")), "comisión en destino", "Revertir la función con la corrección aplicada se detiene")

    // 4) Revertir corrección y función.
    await client.query(body("traspaso_2cf884a9_comision_destino_revertir.sql"))
    const balReverted = await balances()
    const movReverted = await transferMovements()
    const histReverted = await one(`select history from public.bank_transfers where id = $1`, [TRANSFER])
    check(Math.abs(balReverted.p1 - balBefore.p1) < 0.001 && Math.abs(balReverted.p2 - balBefore.p2) < 0.001, "Revertir corrección: saldos iguales a los de antes")
    check(JSON.stringify(movReverted) === JSON.stringify(movStart) && JSON.stringify(histReverted.history) === JSON.stringify(transferStart.history), "Revertir corrección: movimientos e historial idénticos")
    await client.query(body("traspaso_comision_destino_revertir.sql"))
    const fpRev = await fingerprint()
    check(fpRev.fn_args === fpStart.fn_args && fpRev.fee_col === "0" && fpRev.backups === "0", "Revertir función: vuelve la de 13 parámetros, sin columna ni respaldos")
    const privRev = await privileges(SIG13)
    check(privRev.anon === false && privRev.authenticated === false && privRev.service_role === true, "Revertir función: anon y authenticated siguen sin poder ejecutarla")
  } finally {
    await client.query("rollback")
  }

  const fpEnd = await fingerprint()
  check(JSON.stringify(fpEnd) === JSON.stringify(fpStart), "Después del rollback la base quedó idéntica (no se guardó nada)")

  console.log("\n== Traspaso 2cf884a9, movimientos hoy ==")
  console.table(movStart.map(({ id, ...m }) => ({ id: id.slice(0, 8), ...m })))
  console.log("\n== Con la corrección ==")
  console.table((movApplied || []).map(({ id, ...m }) => ({ id: id.slice(0, 8), ...m })))
  console.log("\n== Saldos ==")
  console.table([
    { cuenta: "Payoneer 1 (A4R)", hoy: balStart.p1.toFixed(2), con_correccion: balApplied?.p1.toFixed(2) },
    { cuenta: "Payoneer 2 (A4R)", hoy: balStart.p2.toFixed(2), con_correccion: balApplied?.p2.toFixed(2) },
  ])
  console.log("\n== Verificaciones ==")
  results.forEach((r) => console.log(r))
  const failed = results.filter((r) => r.startsWith("FALLA")).length
  console.log(`\n${results.length - failed} de ${results.length} OK`)
  await client.end()
  process.exit(failed ? 1 : 0)
})().catch(async (e) => {
  console.error("Error:", e.message)
  results.forEach((r) => console.log(r))
  try { await client.end() } catch {}
  process.exit(1)
})
