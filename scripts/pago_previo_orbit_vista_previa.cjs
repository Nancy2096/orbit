// Vista previa (no guarda nada): aplica pago_previo_orbit_corte_aplicar.sql y
// pago_previo_orbit_nmw_aplicar.sql dentro de una transacción, verifica y hace ROLLBACK.
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/pago_previo_orbit_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const { Client } = require("pg")

// Los folios se repiten entre agencias: se usan los IDs de los abonos de No Manches Wuey.
const NMW = [
  "15fcf33e-2c9d-47d0-88e9-f507bbc5c6cb",
  "8e08a92d-3eb7-4fb8-95bb-d4cce0590843",
  "6f4fa6e8-bf40-4f2b-aec9-a405fb886ab5",
]
const P16 = "6f4fa6e8-bf40-4f2b-aec9-a405fb886ab5"
const LATE_NMW = "e49f5919-c6ca-4752-be49-de294ab6de05"
const A4R_SAME_FOLIO = ["5ae1b507-8baf-4ca0-bc5a-844ad80e5be9", "8612ddc3-0fc1-4cf2-a9f6-68b3a27f4828"]
const stripTx = (sql) => sql.replace(/^\s*(begin|commit);\s*$/gim, "")
const read = (f) => stripTx(fs.readFileSync(path.join(__dirname, f), "utf8"))

let passed = 0
let failed = 0
const check = (label, ok, detail = "") => {
  if (ok) passed++
  else failed++
  console.log(`${ok ? "OK  " : "FALLA"} ${label}${detail ? ` — ${detail}` : ""}`)
}

