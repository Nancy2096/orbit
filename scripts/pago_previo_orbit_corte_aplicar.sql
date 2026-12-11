-- Pago previo a Orbit en facturas normales, según el saldo inicial de cada cuenta.
-- Requiere scripts/historical_payments_setup.sql.
--
-- Decisión (Tony, 10/12/2026): los bancos en Orbit empiezan con su saldo inicial; los abonos
-- con fecha hasta la fecha de ese saldo (inclusive) ya están dentro de él y no deben sumar.
--
-- Reglas nuevas:
--  * Último día "previo a Orbit" de una cuenta: su initial_balance_date, o 31/07/2026 si no tiene.
--  * Un abono previo a Orbit puede ir en una factura normal si guarda la cuenta donde entró el
--    dinero (pre_orbit_bank_account_id) y su fecha es hasta ese último día. Se permiten anticipos
--    (fecha anterior a la emisión de la factura).
--  * Sigue sin cuenta bancaria (no suma en Bancos), solo superadmin y finanzas, nunca genera comisión.
--  * Las facturas históricas conservan su regla de antes cuando el abono no trae cuenta.
--  * "Marcar como previo a Orbit" y "Revertir" solo pasan por payment_mark_pre_orbit y
--    payment_revert_pre_orbit (solo service_role), con motivo, bitácora e historial de la factura.
-- Reversión: scripts/pago_previo_orbit_corte_revertir.sql

begin;

alter table public.payments
  add column if not exists pre_orbit_bank_account_id uuid references public.bank_accounts(id),
  add column if not exists pre_orbit_marked_at timestamptz;

create index if not exists payments_pre_orbit_bank_idx
  on public.payments (pre_orbit_bank_account_id) where pre_orbit_bank_account_id is not null;

create table if not exists public.payment_pre_orbit_log (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid references public.payments(id) on delete set null,
  payment_number text,
  action text not null check (action in ('marked', 'reverted')),
  bank_account_id uuid not null,
  before_row jsonb not null,
  after_row jsonb not null,
  reason text not null,
  user_id uuid,
  user_name text,
  created_at timestamptz not null default now()
);

alter table public.payment_pre_orbit_log enable row level security;
revoke all on table public.payment_pre_orbit_log from public, anon, authenticated;
grant select, insert on table public.payment_pre_orbit_log to service_role;

-- ----- Último día que cuenta como previo a Orbit para una cuenta -----
create or replace function public.payment_pre_orbit_last_date(p_bank_account_id uuid)
returns date
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select initial_balance_date from public.bank_accounts where id = p_bank_account_id),
    date '2026-07-31'
  )
$$;

revoke all on function public.payment_pre_orbit_last_date(uuid) from public, anon, authenticated;
grant execute on function public.payment_pre_orbit_last_date(uuid) to service_role;

-- ----- Reglas del abono previo a Orbit -----
create or replace function public.enforce_payment_historical()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv_historical boolean;
  v_issue date;
  v_bank_agency uuid;
  v_last date;
  v_marking boolean := coalesce(current_setting('orbit.pre_orbit_mark', true), '') = 'on';
