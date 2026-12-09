-- Facturas históricas (emitidas antes de usar Orbit).
-- Se aplica ANTES de scripts/record_date_range_guard.sql (que usa invoices.is_historical).
--
-- Reglas:
--  * invoices.is_historical: factura con fecha de emisión anterior al 01/01/2026 (desde 01/01/2015).
--  * Folio propio HIS-AAAA-0001 por agencia y año de emisión; no mueve el contador FAC.
--  * invoices.sat_folio: folio real del SAT, lo captura finanzas.
--  * Solo superadmin y finanzas pueden crear facturas históricas o cambiar sus fechas, folio, folio SAT o total.
--  * Los abonos de una factura histórica son abonos normales: banco, fecha 2026-2030, suman en Bancos
--    y siguen la regla normal de comisiones (solo desde el 01/12/2026).

alter table public.invoices add column if not exists is_historical boolean not null default false;
alter table public.invoices add column if not exists sat_folio text;

alter table public.invoices drop constraint if exists invoices_sat_folio_len;
alter table public.invoices add constraint invoices_sat_folio_len
  check (sat_folio is null or char_length(btrim(sat_folio)) between 1 and 60);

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

-- ----- Folio histórico propio por agencia y año -----
create table if not exists public.historical_folio_counters (
  agency_id uuid not null references public.agencies(id) on delete cascade,
  year integer not null,
  last_folio integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (agency_id, year)
);

alter table public.historical_folio_counters enable row level security;
revoke all on public.historical_folio_counters from anon, authenticated;

create or replace function public.next_historical_folio(p_agency_id uuid, p_date date)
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
    raise exception 'Solo superadmin y finanzas pueden registrar facturas históricas'
      using errcode = '42501';
  end if;
  if p_agency_id is null then
    raise exception 'next_historical_folio: agencia requerida';
  end if;
  if p_date is null or p_date < date '2015-01-01' or p_date >= date '2026-01-01' then
    raise exception 'La fecha de una factura histórica debe estar entre 01/01/2015 y 31/12/2025'
      using errcode = 'check_violation';
  end if;

  v_year := extract(year from p_date)::int;
  v_prefix := 'HIS-' || v_year || '-';

  select coalesce(max(nullif(substring(invoice_number from '(\d+)$'), '')::int), 0)
    into v_max_existing
    from public.invoices
   where agency_id = p_agency_id and invoice_number like v_prefix || '%';

  insert into public.historical_folio_counters (agency_id, year, last_folio)
  values (p_agency_id, v_year, v_max_existing + 1)
  on conflict (agency_id, year) do update
    set last_folio = greatest(public.historical_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return v_prefix || lpad(v_folio::text, 4, '0');
end;
$$;

revoke all on function public.next_historical_folio(uuid, date) from public, anon;
grant execute on function public.next_historical_folio(uuid, date) to authenticated;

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
