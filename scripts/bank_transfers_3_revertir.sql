-- Revierte scripts/bank_transfers_2_aplicar.sql.
-- Quita el bloqueo, borra los movimientos de traspaso (ajusta los saldos) y
-- elimina la tabla y las funciones. Primero muestra lo que se va a quitar.

begin;

select status, count(*) as traspasos from public.bank_transfers group by status;
select category, movement_type, count(*) as movimientos, sum(amount) as total
  from public.bank_movements where source_type = 'bank_transfer'
 group by 1, 2 order by 1, 2;

drop trigger if exists trg_10_bank_transfer_guard on public.bank_movements;
delete from public.bank_movements where source_type = 'bank_transfer';

drop function if exists public.bank_transfer_void(uuid, text, uuid, text);
drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, uuid, text);
drop function if exists public.bank_movements_guard_transfer();
drop table if exists public.bank_transfers;
drop function if exists public.bank_account_physical_key(text, text, text, text, uuid);

commit;
