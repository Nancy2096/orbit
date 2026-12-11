-- Revierte pag17_mkt_banco_dolarapp_aplicar.sql: PAG-2026-00017 de MKTnDigital vuelve a quedar sin cuenta.
begin;

do $$
declare
  v_ok int;
begin
  if to_regclass('fix_backup.payment_pag17_mkt_bank_20261210') is null then
    raise exception 'No hay respaldo de la corrección de PAG-2026-00017; no hay nada que revertir';
  end if;

  select count(*) into v_ok
    from public.payments p
   where p.id = 'f6f38e84-881b-45fa-802d-1accacd770c8'
     and p.bank_account_id = '8c6b73a6-173e-4713-b809-b8a6d163bc64'
     and not p.is_historical;

  if v_ok <> 1 then
    raise exception 'PAG-2026-00017 ya no está en Lead Bank DolarApp ****5285; alguien lo cambió después de la corrección. No se revirtió nada';
  end if;
end $$;

select set_config('orbit.pre_orbit_mark', 'on', true);

update public.payments p
   set bank_account_id = b.bank_account_id,
       updated_at = now()
  from fix_backup.payment_pag17_mkt_bank_20261210 b
 where p.id = b.id;

select set_config('orbit.pre_orbit_mark', '', true);

insert into public.finance_history (entity_type, entity_id, action, description, details, user_id)
select 'invoice', p.invoice_id, 'payment_bank_assignment_reverted',
       'Pago PAG-2026-00017 por $1,083.61: se revirtió la asignación a Lead Bank DolarApp ****5285; vuelve a quedar sin cuenta.',
       jsonb_build_object('payment_id', p.id, 'amount', p.amount, 'source', 'Reversión (v0)'),
       null
  from public.payments p
 where p.id = 'f6f38e84-881b-45fa-802d-1accacd770c8';

drop table fix_backup.payment_pag17_mkt_bank_20261210;
drop table fix_backup.bank_balance_pag17_mkt_bank_20261210;

commit;
