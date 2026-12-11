-- Corrección: PAG-2026-00017 de MKTnDigital (18/08/2026, USD 1,083.61, FAC-2026-00152)
-- se registró sin cuenta. Finanzas confirma que entró a Lead Bank DolarApp ****5285 (MKTnDigital).
-- Guarda respaldo, asigna la cuenta y deja una entrada en el historial de la factura.
-- Reversión: pag17_mkt_banco_dolarapp_revertir.sql
begin;

create schema if not exists fix_backup;

do $$
declare
  v_ok int;
begin
  if to_regclass('fix_backup.payment_pag17_mkt_bank_20261210') is not null then
    raise exception 'Esta corrección ya se aplicó (existe el respaldo fix_backup.payment_pag17_mkt_bank_20261210)';
  end if;

  select count(*) into v_ok
    from public.payments p
    join public.invoices i on i.id = p.invoice_id
    join public.bank_accounts b on b.id = '8c6b73a6-173e-4713-b809-b8a6d163bc64'
   where p.id = 'f6f38e84-881b-45fa-802d-1accacd770c8'
     and p.payment_number = 'PAG-2026-00017'
     and p.payment_date = date '2026-08-18'
     and p.amount = 1083.61
     and p.status = 'completed'
     and not p.is_historical
     and p.bank_account_id is null
     and i.invoice_number = 'FAC-2026-00152'
     and b.agency_id = i.agency_id
     and b.currency_id = p.currency_id
     and b.is_active;

  if v_ok <> 1 then
    raise exception 'PAG-2026-00017 de MKTnDigital ya no está como se revisó (sin cuenta, 18/08/2026, 1,083.61 USD); no se cambió nada';
  end if;
end $$;

create table fix_backup.payment_pag17_mkt_bank_20261210 as
  select p.*, now() as backed_up_at
    from public.payments p
   where p.id = 'f6f38e84-881b-45fa-802d-1accacd770c8';

create table fix_backup.bank_balance_pag17_mkt_bank_20261210 as
  select b.id as bank_account_id, b.bank_name, b.agency_id, b.initial_balance, b.initial_balance_date,
         (select coalesce(sum(p.amount), 0) from public.payments p
           where p.bank_account_id = b.id and p.status = 'completed') as payments_total,
         now() as backed_up_at
    from public.bank_accounts b
   where b.id = '8c6b73a6-173e-4713-b809-b8a6d163bc64';

revoke all on table fix_backup.payment_pag17_mkt_bank_20261210 from public, anon, authenticated;
revoke all on table fix_backup.bank_balance_pag17_mkt_bank_20261210 from public, anon, authenticated;

-- Evita la entrada genérica "Pago modificado"; abajo se escribe una entrada específica.
select set_config('orbit.pre_orbit_mark', 'on', true);

update public.payments
   set bank_account_id = '8c6b73a6-173e-4713-b809-b8a6d163bc64',
       updated_at = now()
 where id = 'f6f38e84-881b-45fa-802d-1accacd770c8';

select set_config('orbit.pre_orbit_mark', '', true);

insert into public.finance_history (entity_type, entity_id, action, description, details, user_id)
select 'invoice', p.invoice_id, 'payment_bank_assigned',
       'Pago PAG-2026-00017 por $1,083.61: se asignó la cuenta Lead Bank DolarApp ****5285 (estaba sin cuenta). Finanzas confirma que el dinero entró ahí.',
       jsonb_build_object('payment_id', p.id, 'amount', p.amount, 'payment_date', p.payment_date,
                          'bank_account_id_before', null, 'bank_account_id_after', p.bank_account_id,
                          'source', 'Corrección aprobada (v0)'),
       null
  from public.payments p
 where p.id = 'f6f38e84-881b-45fa-802d-1accacd770c8';

commit;
