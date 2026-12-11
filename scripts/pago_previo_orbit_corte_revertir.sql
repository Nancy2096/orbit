-- Revierte scripts/pago_previo_orbit_corte_aplicar.sql y deja las reglas como estaban el 10/12/2026.
-- Se detiene si algún abono usa la regla nueva: primero revierte esos abonos
-- (por ejemplo con scripts/pago_previo_orbit_nmw_revertir.sql).

begin;

do $$
begin
  if exists (
    select 1 from public.payments
     where pre_orbit_bank_account_id is not null or pre_orbit_marked_at is not null
  ) then
    raise exception 'Hay abonos previos a Orbit con cuenta original; reviértelos antes de quitar la regla';
  end if;
end $$;

drop function if exists public.payment_mark_pre_orbit(uuid, text, uuid, text);
drop function if exists public.payment_revert_pre_orbit(uuid, text, uuid, text);
drop function if exists public.payment_pre_orbit_apply(uuid, boolean, text, uuid, text);

create or replace function public.enforce_payment_historical()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_inv_historical boolean;
  v_issue date;
begin
  if tg_op = 'UPDATE' and new.is_historical is distinct from old.is_historical then
    raise exception 'No se puede cambiar si un abono es previo a Orbit; bórralo y regístralo de nuevo'
      using errcode = 'check_violation';
  end if;

  if not new.is_historical then
    return new;
  end if;

  if tg_op = 'INSERT'
     or new.amount is distinct from old.amount
     or new.payment_date is distinct from old.payment_date
     or new.status is distinct from old.status
     or new.invoice_id is distinct from old.invoice_id
     or new.bank_account_id is distinct from old.bank_account_id then
    if not public.historical_actor_allowed() then
      raise exception 'Solo superadmin y finanzas pueden registrar o modificar pagos previos a Orbit'
        using errcode = '42501';
    end if;
  end if;

  if new.invoice_id is null then
    raise exception 'Un pago previo a Orbit debe estar ligado a una factura histórica'
      using errcode = 'check_violation';
  end if;

  select is_historical, issue_date into v_inv_historical, v_issue
    from public.invoices where id = new.invoice_id;

  if not coalesce(v_inv_historical, false) then
    raise exception 'El pago previo a Orbit solo se permite en facturas históricas'
      using errcode = 'check_violation';
  end if;

  if new.bank_account_id is not null then
    raise exception 'Un pago previo a Orbit no lleva cuenta bancaria (no suma en Bancos)'
      using errcode = 'check_violation';
  end if;

  if new.payment_date >= date '2026-01-01' then
    raise exception 'Un pago previo a Orbit debe tener fecha anterior al 01/01/2026; los pagos de 2026 en adelante se registran como abono normal'
      using errcode = 'check_violation';
  end if;

  if v_issue is not null and new.payment_date < v_issue then
    raise exception 'La fecha del pago (%) no puede ser anterior a la emisión de la factura (%)',
      to_char(new.payment_date, 'DD/MM/YYYY'), to_char(v_issue, 'DD/MM/YYYY')
      using errcode = 'check_violation';
  end if;

  return new;
end;
$function$;

revoke all on function public.enforce_payment_historical() from public, anon, authenticated;

create or replace function public.log_finance_payment()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if NEW.invoice_id is null then return NEW; end if;
  insert into finance_history(entity_type, entity_id, action, description, details, user_id)
  values ('invoice', NEW.invoice_id,
    case when TG_OP = 'INSERT' then 'payment_registered' else 'payment_updated' end,
    case when NEW.is_historical
      then case when TG_OP = 'INSERT' then 'Pago previo a Orbit registrado' else 'Pago previo a Orbit modificado' end
      else case when TG_OP = 'INSERT' then 'Pago registrado' else 'Pago modificado' end
    end
      || ' por $' || to_char(coalesce(NEW.amount,0), 'FM999,999,999,990.00')
      || coalesce(' (' || NEW.payment_number || ')', ''),
    jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'payment_date', NEW.payment_date,
      'reference', NEW.reference_number, 'is_historical', NEW.is_historical), finance_history_actor());
  return NEW;
end $function$;

revoke all on function public.log_finance_payment() from public, anon, authenticated;

drop function if exists public.payment_pre_orbit_last_date(uuid);

-- La bitácora se conserva como respaldo en fix_backup antes de quitarla.
create table if not exists fix_backup.payment_pre_orbit_log_revertido as
  select * from public.payment_pre_orbit_log;
revoke all on table fix_backup.payment_pre_orbit_log_revertido from public, anon, authenticated;
drop table if exists public.payment_pre_orbit_log;

drop index if exists public.payments_pre_orbit_bank_idx;
alter table public.payments
  drop column if exists pre_orbit_marked_at,
  drop column if exists pre_orbit_bank_account_id;

commit;
