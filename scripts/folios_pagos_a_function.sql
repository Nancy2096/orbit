-- Paso a) Folio atómico de pagos de clientes (PAG-AAAA-NNNNN), uno por agencia y año.
-- Mismo patrón que next_invoice_folio / next_expense_folio / next_third_party_folio.
-- Sustituye el cálculo "conteo de pagos + 1" del front, que repetía folios
-- al borrar un pago y cuando dos personas registraban pagos al mismo tiempo.
--
-- El folio es único por agencia: PAG-2026-00001 puede existir en A4R y en MKTnDigital.
-- NO toca los folios existentes. Aplicar ANTES de publicar el código que
-- llama a next_payment_folio(p_agency_id).

begin;

create table if not exists public.payment_folio_counters (
  agency_id uuid not null references public.agencies(id) on delete cascade,
  year integer not null,
  last_folio integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (agency_id, year)
);

alter table public.payment_folio_counters enable row level security;

-- Arranque: cada agencia empieza en su folio más alto del año en curso.
insert into public.payment_folio_counters (agency_id, year, last_folio)
select a.id,
       extract(year from (now() at time zone 'America/Mexico_City'))::int,
       coalesce((
         select max(nullif(substring(p.payment_number from '(\d+)$'), '')::int)
         from public.payments p
         where p.agency_id = a.id
           and p.payment_number like 'PAG-' || extract(year from (now() at time zone 'America/Mexico_City'))::int || '-%'
       ), 0)
from public.agencies a
on conflict (agency_id, year) do nothing;

create or replace function public.next_payment_folio(p_agency_id uuid)
returns text
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_year integer := extract(year from (now() at time zone 'America/Mexico_City'))::int;
  v_max_existing integer;
  v_folio integer;
begin
  if p_agency_id is null then
    raise exception 'next_payment_folio: agencia requerida';
  end if;

  select coalesce(max(nullif(substring(payment_number from '(\d+)$'), '')::int), 0)
    into v_max_existing
  from public.payments
  where agency_id = p_agency_id
    and payment_number like 'PAG-' || v_year || '-%';

  insert into public.payment_folio_counters (agency_id, year, last_folio)
  values (p_agency_id, v_year, v_max_existing + 1)
  on conflict (agency_id, year) do update
    set last_folio = greatest(public.payment_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return 'PAG-' || v_year || '-' || lpad(v_folio::text, 5, '0');
end;
$function$;

revoke all on function public.next_payment_folio(uuid) from public;
grant execute on function public.next_payment_folio(uuid) to authenticated, service_role;

-- Comprobación: siguiente folio de cada agencia sin consumirlo.
-- Esperado hoy: A4R -> PAG-2026-00089, MKTnDigital -> PAG-2026-00002.
savepoint prueba;
select a.name as agencia, public.next_payment_folio(a.id) as siguiente_folio
from public.agencies a
order by a.name;
rollback to savepoint prueba;

commit;

-- Reversión:
-- drop function if exists public.next_payment_folio(uuid);
-- drop table if exists public.payment_folio_counters;
