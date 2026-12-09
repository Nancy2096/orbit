-- Facturas históricas (previas a Orbit) y abonos "Pago previo a Orbit".
-- Se aplica ANTES de scripts/record_date_range_guard.sql (que usa estas columnas).
--
-- Reglas:
--  * invoices.is_historical: factura emitida antes del 01/01/2026. Folio propio HIS-AAAA-0001 por agencia
--    (no mueve el contador FAC) y folio real del SAT en invoices.sat_folio.
--  * payments.is_pre_orbit: abono cobrado antes del 01/01/2026, sin cuenta bancaria. Reduce el saldo de la
--    factura y queda en su historial, pero nunca suma en Bancos. Folio PAG-HIS-AAAA-0001 (no mueve PAG).
--  * Solo superadmin y finanzas pueden crear o modificar facturas históricas y pagos previos a Orbit.
--  * Ningún abono de una factura histórica ni ningún pago previo a Orbit genera comisión, sin importar su fecha.

alter table public.invoices add column if not exists is_historical boolean not null default false;
alter table public.invoices add column if not exists sat_folio text;
alter table public.payments add column if not exists is_pre_orbit boolean not null default false;

alter table public.invoices drop constraint if exists invoices_sat_folio_len;
alter table public.invoices add constraint invoices_sat_folio_len
  check (sat_folio is null or char_length(btrim(sat_folio)) between 1 and 60);

-- Un pago previo a Orbit nunca tiene cuenta bancaria (así nunca entra a bank_account_balances).
alter table public.payments drop constraint if exists payments_pre_orbit_no_bank;
alter table public.payments add constraint payments_pre_orbit_no_bank
  check (not is_pre_orbit or bank_account_id is null);

create index if not exists invoices_historical_idx on public.invoices (agency_id) where is_historical;

-- ----- Permiso: superadmin y finanzas (mismo criterio que payments_can_delete) -----
create or replace function public.finance_can_manage_historical(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.users u
    join public.roles r on r.id = u.role_id
    where u.id = p_user
      and coalesce(u.is_active, true)
      and r.name in ('superadmin', 'finanzas')
  )
$$;

revoke all on function public.finance_can_manage_historical(uuid) from public, anon;
grant execute on function public.finance_can_manage_historical(uuid) to authenticated;

-- Solo se revisa el rol cuando escribe un usuario de la app (sesión de Supabase).
-- Los scripts de servidor (postgres / service_role) no llevan sesión y pasan.
create or replace function public.historical_actor_allowed()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when coalesce(auth.role(), '') in ('authenticated', 'anon')
      then auth.uid() is not null and public.finance_can_manage_historical(auth.uid())
    else true
  end
$$;

revoke all on function public.historical_actor_allowed() from public, anon, authenticated;

-- ----- Folios históricos propios por agencia y año -----
create table if not exists public.historical_folio_counters (
  agency_id uuid not null references public.agencies(id) on delete cascade,
  kind text not null check (kind in ('invoice', 'payment')),
  year integer not null,
  last_folio integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (agency_id, kind, year)
);

alter table public.historical_folio_counters enable row level security;
revoke all on public.historical_folio_counters from anon, authenticated;

create or replace function public.next_historical_folio(p_agency_id uuid, p_kind text, p_date date)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_year integer;
  v_prefix text;
  v_max_existing integer;
  v_folio integer;
