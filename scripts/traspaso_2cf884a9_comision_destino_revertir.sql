-- Traspaso 2cf884a9: deshace traspaso_2cf884a9_comision_destino_aplicar.sql desde el respaldo.
-- REVERTIR. Regresa la salida de comisión a Payoneer 2 y el traspaso (fee_charged_to e
-- historial) a como estaban, y borra el respaldo. Se detiene si el traspaso se anuló después.
begin;

do $$
begin
  if to_regclass('fix_backup.bank_transfer_2cf884a9_20261210_comision') is null then
    raise exception 'No hay respaldo: la corrección no se aplicó o ya se revirtió';
  end if;
  if not exists (select 1 from public.bank_transfers
                  where id = '2cf884a9-0862-4174-ac6d-320ffcec723a' and status = 'active') then
    raise exception 'El traspaso 2cf884a9 ya no está activo; no se revierte';
  end if;
  if not exists (select 1 from public.bank_movements where id = 'a2c90138-37ad-4b3a-bbb6-a90913134497') then
    raise exception 'La salida de comisión ya no existe; no se revierte';
  end if;
end
$$;

select set_config('app.bank_transfer_op', 'on', true);

update public.bank_movements m
   set bank_account_id = b.bank_account_id, agency_id = b.agency_id
  from fix_backup.bank_movement_2cf884a9_20261210_comision b
 where m.id = b.id;

update public.bank_transfers t
   set fee_charged_to = b.fee_charged_to, history = b.history
  from fix_backup.bank_transfer_2cf884a9_20261210_comision b
 where t.id = b.id;

select set_config('app.bank_transfer_op', 'off', true);

drop table fix_backup.bank_transfer_2cf884a9_20261210_comision;
drop table fix_backup.bank_movement_2cf884a9_20261210_comision;
drop table fix_backup.bank_balances_2cf884a9_20261210_comision;

commit;
