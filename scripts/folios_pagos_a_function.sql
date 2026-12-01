-- Folio atómico de pagos de clientes (PAG-AAAA-NNNNN).
-- Sustituye el cálculo "conteo de pagos + 1" del front, que repetía folios
-- al borrar un pago y cuando dos personas registraban pagos al mismo tiempo.
--
-- El contador es uno por año para todas las agencias: el folio no lleva la
-- agencia, así que un contador por agencia volvería a chocar
-- (hoy PAG-2026-00001 existe en A4R y en MKTnDigital).
--
-- NO toca los folios existentes. Aplicar ANTES de publicar el código que
-- llama a next_payment_folio().

begin;

create table if not exists public.payment_folio_counters (
  year integer primary key,
  last_folio integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.payment_folio_counters enable row level security;

-- Arranque: el año en curso empieza en el folio más alto que existe hoy.
insert into public.payment_folio_counters (year, last_folio)
select extract(year from now())::int,
       coalesce(max(nullif(substring(payment_number from '(\d+)$'), '')::int), 0)
from public.payments
where payment_number like 'PAG-' || extract(year from now())::int || '-%'
on conflict (year) do nothing;

create or replace function public.next_payment_folio()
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
  select coalesce(max(nullif(substring(payment_number from '(\d+)$'), '')::int), 0)
    into v_max_existing
  from public.payments
  where payment_number like 'PAG-' || v_year || '-%';

  insert into public.payment_folio_counters (year, last_folio)
  values (v_year, v_max_existing + 1)
  on conflict (year) do update
    set last_folio = greatest(public.payment_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return 'PAG-' || v_year || '-' || lpad(v_folio::text, 5, '0');
end;
$function$;

revoke all on function public.next_payment_folio() from public;
grant execute on function public.next_payment_folio() to authenticated, service_role;

-- Comprobación: debe mostrar el siguiente folio sin consumirlo.
savepoint prueba;
select public.next_payment_folio() as siguiente_folio;
rollback to savepoint prueba;

commit;

-- Reversión:
-- drop function if exists public.next_payment_folio();
-- drop table if exists public.payment_folio_counters;
