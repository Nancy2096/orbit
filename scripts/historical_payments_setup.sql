-- Abonos "Pago previo a Orbit" (abonos históricos).
-- Requiere scripts/historical_invoices_setup.sql (invoices.is_historical, historical_actor_allowed).
--
-- Reglas:
--  * payments.is_historical: abono recibido antes de usar Orbit.
--  * Solo en facturas históricas, sin cuenta bancaria (no suma en Bancos) y con fecha
--    entre 01/01/2015 y 31/12/2025, no anterior a la emisión de la factura.
--  * Solo superadmin y finanzas pueden registrarlo, modificarlo o borrarlo.
--  * Nunca genera comisión, sin importar su fecha.
--  * Reduce el saldo de la factura (recálculo normal) y queda en el historial como "Pago previo a Orbit".
--  * La marca no se puede cambiar después de guardar.

alter table public.payments add column if not exists is_historical boolean not null default false;

create index if not exists payments_historical_idx on public.payments (invoice_id) where is_historical;

-- ----- Reglas del abono histórico -----
create or replace function public.enforce_payment_historical()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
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
$$;

revoke all on function public.enforce_payment_historical() from public, anon, authenticated;

drop trigger if exists trg_01_payment_historical on public.payments;
create trigger trg_01_payment_historical before insert or update on public.payments
  for each row execute function public.enforce_payment_historical();

-- Borrar un pago previo a Orbit: solo superadmin y finanzas (los abonos normales siguen su regla actual).
create or replace function public.payments_historical_delete_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.is_historical and not public.historical_actor_allowed() then
    raise exception 'Solo superadmin y finanzas pueden borrar pagos previos a Orbit'
      using errcode = '42501';
  end if;
  return old;
end;
$$;

revoke all on function public.payments_historical_delete_guard() from public, anon, authenticated;

drop trigger if exists payments_01_historical_delete_guard on public.payments;
create trigger payments_01_historical_delete_guard before delete on public.payments
  for each row execute function public.payments_historical_delete_guard();

-- ----- Regla de fechas: excepción solo para abonos históricos -----
drop trigger if exists trg_00_date_range on public.payments;
create trigger trg_00_date_range before insert or update on public.payments
  for each row execute function public.enforce_record_date_range('@is_historical', 'payment_date');

-- ----- Comisiones: un abono histórico nunca genera comisión -----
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

  if NEW.is_historical then
    return NEW;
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

-- Candado extra: ninguna comisión (automática o manual) puede ligarse a un abono histórico.
create or replace function public.commissions_block_historical_payment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.payment_id is not null
     and (tg_op = 'INSERT' or new.payment_id is distinct from old.payment_id)
     and exists (select 1 from public.payments p where p.id = new.payment_id and p.is_historical) then
    raise exception 'Los pagos previos a Orbit no generan comisión'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke all on function public.commissions_block_historical_payment() from public, anon, authenticated;

drop trigger if exists trg_00_block_historical_payment on public.commissions;
create trigger trg_00_block_historical_payment before insert or update on public.commissions
  for each row execute function public.commissions_block_historical_payment();

-- ----- Historial: etiqueta "Pago previo a Orbit" -----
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

-- Las funciones reemplazadas solo corren como disparadores; nadie las llama directo.
revoke all on function public.trg_payment_commissions() from public, anon, authenticated;
revoke all on function public.log_finance_payment() from public, anon, authenticated;
