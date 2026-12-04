-- 01 · Revertir el pago de prueba PAG-2026-00088 (Karrom) sobre FAC-2026-00184
-- NO EJECUTAR sin aprobación de finanzas. Orden: 1 de 5.
--
-- Estado anterior de la factura según finance_history (23/11 → 30/11 19:46):
--   status pending, paid_amount 0.00, balance_due 5000.00, payment_date NULL,
--   payment_method NULL, bank_account_id NULL, payment_reference NULL.
-- El pago no tiene comisiones ni movimientos bancarios ligados.
-- Los triggers de invoices/payments escriben finance_history al actualizar y
-- borrar; esas filas nuevas también se eliminan (created_at = now() de la transacción).

-- ── VISTA PREVIA (solo lectura) ─────────────────────────────────────────────
select p.id, p.payment_number, p.payment_date, p.amount, p.status, p.reference_number
from payments p where p.payment_number = 'PAG-2026-00088';

select id, invoice_number, status, paid_amount, balance_due, payment_date,
       payment_method, bank_account_id, payment_reference
from invoices where invoice_number = 'FAC-2026-00184';

select id, action, description, created_at from finance_history
where id in ('44de7be6-00a8-4961-bc99-9f657b14b8f2',
             '070f2483-5906-4cde-9fae-fbf29424a56f',
             '9ae28a18-5747-4831-91be-aaee259b72bb');

-- ── APLICAR ─────────────────────────────────────────────────────────────────
begin;
create schema if not exists fix_backup;

do $$
begin
  if (select count(*) from payments where id = '7455773c-e280-4d25-8282-976863bd6f06'
        and payment_number = 'PAG-2026-00088' and amount = 5000) <> 1 then
    raise exception 'El pago PAG-2026-00088 no coincide con lo revisado';
  end if;
  if (select count(*) from invoices where id = '83a3efbf-8cf8-429c-88f2-365c39c087c4'
        and status = 'paid' and paid_amount = 5000) <> 1 then
    raise exception 'La factura FAC-2026-00184 cambió desde la revisión';
  end if;
  if exists (select 1 from commissions where payment_id = '7455773c-e280-4d25-8282-976863bd6f06') then
    raise exception 'El pago ya tiene comisiones ligadas';
  end if;
end $$;

create table fix_backup.karrom_payment as
  select * from payments where id = '7455773c-e280-4d25-8282-976863bd6f06';
create table fix_backup.karrom_invoice as
  select * from invoices where id = '83a3efbf-8cf8-429c-88f2-365c39c087c4';
create table fix_backup.karrom_finance_history as
  select * from finance_history where id in ('44de7be6-00a8-4961-bc99-9f657b14b8f2',
    '070f2483-5906-4cde-9fae-fbf29424a56f', '9ae28a18-5747-4831-91be-aaee259b72bb');

delete from payments where id = '7455773c-e280-4d25-8282-976863bd6f06';

update invoices set status = 'pending', paid_amount = 0, balance_due = 5000,
  payment_date = null, payment_method = null, bank_account_id = null, payment_reference = null
where id = '83a3efbf-8cf8-429c-88f2-365c39c087c4';

delete from finance_history where id in (select id from fix_backup.karrom_finance_history);
delete from finance_history
where entity_id in ('83a3efbf-8cf8-429c-88f2-365c39c087c4', '7455773c-e280-4d25-8282-976863bd6f06')
  and created_at = now();

select invoice_number, status, paid_amount, balance_due, payment_date from invoices
where id = '83a3efbf-8cf8-429c-88f2-365c39c087c4';
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- insert into payments select * from fix_backup.karrom_payment;
-- update invoices i set status = b.status, paid_amount = b.paid_amount, balance_due = b.balance_due,
--   payment_date = b.payment_date, payment_method = b.payment_method,
--   bank_account_id = b.bank_account_id, payment_reference = b.payment_reference
-- from fix_backup.karrom_invoice b where i.id = b.id;
-- delete from finance_history
-- where entity_id in ('83a3efbf-8cf8-429c-88f2-365c39c087c4', '7455773c-e280-4d25-8282-976863bd6f06')
--   and created_at = now();
-- insert into finance_history select * from fix_backup.karrom_finance_history;
-- commit;
