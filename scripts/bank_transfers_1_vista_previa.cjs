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

const TABLES = [
  "bank_movements",
  "bank_accounts",
  "agencies",
  "payments",
  "equity_transactions",
  "expenses",
  "expense_categories",
  "expense_folio_counters",
]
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
    await q(sql, sql === CREATE ? pad(params) : params)
    await q("release savepoint s")
    log(caso, false, "no lo rechazó")
  } catch (e) {
    await q("rollback to savepoint s")
    const ok = !match || match.test(e.message)
    log(caso, ok, `rechazado: ${e.message}`)
  }
}

const CREATE_ARGS = "$1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10::boolean,$11::uuid"
const STAFF_ARG = "$12::uuid"
const CREATE = `select public.bank_transfer_create(${CREATE_ARGS},'Vista previa',${STAFF_ARG}) id`
// Parámetros 10 (comisión como gasto), 11 (usuario) y 12 (responsable) son opcionales en las pruebas.
const pad = (p) => [...p.slice(0, 9), p[9] ?? false, p[10] ?? null, p[11] ?? null]
const createOne = (p) => one(CREATE, pad(p))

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
    const t1 = (await createOne([pesosA4R, naranjaA4R, 1000, 1000, 12.5, today, "REF-1", null, false])).id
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
    const t5 = (await createOne([pesosA4R, naranjaMKT, 250, 250, 0, today, null, null, true])).id
    const r5 = await one(`select is_inter_agency from bank_transfers where id=$1`, [t5])
    const m5 = await one(`select description from bank_movements where source_id=$1 and movement_type='ingreso'`, [t5])
    log("Crea entre agencias confirmado y lo marca", r5.is_inter_agency === true && /entre agencias/.test(m5.description), m5.description)
    // 6. Monedas distintas.
    const t6 = (await createOne([pesosA4R, usdA4R, 1800, 100, 0, today, null, null, false])).id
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

    // 8b. Comisión también como gasto (USD → MXN, Payoneer-like: 2 USD).
    const staffUser = (
      await one(`select s.user_id from staff s join users u on u.id = s.user_id where s.user_id is not null order by s.id limit 1`)
    ).user_id
    const cat = await one(`select id, expense_type from expense_categories where agency_id is null and name = 'Comisiones bancarias'`)
    log("Crea la categoría Comisiones bancarias", Boolean(cat), cat ? `tipo ${cat.expense_type}` : "no existe")
    await expectError(
      "Rechaza comisión como gasto sin monto de comisión",
      CREATE,
      [usdA4R, pesosA4R, 100, 1790, 0, today, null, null, false, true, staffUser],
      /escribe el monto/,
    )
    await expectError(
      "Rechaza comisión como gasto si el usuario no tiene ficha en Personal",
      CREATE,
      [usdA4R, pesosA4R, 100, 1790, 2, today, null, null, false, true, null],
      /Personal/,
    )
    const inactiveStaff = await one(`select id from staff where employment_status <> 'active' or is_active is false order by id limit 1`)
    if (inactiveStaff) {
      await expectError(
        "Rechaza un responsable que no está activo en Personal",
        CREATE,
        [usdA4R, pesosA4R, 100, 1790, 2, today, null, null, false, true, null, inactiveStaff.id],
        /no está activo/,
      )
    }
    const chosenStaff = (
      await one(`select id from staff where employment_status = 'active' and is_active is not false and user_id is null order by id limit 1`) ??
      (await one(`select id from staff where employment_status = 'active' and is_active is not false order by id limit 1`))
    ).id
    await q("savepoint s")
    const tChosen = (await createOne([usdA4R, pesosA4R, 100, 1790, 2, today, null, null, false, true, null, chosenStaff])).id
    const eChosen = await one(`select requested_by_id, approved_by_id, approver_id from expenses where bank_transfer_id=$1`, [tChosen])
    log(
      "Sin ficha propia, registra el gasto con el responsable elegido",
      eChosen?.requested_by_id === chosenStaff && eChosen?.approved_by_id === chosenStaff && eChosen?.approver_id === chosenStaff,
      eChosen ? `responsable ${eChosen.requested_by_id}` : "no se creó el gasto",
    )
    await q("rollback to savepoint s")
    const expensesBefore = (await one(`select count(*)::int n from expenses`)).n
    const usdBefore = await balance(usdA4R)
    const t7 = (await createOne([usdA4R, pesosA4R, 100, 1790, 2, today, "PAYO-1", null, false, true, staffUser])).id
    const e7 = await one(
      `select e.id, e.expense_number, e.status, e.approval_status, e.total_amount::numeric t, e.exchange_rate::numeric r,
              cu.code, ec.name cat, e.bank_account_id = $2 same_bank, e.agency_id = a.agency_id same_agency
         from expenses e join currencies cu on cu.id = e.currency_id join expense_categories ec on ec.id = e.category_id
         join bank_accounts a on a.id = $2
        where e.bank_transfer_id = $1`,
      [t7, usdA4R],
    )
    const movs7 = await q(`select category from bank_movements where source_type='bank_transfer' and source_id=$1`, [t7])
    const expMovs7 = (await one(`select count(*)::int n from bank_movements where source_type='expense' and source_id=$1`, [e7?.id])).n
    const d7 = Math.round((usdBefore - (await balance(usdA4R))) * 100) / 100
    log(
      "Crea USD → MXN con comisión 2 USD como gasto pagado",
      e7 &&
        e7.status === "paid" &&
        e7.approval_status === "approved" &&
        Number(e7.t) === 2 &&
        e7.code === "USD" &&
        Number(e7.r) === 17.9 &&
        e7.cat === "Comisiones bancarias" &&
        e7.same_bank &&
        e7.same_agency &&
        /^GAS-\d{4}-\d{5}$/.test(e7.expense_number) &&
        movs7.length === 3 &&
        expMovs7 === 0 &&
        d7 === 102,
      e7
        ? `${e7.expense_number} ${e7.status}/${e7.approval_status} ${e7.t} ${e7.code} TC ${e7.r} · ${e7.cat} · movs traspaso ${movs7.length}, movs del gasto ${expMovs7} · USD −${d7}`
        : "no se creó el gasto",
    )
    log("Solo se creó un gasto", (await one(`select count(*)::int n from expenses`)).n === expensesBefore + 1, "")
    await expectError("Bloquea editar el monto del gasto de comisión", `update expenses set total_amount=5 where id=$1`, [e7.id], /no se edita/)
    await expectError("Bloquea cambiar el estado del gasto de comisión", `update expenses set status='approved' where id=$1`, [e7.id], /no se edita/)
    await expectError("Bloquea borrar el gasto de comisión", `delete from expenses where id=$1`, [e7.id], /se anula desde el traspaso/)
    await expectError("Bloquea desligar el gasto del traspaso", `update expenses set bank_transfer_id=null where id=$1`, [e7.id], /cambiar el traspaso/)
    await expectError(
      "Bloquea crear otra salida bancaria para el gasto de comisión",
      `insert into bank_movements (bank_account_id, movement_type, category, amount, movement_date, source_type, source_id) values ($1,'salida','gasto',2,current_date,'expense',$2)`,
      [usdA4R, e7.id],
      /ya está en el movimiento/,
    )
    await expectError(
      "Bloquea crear a mano un gasto ligado a un traspaso",
      `insert into expenses (agency_id, expense_date, description, amount, total_amount, requested_by_id, bank_transfer_id)
       select agency_id, current_date, 'x', 1, 1, (select id from staff limit 1), $1 from bank_accounts where id = $2`,
      [t1, usdA4R],
      /solo se crea desde/,
    )
    await q("savepoint s")
    let notesOk = true
    try {
      await q(`update expenses set notes='Comprobante Payoneer' where id=$1`, [e7.id])
    } catch {
      notesOk = false
    }
    await q("rollback to savepoint s")
    log("Permite cambiar notas del gasto de comisión", notesOk, "")
    await expectError(
      "authenticated tampoco puede editar el monto del gasto de comisión",
      `set local role authenticated; update public.expenses set total_amount=5 where id='${e7.id}'`,
      [],
      /no se edita/,
    )
    const removed7 = (await one(`select public.bank_transfer_void($1,'Prueba comisión',null,'Vista previa') n`, [t7])).n
    const e7v = await one(`select status, approval_status, rejection_reason from expenses where id=$1`, [e7.id])
    const h7 = await one(`select history->1->'fee_expenses'->0->>'expense_number' n from bank_transfers where id=$1`, [t7])
    log(
      "Anular el traspaso cancela el gasto y regresa el saldo USD",
      removed7 === 3 &&
        e7v.status === "rejected" &&
        e7v.approval_status === "cancelled" &&
        /Traspaso anulado/.test(e7v.rejection_reason) &&
        h7.n === e7.expense_number &&
        (await balance(usdA4R)) === usdBefore,
      `quitó ${removed7} movimientos · gasto ${e7v.status}/${e7v.approval_status} · historial guarda ${h7.n}`,
    )
    await expectError(
      "Rechaza comisión como gasto si ninguna moneda es MXN",
      CREATE,
      [usdA4R, (await one(`select a.id from bank_accounts a join currencies c on c.id=a.currency_id where c.code not in ('MXN') and a.id <> $1 and a.is_active is not false limit 1`, [usdA4R]))?.id ?? usdA4R, 10, 10, 1, today, null, null, true, true, staffUser],
      /tipo de cambio|misma|física/,
    )

    // 9. Permisos.
    for (const role of ["authenticated", "anon"]) {
      await expectError(
        `${role} no puede ejecutar bank_transfer_create`,
        `set local role ${role}; ${CREATE.replace(CREATE_ARGS, `'${pesosA4R}','${naranjaA4R}',1,1,0,current_date,null,null,false,false,null`).replace(STAFF_ARG, "null::uuid")}`,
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
    log("authenticated puede leer traspasos", visible === 4, `${visible} visibles`)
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
