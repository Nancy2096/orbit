-- Revierte scripts/bank_transfers_2_aplicar.sql.
-- Quita los bloqueos, borra los movimientos de traspaso (ajusta los saldos) y los
-- gastos de comisión ligados a traspasos, y elimina la tabla, la columna, la
-- categoría (si ya no la usa ningún gasto) y las funciones.
-- Primero muestra lo que se va a quitar. Los folios de gasto consumidos no se reutilizan.

begin;

select status, count(*) as traspasos from public.bank_transfers group by status;
select category, movement_type, count(*) as movimientos, sum(amount) as total
  from public.bank_movements where source_type = 'bank_transfer'
 group by 1, 2 order by 1, 2;
select expense_number, status, approval_status, total_amount
  from public.expenses where bank_transfer_id is not null order by expense_number;

drop trigger if exists trg_10_bank_transfer_guard on public.bank_movements;
drop trigger if exists trg_10_transfer_fee_guard on public.expenses;
delete from public.bank_movements where source_type = 'bank_transfer';
delete from public.expenses where bank_transfer_id is not null;

drop index if exists public.uq_expenses_bank_transfer;
alter table public.expenses drop column if exists bank_transfer_id;
delete from public.expense_categories c
 where c.agency_id is null and lower(trim(c.name)) = 'comisiones bancarias'
   and not exists (select 1 from public.expenses e where e.category_id = c.id);

drop function if exists public.bank_transfer_void(uuid, text, uuid, text);
drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid);
drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text);
drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, uuid, text);
drop function if exists public.expenses_guard_transfer_fee();
drop function if exists public.bank_movements_guard_transfer();
drop table if exists public.bank_transfers;
drop function if exists public.bank_account_physical_key(text, text, text, text, uuid);

commit;
