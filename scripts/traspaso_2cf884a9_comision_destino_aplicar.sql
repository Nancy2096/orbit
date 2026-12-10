-- Traspaso 2cf884a9 (Payoneer 2 → Payoneer 1, 1,000 USD, 21/10/2026, ref. 1051742180):
-- la comisión de 2.00 USD la cobró Payoneer 1 (llegaron 998), no Payoneer 2.
-- APLICAR. Mueve solo la salida de comisión a Payoneer 1 (misma agencia A4R, moneda USD
-- y fecha), marca el traspaso con fee_charged_to = 'destination' y lo anota en su historial.
-- Requiere traspaso_comision_destino_aplicar.sql. Respaldo en fix_backup.*_20261210_comision.
-- Revertir: traspaso_2cf884a9_comision_destino_revertir.sql
begin;

do $$
declare
  t public.bank_transfers%rowtype;
  n integer;
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'bank_transfers' and column_name = 'fee_charged_to') then
    raise exception 'Falta bank_transfers.fee_charged_to: corre antes traspaso_comision_destino_aplicar.sql';
  end if;
  if to_regclass('fix_backup.bank_transfer_2cf884a9_20261210_comision') is not null then
    raise exception 'Ya existe el respaldo: esta corrección ya se aplicó';
  end if;

  select * into t from public.bank_transfers where id = '2cf884a9-0862-4174-ac6d-320ffcec723a' for update;
  if t.id is null or t.status <> 'active' or t.fee_amount <> 2.00 or t.fee_charged_to <> 'origin'
     or t.from_account_id <> 'fe68695f-bd31-4435-878e-59c6661a27d5'
     or t.to_account_id <> 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e' then
    raise exception 'El traspaso 2cf884a9 no está como se revisó (activo, 2.00 de comisión en origen, Payoneer 2 → Payoneer 1)';
  end if;

  select count(*) into n from public.bank_movements
   where id = 'a2c90138-37ad-4b3a-bbb6-a90913134497' and source_type = 'bank_transfer' and source_id = t.id
     and category = 'comision_bancaria' and movement_type = 'salida' and amount = 2.00
     and bank_account_id = 'fe68695f-bd31-4435-878e-59c6661a27d5';
  if n <> 1 then
    raise exception 'La salida de comisión del traspaso no está en Payoneer 2 como se revisó';
  end if;
  if exists (select 1 from public.expenses where bank_transfer_id = t.id) then
    raise exception 'El traspaso tiene gasto de comisión ligado; esta corrección no lo contempla';
  end if;
end
$$;

create schema if not exists fix_backup;
revoke all on schema fix_backup from public, anon, authenticated;

create table fix_backup.bank_transfer_2cf884a9_20261210_comision as
  select * from public.bank_transfers where id = '2cf884a9-0862-4174-ac6d-320ffcec723a';
create table fix_backup.bank_movement_2cf884a9_20261210_comision as
  select * from public.bank_movements where id = 'a2c90138-37ad-4b3a-bbb6-a90913134497';
create table fix_backup.bank_balances_2cf884a9_20261210_comision as
  select v.bank_account_id, v.balance, now() as captured_at
    from public.bank_account_balances v
   where v.bank_account_id in ('fe68695f-bd31-4435-878e-59c6661a27d5', 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e');
revoke all on fix_backup.bank_transfer_2cf884a9_20261210_comision from public, anon, authenticated;
revoke all on fix_backup.bank_movement_2cf884a9_20261210_comision from public, anon, authenticated;
revoke all on fix_backup.bank_balances_2cf884a9_20261210_comision from public, anon, authenticated;

select set_config('app.bank_transfer_op', 'on', true);

update public.bank_movements
   set bank_account_id = 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e',
       agency_id = (select agency_id from public.bank_accounts where id = 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e')
 where id = 'a2c90138-37ad-4b3a-bbb6-a90913134497';

update public.bank_transfers
   set fee_charged_to = 'destination',
       history = history || jsonb_build_array(jsonb_build_object(
         'action', 'fee_moved_to_destination', 'at', now(), 'user_name', 'Corrección de datos',
         'movement_id', 'a2c90138-37ad-4b3a-bbb6-a90913134497', 'fee_amount', 2.00,
         'from_account_id', 'fe68695f-bd31-4435-878e-59c6661a27d5',
         'to_account_id', 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e',
         'reason', 'Payoneer cobra la comisión en la cuenta destino: salieron 1,000 de Payoneer 2 y llegaron 998 a Payoneer 1'))
 where id = '2cf884a9-0862-4174-ac6d-320ffcec723a';

select set_config('app.bank_transfer_op', 'off', true);

commit;
