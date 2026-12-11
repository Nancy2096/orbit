// Vista previa (no guarda nada): aplica y revierte la corrección de PAG-2026-00017 dentro de
// una transacción, verifica y hace ROLLBACK.
// Uso: node --env-file-if-exists=/vercel/share/.env.project scripts/pag17_mkt_banco_dolarapp_vista_previa.cjs
const fs = require("fs")
const path = require("path")
const { Client } = require("pg")

const P17 = "f6f38e84-881b-45fa-802d-1accacd770c8"
const A4R_P17 = "43268bd8-eec9-4561-a200-2691ab8d7311"
const DOLARAPP = "8c6b73a6-173e-4713-b809-b8a6d163bc64"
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
  const bankTotal = async () =>
    (await q(`select coalesce(sum(amount),0)::numeric(14,2)::text t from payments where bank_account_id=$1 and status='completed'`, [DOLARAPP]))[0].t
  const pay = async (id) => (await q(`select bank_account_id, is_historical, amount::text, updated_at from payments where id=$1`, [id]))[0]
  const inv = async () =>
    (await q(`select i.status, i.paid_amount::text, i.balance_due::text from invoices i join payments p on p.invoice_id=i.id where p.id=$1`, [P17]))[0]

  await q("begin")
  try {
    const before = await bankTotal()
    const invBefore = await inv()
    const a4rBefore = await pay(A4R_P17)
    const historyBefore = (await q(`select count(*)::int n from finance_history where entity_id=(select invoice_id from payments where id=$1)`, [P17]))[0].n
    const commBefore = (await q(`select count(*)::int n from commissions where payment_id=$1`, [P17]))[0].n

    await q("savepoint a")
    try {
      await q(read("pag17_mkt_banco_dolarapp_aplicar.sql"))
      check("Corrección aplicada sin errores", true)
    } catch (e) {
      check("Corrección aplicada sin errores", false, e.message)
      throw e
    }

    const p = await pay(P17)
    check("PAG-2026-00017 queda en Lead Bank DolarApp ****5285", p.bank_account_id === DOLARAPP)
    const after = await bankTotal()
    check("Abonos en DolarApp MKTnDigital suben 1,083.61", (Number(after) - Number(before)).toFixed(2) === "1083.61", `${before} → ${after}`)
    const invAfter = await inv()
    check("La factura no cambia", JSON.stringify(invAfter) === JSON.stringify(invBefore), `${invAfter.status} ${invAfter.paid_amount} / ${invAfter.balance_due}`)
    const commAfter = (await q(`select count(*)::int n from commissions where payment_id=$1`, [P17]))[0].n
    check("No genera comisión", commAfter === commBefore && commAfter === 0, `${commBefore} → ${commAfter}`)
    const a4rAfter = await pay(A4R_P17)
    check("PAG-2026-00017 de A4R (mismo folio) no se toca", JSON.stringify(a4rAfter) === JSON.stringify(a4rBefore))
    const hist = await q(`select action from finance_history where entity_id=(select invoice_id from payments where id=$1) order by created_at desc, id desc`, [P17])
    const newHist = hist.length - historyBefore
    check("Una sola entrada nueva en el historial, la específica", newHist === 1 && hist.some((h) => h.action === "payment_bank_assigned"), `nuevas ${newHist}`)
    const bak = (await q(`select count(*)::int n, bool_and(bank_account_id is null) sin_banco from fix_backup.payment_pag17_mkt_bank_20261210`))[0]
    check("Respaldo con el abono original sin cuenta", bak.n === 1 && bak.sin_banco)
    const anonRead = (await q(`select has_table_privilege('anon','fix_backup.payment_pag17_mkt_bank_20261210','select') a, has_table_privilege('authenticated','fix_backup.payment_pag17_mkt_bank_20261210','select') b`))[0]
    check("anon y authenticated no leen el respaldo", !anonRead.a && !anonRead.b)

    await q("savepoint twice")
    try {
      await q(read("pag17_mkt_banco_dolarapp_aplicar.sql"))
      check("No se puede aplicar dos veces", false, "no dio error")
    } catch (e) {
      check("No se puede aplicar dos veces", /ya se aplicó/.test(e.message), e.message)
    }
    await q("rollback to savepoint twice")

    await q(read("pag17_mkt_banco_dolarapp_revertir.sql"))
    const pr = await pay(P17)
    check("Revertir deja el abono sin cuenta", pr.bank_account_id === null)
    const reverted = await bankTotal()
    check("Al revertir, el saldo vuelve al de antes", reverted === before, `${after} → ${reverted}`)
    const bakGone = (await q(`select to_regclass('fix_backup.payment_pag17_mkt_bank_20261210')::text t`))[0].t
    check("La reversión quita el respaldo", bakGone === null)
  } finally {
    await q("rollback")
    await client.end()
  }
  console.log(`\n${passed} de ${passed + failed} verificaciones pasaron. No se guardó nada (ROLLBACK).`)
  if (failed) process.exit(1)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