begin
  if not public.historical_actor_allowed() then
    raise exception 'Solo superadmin y finanzas pueden registrar facturas y pagos previos a Orbit'
      using errcode = '42501';
  end if;
  if p_agency_id is null then
    raise exception 'next_historical_folio: agencia requerida';
  end if;
  if p_kind not in ('invoice', 'payment') then
    raise exception 'next_historical_folio: tipo inválido %', p_kind;
  end if;
  if p_date is null or p_date < date '2015-01-01' or p_date >= date '2026-01-01' then
    raise exception 'La fecha histórica debe estar entre 01/01/2015 y 31/12/2025'
      using errcode = 'check_violation';
  end if;

  v_year := extract(year from p_date)::int;
  v_prefix := case p_kind when 'invoice' then 'HIS-' else 'PAG-HIS-' end || v_year || '-';

  if p_kind = 'invoice' then
    select coalesce(max(nullif(substring(invoice_number from '(\d+)$'), '')::int), 0)
      into v_max_existing
      from public.invoices
     where agency_id = p_agency_id and invoice_number like v_prefix || '%';
  else
    select coalesce(max(nullif(substring(payment_number from '(\d+)$'), '')::int), 0)
      into v_max_existing
      from public.payments
     where agency_id = p_agency_id and payment_number like v_prefix || '%';
  end if;

  insert into public.historical_folio_counters (agency_id, kind, year, last_folio)
  values (p_agency_id, p_kind, v_year, v_max_existing + 1)
  on conflict (agency_id, kind, year) do update
    set last_folio = greatest(public.historical_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return v_prefix || lpad(v_folio::text, 4, '0');
end;
$$;

revoke all on function public.next_historical_folio(uuid, text, date) from public, anon;
grant execute on function public.next_historical_folio(uuid, text, date) to authenticated;

-- El contador FAC ignora los folios HIS para que nunca se muevan entre sí.
create or replace function public.next_invoice_folio(p_agency_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_folio integer;
  v_max_existing integer;
begin
  -- Folio mas alto ya usado por la agencia (digitos finales del invoice_number,
  -- p.ej. 'FAC-2026-00062' -> 62). Los folios históricos HIS- tienen su propia serie.
  select coalesce(max(nullif(substring(invoice_number from '(\d+)$'), '')::int), 0)
    into v_max_existing
  from public.invoices
  where agency_id = p_agency_id
    and invoice_number not like 'HIS-%';

  insert into public.invoice_folio_counters (agency_id, last_folio)
  values (p_agency_id, greatest(1, v_max_existing + 1))
  on conflict (agency_id) do update
    set last_folio = greatest(public.invoice_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return v_folio;
end;
$$;

-- ----- Reglas de facturas históricas -----
create or replace function public.enforce_invoice_historical()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if new.is_historical is distinct from old.is_historical then
      raise exception 'No se puede cambiar si una factura es histórica; crea la factura de nuevo'
        using errcode = 'check_violation';
    end if;
    -- Recalcular saldos desde los abonos (trigger anidado) siempre está permitido.
    if pg_trigger_depth() > 1 then
      return new;
    end if;
  end if;

  if new.is_historical then
    if (tg_op = 'INSERT'
        or new.issue_date is distinct from old.issue_date
        or new.due_date is distinct from old.due_date
        or new.invoice_number is distinct from old.invoice_number
        or new.sat_folio is distinct from old.sat_folio
        or new.total_amount is distinct from old.total_amount)
       and not public.historical_actor_allowed() then
      raise exception 'Solo superadmin y finanzas pueden registrar o modificar facturas históricas'
        using errcode = '42501';
    end if;
    if new.invoice_number not like 'HIS-%' then
      raise exception 'Una factura histórica debe usar folio HIS- (se recibió %)', new.invoice_number
        using errcode = 'check_violation';
    end if;
    if new.issue_date >= date '2026-01-01' then
      raise exception 'Una factura histórica debe tener fecha de emisión anterior al 01/01/2026'
        using errcode = 'check_violation';
    end if;
  elsif new.invoice_number like 'HIS-%'
        and (tg_op = 'INSERT' or new.invoice_number is distinct from old.invoice_number) then
    raise exception 'El folio HIS- es solo para facturas históricas'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_invoice_historical() from public, anon, authenticated;

drop trigger if exists trg_01_historical on public.invoices;
create trigger trg_01_historical before insert or update on public.invoices
  for each row execute function public.enforce_invoice_historical();

-- ----- Reglas de pagos previos a Orbit -----
create or replace function public.enforce_payment_pre_orbit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv record;
begin
  if tg_op = 'UPDATE' and new.is_pre_orbit is distinct from old.is_pre_orbit then
    raise exception 'No se puede cambiar si un abono es previo a Orbit; bórralo y regístralo de nuevo'
      using errcode = 'check_violation';
  end if;

  if not new.is_pre_orbit then
    return new;
  end if;

  if (tg_op = 'INSERT'
      or new.amount is distinct from old.amount
      or new.payment_date is distinct from old.payment_date
      or new.status is distinct from old.status
      or new.invoice_id is distinct from old.invoice_id
      or new.bank_account_id is distinct from old.bank_account_id)
     and not public.historical_actor_allowed() then
    raise exception 'Solo superadmin y finanzas pueden registrar o modificar pagos previos a Orbit'
      using errcode = '42501';
  end if;

  if new.bank_account_id is not null then
    raise exception 'Un pago previo a Orbit no lleva cuenta bancaria (ya está en el saldo real de la cuenta)'
      using errcode = 'check_violation';
  end if;

  if tg_op = 'INSERT' or new.payment_date is distinct from old.payment_date
     or new.invoice_id is distinct from old.invoice_id then
    if new.payment_date >= date '2026-01-01' then
      raise exception 'Un pago previo a Orbit debe tener fecha anterior al 01/01/2026'
        using errcode = 'check_violation';
    end if;
    select is_historical, issue_date, invoice_number into v_inv
      from invoices where id = new.invoice_id;
    if not found or not v_inv.is_historical then
      raise exception 'Un pago previo a Orbit solo se registra en una factura histórica'
        using errcode = 'check_violation';
    end if;
    if new.payment_date < v_inv.issue_date then
      raise exception 'El pago (%) no puede ser anterior a la emisión de la factura % (%)',
        to_char(new.payment_date, 'DD/MM/YYYY'), v_inv.invoice_number, to_char(v_inv.issue_date, 'DD/MM/YYYY')
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_payment_pre_orbit() from public, anon, authenticated;

drop trigger if exists trg_01_pre_orbit on public.payments;
create trigger trg_01_pre_orbit before insert or update on public.payments
  for each row execute function public.enforce_payment_pre_orbit();

-- ----- Comisiones: nunca para pagos previos a Orbit ni abonos de facturas históricas -----
-- Se filtra en payment_commission_lines, que es la única fuente de líneas de sync_payment_commissions;
-- así tampoco se generan si alguien cambia la fecha del abono o se corre un backfill.
create or replace function public.payment_commission_lines(p_payment_id uuid)
returns table(staff_id uuid, account_service_id uuid, service_name text, base_amount numeric, commission_percentage numeric, commission_amount numeric)
language sql
stable
security definer
set search_path = public
as $$
  with st as (
    select * from payment_commission_settings where id
  ),
  pay as (
    select p.id, p.amount, i.id as invoice_id, i.total_amount,
           coalesce(i.account_id, p.account_id) as account_id
    from payments p
    join invoices i on i.id = p.invoice_id
    where p.id = p_payment_id
      and p.status = 'completed'
      and not p.is_pre_orbit
      and not i.is_historical
      and coalesce(i.total_amount, 0) > 0
      and coalesce(p.amount, 0) > 0
  ),
  items as (
    select ii.service_id, sum(ii.subtotal) as subtotal
    from invoice_items ii
    join pay on pay.invoice_id = ii.invoice_id
    where ii.service_id is not null
    group by ii.service_id
  ),
  -- Si la cuenta tiene el mismo servicio registrado más de una vez, se usa una
  -- sola configuración por asesora y servicio (la del servicio activo y, si
  -- empatan, la más reciente) para no pagar doble.
  cfg as (
    select distinct on (x.staff_id, asv.service_id)
      x.staff_id,
      asv.id as account_service_id,
      asv.service_id,
      x.commission_percentage,
      coalesce(nullif(asv.custom_name, ''), s.name) as service_name
    from account_service_commissions x
    join account_services asv on asv.id = x.account_service_id
    join pay on asv.account_id = pay.account_id
    left join services s on s.id = asv.service_id
    cross join st
    where x.commission_percentage > 0
      and asv.is_commissionable
      and (st.include_inactive_services or asv.is_active)
    order by x.staff_id, asv.service_id, asv.is_active desc, x.updated_at desc
  )
  select
    cfg.staff_id,
    cfg.account_service_id,
    cfg.service_name,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1), 2),
    cfg.commission_percentage,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1)
          * cfg.commission_percentage / 100, 2)
  from cfg
  join items on items.service_id = cfg.service_id
  cross join pay;
$$;

-- ----- Historial: etiqueta "Pago previo a Orbit" -----
create or replace function public.log_finance_payment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.invoice_id is null then return NEW; end if;
  insert into finance_history(entity_type, entity_id, action, description, details, user_id)
  values ('invoice', NEW.invoice_id,
    case when TG_OP = 'INSERT' then 'payment_registered' else 'payment_updated' end,
    case when NEW.is_pre_orbit then 'Pago previo a Orbit ' else 'Pago ' end
      || case when TG_OP = 'INSERT' then 'registrado' else 'modificado' end
      || ' por $' || to_char(coalesce(NEW.amount,0), 'FM999,999,999,990.00')
      || coalesce(' (' || NEW.payment_number || ')', ''),
    jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'payment_date', NEW.payment_date,
      'reference', NEW.reference_number, 'pre_orbit', NEW.is_pre_orbit), finance_history_actor());
  return NEW;
end $$;
