-- Revierte scripts/historical_payments_setup.sql y deja payments como estaba.
-- Se detiene si ya existen pagos previos a Orbit: hay que borrarlos primero (el saldo de su factura se recalcula solo).

do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'payments' and column_name = 'is_historical')
     and exists (select 1 from public.payments where is_historical) then
    raise exception 'Hay pagos previos a Orbit registrados; bórralos antes de revertir';
  end if;
end $$;

drop trigger if exists trg_01_payment_historical on public.payments;
drop trigger if exists payments_01_historical_delete_guard on public.payments;
drop trigger if exists trg_00_block_historical_payment on public.commissions;
drop function if exists public.enforce_payment_historical();
drop function if exists public.payments_historical_delete_guard();
drop function if exists public.commissions_block_historical_payment();

drop trigger if exists trg_00_date_range on public.payments;
create trigger trg_00_date_range before insert or update on public.payments
  for each row execute function public.enforce_record_date_range('payment_date');

create or replace function public.trg_payment_commissions()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  st payment_commission_settings%rowtype;
  c record;
begin
  if TG_OP = 'DELETE' then
    -- La FK commissions.payment_id no permitiría borrar el pago: se desliga
    -- conservando el folio de origen en source_payment_number.
    for c in select * from commissions where payment_id = OLD.id loop
      if c.auto_generated and c.status in ('pending', 'approved') then
        update commissions
           set status = 'cancelled', payment_id = null,
               source_payment_number = coalesce(source_payment_number, OLD.payment_number),
               rejection_reason = 'Pago ' || coalesce(OLD.payment_number, '') || ' eliminado',
               updated_at = now()
         where id = c.id;
        perform log_payment_commission(OLD.invoice_id, 'commission_cancelled',
          'Comisión cancelada por pago eliminado: ' || coalesce(c.description, ''),
          jsonb_build_object('commission_id', c.id, 'payment_id', OLD.id,
            'payment_number', OLD.payment_number, 'amount', c.commission_amount));
      else
        update commissions
           set payment_id = null,
               source_payment_number = coalesce(source_payment_number, OLD.payment_number),
               notes = case when c.status = 'paid'
                 then coalesce(notes || E'\n', '') || to_char(now(), 'YYYY-MM-DD')
                      || ': el pago de origen ' || coalesce(OLD.payment_number, '')
                      || ' se eliminó después de pagarse; pendiente de ajuste por -'
                      || to_char(c.commission_amount, 'FM999,999,990.00')
                 else notes end,
               updated_at = now()
         where id = c.id;
        if c.status = 'paid' then
          perform log_payment_commission(OLD.invoice_id, 'commission_needs_adjustment',
            'Comisión ya pagada cuyo pago se eliminó: ' || coalesce(c.description, ''),
            jsonb_build_object('commission_id', c.id, 'payment_id', OLD.id,
              'payment_number', OLD.payment_number, 'paid', c.commission_amount,
              'difference', -c.commission_amount));
        end if;
      end if;
    end loop;
    return OLD;
  end if;

  select * into st from payment_commission_settings where id;
  if NEW.payment_date < st.auto_start_date
     and not exists (select 1 from commissions where payment_id = NEW.id and auto_generated) then
    return NEW;
  end if;

  perform sync_payment_commissions(NEW.id);
  return NEW;
end;
$function$;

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
    case when TG_OP = 'INSERT' then 'Pago registrado' else 'Pago modificado' end
      || ' por $' || to_char(coalesce(NEW.amount,0), 'FM999,999,999,990.00')
      || coalesce(' (' || NEW.payment_number || ')', ''),
    jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'payment_date', NEW.payment_date,
      'reference', NEW.reference_number), finance_history_actor());
  return NEW;
end $function$;

drop index if exists public.payments_historical_idx;
alter table public.payments drop column if exists is_historical;