begin
  if tg_op = 'INSERT' and new.pre_orbit_marked_at is not null then
    raise exception 'Un abono nuevo no puede venir marcado; usa "Marcar como previo a Orbit"'
      using errcode = 'check_violation';
  end if;

  if tg_op = 'UPDATE' and not v_marking and (
       new.is_historical is distinct from old.is_historical
       or new.pre_orbit_bank_account_id is distinct from old.pre_orbit_bank_account_id
       or new.pre_orbit_marked_at is distinct from old.pre_orbit_marked_at) then
    raise exception 'Para cambiar si un abono es previo a Orbit usa "Marcar como previo a Orbit" o "Revertir"'
      using errcode = 'check_violation';
  end if;

  if not new.is_historical then
    if new.pre_orbit_bank_account_id is not null or new.pre_orbit_marked_at is not null then
      raise exception 'Solo un pago previo a Orbit guarda la cuenta original'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if tg_op = 'INSERT'
     or new.amount is distinct from old.amount
     or new.payment_date is distinct from old.payment_date
     or new.status is distinct from old.status
     or new.invoice_id is distinct from old.invoice_id
     or new.bank_account_id is distinct from old.bank_account_id
     or new.pre_orbit_bank_account_id is distinct from old.pre_orbit_bank_account_id then
    if not public.historical_actor_allowed() then
      raise exception 'Solo superadmin y finanzas pueden registrar o modificar pagos previos a Orbit'
        using errcode = '42501';
    end if;
  end if;

  if new.invoice_id is null then
    raise exception 'Un pago previo a Orbit debe estar ligado a una factura'
      using errcode = 'check_violation';
  end if;

  if new.bank_account_id is not null then
    raise exception 'Un pago previo a Orbit no lleva cuenta bancaria (no suma en Bancos)'
      using errcode = 'check_violation';
  end if;

  select is_historical, issue_date into v_inv_historical, v_issue
    from public.invoices where id = new.invoice_id;

  if new.pre_orbit_bank_account_id is not null then
    -- Con cuenta original: la fecha se valida contra el saldo inicial de esa cuenta.
    -- Solo al registrar o cuando cambian fecha, cuenta o marca, para no bloquear otras ediciones.
    if tg_op = 'INSERT'
       or new.payment_date is distinct from old.payment_date
       or new.pre_orbit_bank_account_id is distinct from old.pre_orbit_bank_account_id
       or new.is_historical is distinct from old.is_historical then
      select agency_id, coalesce(initial_balance_date, date '2026-07-31')
        into v_bank_agency, v_last
        from public.bank_accounts where id = new.pre_orbit_bank_account_id;

      if v_bank_agency is distinct from new.agency_id then
        raise exception 'La cuenta donde entró el pago debe ser de la misma agencia del abono'
          using errcode = 'check_violation';
      end if;

      if new.payment_date > v_last then
        raise exception 'Solo los pagos con fecha hasta el % (saldo inicial de la cuenta) pueden ser previos a Orbit; este es del %',
          to_char(v_last, 'DD/MM/YYYY'), to_char(new.payment_date, 'DD/MM/YYYY')
          using errcode = 'check_violation';
      end if;
    end if;
    return new;
  end if;

  if not coalesce(v_inv_historical, false) then
    raise exception 'En una factura normal, el pago previo a Orbit necesita la cuenta donde entró el dinero'
      using errcode = 'check_violation';
  end if;

  -- Factura histórica sin cuenta: regla de antes.
  if new.payment_date >= date '2026-01-01' then
    raise exception 'Un pago previo a Orbit sin cuenta debe tener fecha anterior al 01/01/2026; para pagos de 2026 elige la cuenta donde entró el dinero'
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

-- ----- Historial: marcar y revertir dejan su propia entrada -----
create or replace function public.log_finance_payment()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if NEW.invoice_id is null then return NEW; end if;
  if coalesce(current_setting('orbit.pre_orbit_mark', true), '') = 'on' then return NEW; end if;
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
      'reference', NEW.reference_number, 'is_historical', NEW.is_historical,
      'pre_orbit_bank_account_id', NEW.pre_orbit_bank_account_id), finance_history_actor());
  return NEW;
end $function$;

revoke all on function public.log_finance_payment() from public, anon, authenticated;