async function main() {
  const client = new Client({
    connectionString: process.env.POSTGRES_URL_NON_POOLING.replace(/[?&]sslmode=[^&]*/, ""),
    ssl: { rejectUnauthorized: false },
  })
  await client.connect()
  const q = (sql, params) => client.query(sql, params).then((r) => r.rows)
  const expectError = async (label, sql, params, pattern) => {
    await q("savepoint t")
    try {
      await q(sql, params)
      check(label, false, "no dio error")
    } catch (e) {
      check(label, pattern ? pattern.test(e.message) : true, e.message)
    }
    await q("rollback to savepoint t")
  }
  const balance = async (bankName, agencyName) =>
    (
      await q(
        `select coalesce(sum(p.amount),0)::numeric(14,2) total
           from bank_accounts b join agencies a on a.id=b.agency_id
           left join payments p on p.bank_account_id=b.id and p.status='completed'
          where b.bank_name=$1 and a.name=$2`,
        [bankName, agencyName],
      )
    )[0].total

  try {
    await q("begin")
    const beforeDolar = await balance("Lead Bank DolarApp", "MKTnDigital")
    const beforeNaranja = await balance("BANREGIO Naranja", "A4R")

    await client.query(read("pago_previo_orbit_corte_aplicar.sql"))
    check("Regla nueva aplicada sin errores", true)

    const perms = await q(
      `select f, r, has_function_privilege(r, f, 'execute') ok from
         unnest(array['public.payment_mark_pre_orbit(uuid,text,uuid,text)','public.payment_revert_pre_orbit(uuid,text,uuid,text)',
                      'public.payment_pre_orbit_apply(uuid,boolean,text,uuid,text)','public.payment_pre_orbit_last_date(uuid)',
                      'public.enforce_payment_historical()','public.log_finance_payment()']) f,
         unnest(array['anon','authenticated']) r`,
    )
    check("anon y authenticated no ejecutan ninguna función", perms.every((p) => !p.ok),
      perms.filter((p) => p.ok).map((p) => `${p.r}:${p.f}`).join(", "))
    const sr = await q(
      `select has_function_privilege('service_role','public.payment_mark_pre_orbit(uuid,text,uuid,text)','execute') m,
              has_function_privilege('service_role','public.payment_revert_pre_orbit(uuid,text,uuid,text)','execute') r,
              has_function_privilege('service_role','public.payment_pre_orbit_apply(uuid,boolean,text,uuid,text)','execute') a`,
    )
    check("service_role ejecuta marcar y revertir, no la interna", sr[0].m && sr[0].r && !sr[0].a)
    const logPerm = await q(
      `select has_table_privilege('anon','public.payment_pre_orbit_log','select') a,
              has_table_privilege('authenticated','public.payment_pre_orbit_log','select') u`,
    )
    check("La bitácora no es visible para anon ni authenticated", !logPerm[0].a && !logPerm[0].u)

    const nmw = NMW.map((id) => ({ id }))
    const p16 = P16
    const late = LATE_NMW
    const nonFinance = (
      await q(`select u.id from users u join roles r on r.id=u.role_id where r.name not in ('superadmin','finanzas') and coalesce(u.is_active,true) limit 1`)
    )[0]?.id
    const finance = (
      await q(`select u.id from users u join roles r on r.id=u.role_id where r.name in ('superadmin','finanzas') and coalesce(u.is_active,true) limit 1`)
    )[0].id

    await expectError("Cambiar la marca directo se rechaza",
      `update payments set is_historical=true, bank_account_id=null where id=$1`, [p16], /Marcar como previo a Orbit/)
    if (nonFinance) {
      await expectError("Un usuario sin rol de finanzas no puede marcar",
        `select payment_mark_pre_orbit($1,'Prueba de permisos',$2,'x')`, [p16, nonFinance], /Solo superadmin y finanzas/)
    }
    await expectError("Sin motivo se rechaza", `select payment_mark_pre_orbit($1,'  ',$2,'x')`, [p16, finance], /motivo/)
    await expectError("Un abono posterior al saldo inicial no se puede marcar (PAG-2026-00019 de MKTnDigital, 23/10)",
      `select payment_mark_pre_orbit($1,'Prueba de fecha',$2,'x')`, [late, finance], /hasta el 31\/07\/2026/)
    await expectError("Revertir un abono no marcado se rechaza",
      `select payment_revert_pre_orbit($1,'Prueba revertir',$2,'x')`, [p16, finance], /Solo se pueden revertir/)

    await client.query(read("pago_previo_orbit_nmw_aplicar.sql"))
    check("Corrección de No Manches Wuey aplicada sin errores", true)

    const after = await q(
      `select p.payment_number, p.is_historical, p.bank_account_id, b.bank_name pre_bank, p.pre_orbit_marked_at is not null marked,
              i.invoice_number, i.status, i.balance_due::numeric(14,2) balance_due,
              (select count(*) from commissions c where c.payment_id=p.id)::int comm
         from payments p join invoices i on i.id=p.invoice_id
         left join bank_accounts b on b.id=p.pre_orbit_bank_account_id
        where p.id = any($1::uuid[]) order by 1`, [NMW])
    check("Los 3 abonos quedan previos a Orbit, sin banco y con su cuenta original",
      after.length === 3 && after.every((r) => r.is_historical && !r.bank_account_id && r.pre_bank === "Lead Bank DolarApp" && r.marked))
    check("Las facturas siguen pagadas con saldo 0",
      after.every((r) => r.status === "paid" && Number(r.balance_due) === 0),
      [...new Set(after.map((r) => `${r.invoice_number} ${r.status} ${r.balance_due}`))].join("; "))
    check("Ningún abono tiene comisión", after.every((r) => r.comm === 0))

    const afterDolar = await balance("Lead Bank DolarApp", "MKTnDigital")
    const afterNaranja = await balance("BANREGIO Naranja", "A4R")
    check("Abonos en DolarApp MKTnDigital bajan 1,066.00",
      Math.abs(Number(beforeDolar) - Number(afterDolar) - 1066) < 0.005, `${beforeDolar} → ${afterDolar}`)
    check("BANREGIO Naranja (Momentum) no cambia", beforeNaranja === afterNaranja, `${beforeNaranja}`)

    const logs = await q(`select count(*)::int n from payment_pre_orbit_log where action='marked' and payment_id = any($1::uuid[])`, [NMW])
    check("3 registros en la bitácora", logs[0].n === 3)
    const a4r = await q(`select count(*)::int n from payments where id = any($1::uuid[]) and not is_historical and bank_account_id is not null`, [A4R_SAME_FOLIO])
    check("Los abonos de A4R con el mismo folio no se tocan", a4r[0].n === 2)
    const totalMarked = await q(`select count(*)::int n from payments where pre_orbit_marked_at is not null`)
    check("Solo 3 abonos quedan marcados en toda la base", totalMarked[0].n === 3)
    const hist = await q(
      `select count(*)::int n, count(*) filter (where action='payment_updated')::int upd from finance_history
        where details->>'payment_id' = any($1::text[]) and created_at >= now() - interval '1 minute'`, [nmw.map((r) => r.id)])
    check("3 entradas en el historial de las facturas, sin entradas genéricas de 'modificado'",
      hist[0].n === 3 && hist[0].upd === 0, `total ${hist[0].n}, modificado ${hist[0].upd}`)
    const backup = await q(`select count(*)::int n from fix_backup.payments_pre_orbit_nmw_20261210`)
    check("Respaldo con 3 abonos", backup[0].n === 3)
    const bkPerm = await q(`select has_table_privilege('anon','fix_backup.payments_pre_orbit_nmw_20261210','select') a`)
    check("anon no lee el respaldo", !bkPerm[0].a)

    await expectError("La corrección no se puede aplicar dos veces", read("pago_previo_orbit_nmw_aplicar.sql"), [], /ya se aplicó/)
    await expectError("Editar la cuenta original directo se rechaza",
      `update payments set pre_orbit_bank_account_id=null where id=$1`, [p16], /Marcar como previo a Orbit/)
    await q("savepoint e")
    await q(`update payments set notes = coalesce(notes,'') where id=$1`, [p16])
    check("Otras ediciones del abono marcado siguen funcionando", true)
    await q("rollback to savepoint e")

    await q("savepoint r")
    const rev = await q(`select payment_revert_pre_orbit($1,'Prueba de reversión',$2,'Prueba') r`, [p16, finance])
    const revRow = (await q(`select is_historical, bank_account_id is not null has_bank, pre_orbit_bank_account_id from payments where id=$1`, [p16]))[0]
    check("Revertir devuelve el abono a su banco", !revRow.is_historical && revRow.has_bank && !revRow.pre_orbit_bank_account_id,
      JSON.stringify(rev[0].r))
    const revBal = await balance("Lead Bank DolarApp", "MKTnDigital")
    check("Al revertir, el banco vuelve a sumar 113.00", Math.abs(Number(revBal) - Number(afterDolar) - 113) < 0.005, `${afterDolar} → ${revBal}`)
    await q("rollback to savepoint r")

    // Registrar un abono previo a Orbit nuevo en una factura normal.
    const inv = (
      await q(
        `select i.id, i.agency_id, i.client_id, i.currency_id, b.id bank_id, coalesce(b.initial_balance_date, date '2026-07-31')::text last
           from invoices i join bank_accounts b on b.agency_id=i.agency_id and b.initial_balance_date is not null
          where not coalesce(i.is_historical,false) and i.balance_due > 1 and i.status not in ('cancelled','draft')
          limit 1`,
      )
    )[0]
    if (inv) {
      const ins = `insert into payments (agency_id, invoice_id, client_id, payment_date, amount, currency_id, payment_method, status, is_historical, pre_orbit_bank_account_id)
                   values ($1,$2,$3,$4,0.01,$5,'other','completed',true,$6)`
      await q("savepoint n")
      await q(ins, [inv.agency_id, inv.id, inv.client_id, inv.last, inv.currency_id, inv.bank_id])
      check("Factura normal: abono previo a Orbit con fecha igual al saldo inicial se acepta (corte inclusive)", true, inv.last)
      await q("rollback to savepoint n")
      await expectError("Factura normal: fecha posterior al saldo inicial se rechaza", ins,
        [inv.agency_id, inv.id, inv.client_id, "2026-08-15", inv.currency_id, inv.bank_id], /pueden ser previos a Orbit/)
      await expectError("Factura normal: sin cuenta original se rechaza",
        ins, [inv.agency_id, inv.id, inv.client_id, "2026-05-01", inv.currency_id, null], /necesita la cuenta/)
      await q("savepoint n2")
      await q(ins, [inv.agency_id, inv.id, inv.client_id, "2024-05-01", inv.currency_id, inv.bank_id])
      check("Factura normal: fecha anterior a 2026 se acepta solo como previo a Orbit", true)
      await q("rollback to savepoint n2")
      await expectError("Un abono normal con fecha anterior a 2026 se sigue rechazando",
        `insert into payments (agency_id, invoice_id, client_id, payment_date, amount, currency_id, payment_method, status, bank_account_id)
         values ($1,$2,$3,'2024-05-01',0.01,$4,'transfer','completed',$5)`,
        [inv.agency_id, inv.id, inv.client_id, inv.currency_id, inv.bank_id], /debe estar entre/)
      if (nonFinance) {
        await q("savepoint a")
        await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.role','authenticated',true), set_config('request.jwt.claim.sub',$2,true)`,
          [JSON.stringify({ sub: nonFinance, role: "authenticated" }), nonFinance])
        await q("set local role authenticated")
        try {
          await q(ins, [inv.agency_id, inv.id, inv.client_id, inv.last, inv.currency_id, inv.bank_id])
          check("Un usuario sin rol de finanzas no puede registrar un previo a Orbit", false, "no dio error")
        } catch (e) {
          check("Un usuario sin rol de finanzas no puede registrar un previo a Orbit", true, e.message)
        }
        await q("rollback to savepoint a")
      }
    } else {
      check("Hay una factura normal abierta para probar el registro", false)
    }
  } finally {
    await q("rollback").catch(() => {})
    await client.end()
  }
  console.log(`\n${passed} de ${passed + failed} verificaciones pasaron. No se guardó nada (ROLLBACK).`)
  if (failed) process.exitCode = 1
}

main().catch((e) => {
  console.error("Error:", e.message)
  process.exit(1)
})
