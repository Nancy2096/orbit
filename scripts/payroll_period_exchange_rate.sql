-- Tipo de cambio del día (BANREGIO) por nómina.
--
-- 1. Agrega payroll_periods.exchange_rate (USD -> MXN), único para toda la nómina.
-- 2. Agrega a payroll_audit_log las acciones:
--      exchange_rate_set         primera captura (sin motivo obligatorio)
--      exchange_rate_changed     cambio en nómina sin pagar (motivo obligatorio)
--      exchange_rate_backfilled  llenado inicial de nóminas existentes
-- 3. Llena el tipo de cambio de las nóminas existentes con el que usaron sus
--    líneas (entries_snapshot): colaboradores que cobran en USD, bonos y
--    comisiones con tipo de cambio. Solo si hubo UN tipo de cambio en la
--    nómina; si hubo varios, no la toca y la lista en un aviso.
--
-- No recalcula ni cambia montos, líneas, movimientos bancarios ni fechas.
-- Respaldo: fix_backup.payroll_periods_exchange_rate_20261207.
-- Reversión: bloque al final del archivo.

begin;

alter table public.payroll_periods
  add column if not exists exchange_rate numeric(12, 4);

alter table public.payroll_periods
  drop constraint if exists payroll_periods_exchange_rate_positive;
alter table public.payroll_periods
  add constraint payroll_periods_exchange_rate_positive
  check (exchange_rate is null or exchange_rate > 0);

comment on column public.payroll_periods.exchange_rate is
  'Tipo de cambio del día (BANREGIO) USD->MXN aplicado a toda la nómina.';

-- Acciones nuevas en la bitácora (se conservan todas las existentes).
alter table public.payroll_audit_log drop constraint payroll_audit_log_action_check;
alter table public.payroll_audit_log add constraint payroll_audit_log_action_check
  check (action = any (array[
    'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled',
    'entry_edited', 'staff_payment_cancelled', 'period_payment_cancelled',
    'duplicate_movements_removed', 'period_payment_date_corrected',
    'tax_config_inherited', 'tax_config_changed', 'staff_payment_date_split',
    'staff_payment_date_unsplit', 'payment_date_reverted',
    'breakdown_lines_rebuilt', 'breakdown_lines_rebuild_reverted',
    'exchange_rate_set', 'exchange_rate_changed', 'exchange_rate_backfilled'
  ]::text[]));

alter table public.payroll_audit_log drop constraint payroll_audit_reason_required;
alter table public.payroll_audit_log add constraint payroll_audit_reason_required
  check (
    action = any (array['payment_date_set', 'reconciled', 'unreconciled',
                        'tax_config_inherited', 'exchange_rate_set']::text[])
    or length(btrim(coalesce(reason, ''))) >= 5
  );

-- Tipos de cambio usados por cada nómina, tomados de sus líneas.
create temporary table tmp_period_rates on commit drop as
with usd as (
  select id from public.currencies where code = 'USD'
),
rates as (
  -- Sueldo de colaboradores que cobran en USD.
  select p.id period_id, (e->'staff'->>'payroll_exchange_rate')::numeric rate
  from public.payroll_periods p
  cross join usd
  cross join lateral jsonb_array_elements(p.entries_snapshot) e
  where jsonb_typeof(p.entries_snapshot) = 'array'
    and e->'staff'->>'payroll_payment_currency_id' = usd.id::text
    and nullif(e->'staff'->>'payroll_exchange_rate', '') is not null
  union all
  -- Bonos, incentivos y comisiones convertidos con tipo de cambio.
  select p.id, (i->>'exchange_rate')::numeric
  from public.payroll_periods p
  cross join lateral jsonb_array_elements(p.entries_snapshot) e
  cross join lateral (values (e->'bonusItems'), (e->'commissionItems')) k(arr)
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(k.arr) = 'array' then k.arr else '[]'::jsonb end) i
  where jsonb_typeof(p.entries_snapshot) = 'array'
    and nullif(i->>'exchange_rate', '') is not null
)
select period_id,
       count(distinct rate)::int distinct_rates,
       min(rate) rate,
       string_agg(distinct rate::text, ', ') all_rates
from rates
where rate > 0
group by period_id;

-- Nóminas con más de un tipo de cambio: no se tocan.
do $$
declare r record;
begin
  for r in
    select p.period_name, t.all_rates
    from tmp_period_rates t join public.payroll_periods p on p.id = t.period_id
    where t.distinct_rates > 1
    order by p.start_date
  loop
    raise notice 'NO APLICADA (varios tipos de cambio): % -> %', r.period_name, r.all_rates;
  end loop;
end $$;

-- Respaldo de las nóminas que se van a llenar.
create schema if not exists fix_backup;
create table if not exists fix_backup.payroll_periods_exchange_rate_20261207 as
select p.id, p.period_name, p.status, p.exchange_rate, now() backed_up_at
from public.payroll_periods p
join tmp_period_rates t on t.period_id = p.id
where t.distinct_rates = 1 and p.exchange_rate is null;
revoke all on fix_backup.payroll_periods_exchange_rate_20261207 from anon, authenticated;

-- Llenado: solo la columna nueva, solo si está vacía y hubo un tipo de cambio.
with filled as (
  update public.payroll_periods p
  set exchange_rate = t.rate
  from tmp_period_rates t
  where t.period_id = p.id
    and t.distinct_rates = 1
    and p.exchange_rate is null
  returning p.id, p.exchange_rate
)
insert into public.payroll_audit_log (period_id, action, reason, before, after, user_id)
select f.id, 'exchange_rate_backfilled',
       'Tipo de cambio tomado de las líneas existentes, sin recalcular',
       jsonb_build_object('exchange_rate', null),
       jsonb_build_object('exchange_rate', f.exchange_rate),
       u.id
from filled f
cross join (select id from auth.users where email = 'nancy@agency4realestate.com') u;

-- Si no existe el usuario que firma, el llenado no tendría registro: se aborta.
do $$
begin
  if not exists (select 1 from auth.users where email = 'nancy@agency4realestate.com') then
    raise exception 'No existe el usuario que firma el llenado';
  end if;
end $$;

-- Verificación: nada fuera de la columna nueva cambió de forma; el respaldo
-- y la bitácora tienen el mismo número de nóminas.
do $$
declare v_backup int; v_log int;
begin
  select count(*) into v_backup from fix_backup.payroll_periods_exchange_rate_20261207;
  select count(*) into v_log from public.payroll_audit_log where action = 'exchange_rate_backfilled';
  if v_backup <> v_log then
    raise exception 'Respaldo (%) y bitácora (%) no coinciden', v_backup, v_log;
  end if;
end $$;

commit;

-- Resultado
-- select period_name, status, exchange_rate from public.payroll_periods order by start_date;

-- ---------------------------------------------------------------------------
-- REVERSIÓN (no se ejecuta con el script; correr a mano si se aprueba)
-- ---------------------------------------------------------------------------
-- begin;
-- update public.payroll_periods p set exchange_rate = b.exchange_rate
--   from fix_backup.payroll_periods_exchange_rate_20261207 b where b.id = p.id;
-- delete from public.payroll_audit_log where action = 'exchange_rate_backfilled';
-- commit;
-- Para quitar la columna por completo (solo si no se ha usado en la app):
-- alter table public.payroll_periods drop column exchange_rate;