-- ----- Marcar / revertir (interna, sin revisión de rol: la usan las dos funciones públicas y las correcciones aprobadas) -----
create or replace function public.payment_pre_orbit_apply(
  p_payment_id uuid,
  p_mark boolean,
  p_reason text,
  p_user_id uuid,
  p_user_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  p public.payments%rowtype;
  v_after public.payments%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_bank_id uuid;
  v_bank_label text;
  v_last date;
  v_actor uuid;
begin
  if length(v_reason) < 5 then
    raise exception 'Escribe el motivo (mínimo 5 caracteres)' using errcode = 'check_violation';
  end if;
  if length(v_reason) > 1000 then
    raise exception 'El motivo admite máximo 1000 caracteres' using errcode = 'check_violation';
  end if;

  select * into p from public.payments where id = p_payment_id for update;
  if not found then
    raise exception 'No existe el abono' using errcode = 'no_data_found';
  end if;

  if p_mark then
    if p.is_historical then
      raise exception 'El abono % ya es previo a Orbit', coalesce(p.payment_number, '') using errcode = 'check_violation';
    end if;
    if p.bank_account_id is null then
      raise exception 'El abono % no tiene cuenta bancaria; no suma en ningún banco', coalesce(p.payment_number, '')
        using errcode = 'check_violation';
    end if;
    if coalesce(p.status, '') <> 'completed' then
      raise exception 'Solo se pueden marcar abonos completados' using errcode = 'check_violation';
    end if;
    if p.invoice_id is null then
      raise exception 'El abono debe estar ligado a una factura' using errcode = 'check_violation';
    end if;
    v_bank_id := p.bank_account_id;
  else
    if not p.is_historical or p.pre_orbit_marked_at is null or p.pre_orbit_bank_account_id is null then
      raise exception 'Solo se pueden revertir abonos marcados con "Marcar como previo a Orbit"'
        using errcode = 'check_violation';
    end if;
    v_bank_id := p.pre_orbit_bank_account_id;
  end if;

  select coalesce(initial_balance_date, date '2026-07-31'),
         bank_name || coalesce(' ****' || right(account_number, 4), '')
    into v_last, v_bank_label
    from public.bank_accounts where id = v_bank_id;

  if p_mark then
    if p.payment_date > v_last then
      raise exception 'Solo los abonos con fecha hasta el % (saldo inicial de %) pueden ser previos a Orbit; este es del %',
        to_char(v_last, 'DD/MM/YYYY'), v_bank_label, to_char(p.payment_date, 'DD/MM/YYYY')
        using errcode = 'check_violation';
    end if;
    if exists (select 1 from public.commissions where payment_id = p.id) then
      raise exception 'El abono % tiene comisiones ligadas; revísalas antes de marcarlo', coalesce(p.payment_number, '')
        using errcode = 'check_violation';
    end if;
  end if;

  perform set_config('orbit.pre_orbit_mark', 'on', true);
  if p_mark then
    update public.payments
       set is_historical = true,
           pre_orbit_bank_account_id = v_bank_id,
           pre_orbit_marked_at = now(),
           bank_account_id = null,
           updated_at = now()
     where id = p.id
     returning * into v_after;
  else
    update public.payments
       set is_historical = false,
           bank_account_id = v_bank_id,
           pre_orbit_bank_account_id = null,
           pre_orbit_marked_at = null,
           updated_at = now()
     where id = p.id
     returning * into v_after;
  end if;
  perform set_config('orbit.pre_orbit_mark', 'off', true);

  insert into public.payment_pre_orbit_log
    (payment_id, payment_number, action, bank_account_id, before_row, after_row, reason, user_id, user_name)
  values
    (p.id, p.payment_number, case when p_mark then 'marked' else 'reverted' end, v_bank_id,
     to_jsonb(p), to_jsonb(v_after), v_reason, p_user_id, p_user_name);

  select id into v_actor from public.users where id = p_user_id;

  insert into public.finance_history (entity_type, entity_id, action, description, details, user_id)
  values ('invoice', p.invoice_id,
    case when p_mark then 'payment_marked_pre_orbit' else 'payment_pre_orbit_reverted' end,
    'Pago ' || coalesce(p.payment_number, '') || ' por $' || to_char(p.amount, 'FM999,999,999,990.00')
      || case when p_mark
           then ' marcado como previo a Orbit: deja de sumar en ' || coalesce(v_bank_label, 'su cuenta')
           else ' ya no es previo a Orbit: vuelve a sumar en ' || coalesce(v_bank_label, 'su cuenta')
         end
      || '. Motivo: ' || v_reason,
    jsonb_build_object('payment_id', p.id, 'payment_number', p.payment_number, 'amount', p.amount,
      'payment_date', p.payment_date, 'bank_account_id', v_bank_id, 'reason', v_reason,
      'user_name', p_user_name),
    v_actor);

  return jsonb_build_object(
    'payment_id', p.id,
    'payment_number', p.payment_number,
    'is_historical', v_after.is_historical,
    'bank_account_id', v_after.bank_account_id,
    'pre_orbit_bank_account_id', v_after.pre_orbit_bank_account_id,
    'amount', p.amount,
    'bank_label', v_bank_label
  );
end;
$$;

revoke all on function public.payment_pre_orbit_apply(uuid, boolean, text, uuid, text) from public, anon, authenticated, service_role;

create or replace function public.payment_mark_pre_orbit(
  p_payment_id uuid,
  p_reason text,
  p_user_id uuid,
  p_user_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_user_id is null or not public.finance_can_manage_historical(p_user_id) then
    raise exception 'Solo superadmin y finanzas pueden marcar pagos como previos a Orbit' using errcode = '42501';
  end if;
  return public.payment_pre_orbit_apply(p_payment_id, true, p_reason, p_user_id, p_user_name);
end;
$$;

create or replace function public.payment_revert_pre_orbit(
  p_payment_id uuid,
  p_reason text,
  p_user_id uuid,
  p_user_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_user_id is null or not public.finance_can_manage_historical(p_user_id) then
    raise exception 'Solo superadmin y finanzas pueden revertir pagos previos a Orbit' using errcode = '42501';
  end if;
  return public.payment_pre_orbit_apply(p_payment_id, false, p_reason, p_user_id, p_user_name);
end;
$$;

revoke all on function public.payment_mark_pre_orbit(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.payment_revert_pre_orbit(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.payment_mark_pre_orbit(uuid, text, uuid, text) to service_role;
grant execute on function public.payment_revert_pre_orbit(uuid, text, uuid, text) to service_role;

commit;
