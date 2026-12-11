-- Nóminas pagadas: pasar 10 pagos en USD de Payoneer 1 a Payoneer 2 (A4R), con su fecha real.
-- 2/3 APLICAR. Ejecutar solo con la aprobación de Nancy, después de revisar la vista previa.
-- Una sola transacción: si cualquier validación falla, no se guarda nada. No cambia montos.
--
-- 2nda Quincena Octubre y 1ra Quincena Noviembre (esquema anterior): el movimiento consolidado
-- de Payoneer 1 se reemplaza por un movimiento por colaborador en Payoneer 2.
-- 2da Quincena Noviembre (un movimiento por colaborador): cada movimiento pasa a Payoneer 2
-- y su fecha (y la fecha real del pago del colaborador) cambia de 01/12 a 30/11.

begin;

create temp table _plan (
  period_id uuid not null,
  staff_id uuid not null,
  staff_name text not null,
  amount numeric(14,2) not null,
  new_date date not null,
  old_movement_id uuid not null,
  staff_payment_id uuid,
  primary key (period_id, staff_id)
) on commit drop;

insert into _plan values
  -- 2nda Quincena Octubre 2026: consolidado 13282fec (1,220.51)
  ('a2227b44-3c92-40d3-a81d-b575ba594c07', '11bea4a8-0735-4c4e-86a7-5a95581cf95d', 'Juan Manuel Gerardo Fagalde', 358.97, '2026-10-30', '13282fec-dbd7-4f85-a855-f4aa8b6cd94a', null),
  ('a2227b44-3c92-40d3-a81d-b575ba594c07', '46241e83-18fd-4961-b335-89957d9d20c3', 'Nicolas Basconcello',         188.46, '2026-10-30', '13282fec-dbd7-4f85-a855-f4aa8b6cd94a', null),
  ('a2227b44-3c92-40d3-a81d-b575ba594c07', '3573f8cb-ca31-4f2c-a561-2845e4acd0b1', 'Román Gonzalez',              188.46, '2026-10-30', '13282fec-dbd7-4f85-a855-f4aa8b6cd94a', null),
  ('a2227b44-3c92-40d3-a81d-b575ba594c07', '8e68d28e-798b-4669-8d66-cec6d5254b04', 'Agata Pedrosa',               484.62, '2026-11-02', '13282fec-dbd7-4f85-a855-f4aa8b6cd94a', null),
  -- 1ra Quincena Noviembre 2026: consolidado f1cf0498 (698.10)
  ('8fa6ff1d-1eb0-43fb-824a-59b97f03f205', '46241e83-18fd-4961-b335-89957d9d20c3', 'Nicolas Basconcello',         192.41, '2026-11-13', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c', null),
  ('8fa6ff1d-1eb0-43fb-824a-59b97f03f205', '3573f8cb-ca31-4f2c-a561-2845e4acd0b1', 'Román Gonzalez',              192.41, '2026-11-13', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c', null),
  ('8fa6ff1d-1eb0-43fb-824a-59b97f03f205', '11bea4a8-0735-4c4e-86a7-5a95581cf95d', 'Juan Manuel Gerardo Fagalde', 313.28, '2026-11-17', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c', null),
  -- 2da Quincena Noviembre 2026: ya es un movimiento por colaborador (1,320.19)
  ('308dee8d-08e3-470e-b5a6-462ef97edd1f', '8e68d28e-798b-4669-8d66-cec6d5254b04', 'Agata Pedrosa',               958.13, '2026-11-30', '675d7068-977c-41ed-82da-50cfc31f0c9d', 'ec239ee9-c433-4064-adfe-d40af6bd2beb'),
  ('308dee8d-08e3-470e-b5a6-462ef97edd1f', '46241e83-18fd-4961-b335-89957d9d20c3', 'Nicolas Basconcello',         181.03, '2026-11-30', '10246c0b-c3be-4db2-ae69-2cebb1084312', '8108554a-6761-41d1-be09-251121e3bce3'),
  ('308dee8d-08e3-470e-b5a6-462ef97edd1f', '3573f8cb-ca31-4f2c-a561-2845e4acd0b1', 'Román Gonzalez',              181.03, '2026-11-30', 'dda7531d-0129-4ae5-99ce-90cda2bbc911', '98a2e790-6fe2-43ef-8c4a-8cd9f2e744df');

lock table public.bank_movements in share row exclusive mode;
lock table public.payroll_staff_payments in share row exclusive mode;

-- Desglose por nómina y colaborador (todas las cuentas) antes del cambio, para compararlo al final.
create temp table _desglose_antes on commit drop as
select x.period_id, x.staff_id, sum(x.amount) as amount, count(*) as lineas
from (
  select m.source_id as period_id, (i->>'staff_id')::uuid as staff_id, (i->>'amount')::numeric as amount
  from public.bank_movements m, jsonb_array_elements(m.breakdown->'items') i
  where m.source_type = 'payroll_period' and m.staff_id is null and m.category = 'nomina'
    and m.source_id in (select period_id from _plan)
  union all
  select m.source_id, m.staff_id, m.amount
  from public.bank_movements m
  where m.source_type = 'payroll_period' and m.staff_id is not null and m.category = 'nomina'
    and m.source_id in (select period_id from _plan)
  union all
  select p.period_id, m.staff_id, m.amount
  from public.bank_movements m
  join public.payroll_staff_payments p on p.id = m.source_id
  where m.source_type = 'payroll_staff_payment' and m.category = 'nomina'
    and p.period_id in (select period_id from _plan)
) x
group by 1, 2;

do $$
declare
  n int;
begin
  if not exists (
    select 1
    from public.bank_accounts f
    join public.bank_accounts t on t.id = 'fe68695f-bd31-4435-878e-59c6661a27d5'
    where f.id = 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e'
      and f.bank_name = 'Payoneer 1' and t.bank_name = 'Payoneer 2'
      and f.agency_id = t.agency_id and f.currency_id = t.currency_id and t.is_active
  ) then
    raise exception 'Payoneer 1 y Payoneer 2 no son cuentas activas de la misma agencia y moneda. No se aplica nada.';
  end if;

  -- Consolidados: siguen en Payoneer 1, sin colaborador, con el total y el desglose de la vista previa.
  select count(*) into n
  from public.bank_movements m
  where m.id in ('13282fec-dbd7-4f85-a855-f4aa8b6cd94a', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c')
    and m.bank_account_id = 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e'
    and m.movement_type = 'salida' and m.category = 'nomina'
    and m.source_type = 'payroll_period' and m.staff_id is null
    and m.amount = (select sum(p.amount) from _plan p where p.old_movement_id = m.id)
    and jsonb_array_length(m.breakdown->'items') = (select count(*) from _plan p where p.old_movement_id = m.id)
    and m.source_id = (select distinct p.period_id from _plan p where p.old_movement_id = m.id);
  if n <> 2 then
    raise exception 'Solo % de 2 movimientos consolidados siguen como en la vista previa. No se aplica nada.', n;
  end if;

  select count(*) into n
  from _plan p
  join public.bank_movements m on m.id = p.old_movement_id
  join lateral jsonb_array_elements(m.breakdown->'items') i on (i->>'staff_id')::uuid = p.staff_id
  where p.staff_payment_id is null and (i->>'amount')::numeric = p.amount;
  if n <> 7 then
    raise exception 'El desglose de los consolidados no coincide con lo confirmado por finanzas (% de 7). No se aplica nada.', n;
  end if;

  -- 2da Quincena Noviembre: movimientos por colaborador en Payoneer 1, ligados a su pago.
  select count(*) into n
  from _plan p
  join public.bank_movements m on m.id = p.old_movement_id
  join public.payroll_staff_payments s on s.id = p.staff_payment_id
  where m.bank_account_id = 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e'
    and m.movement_type = 'salida' and m.category = 'nomina'
    and m.source_type = 'payroll_staff_payment' and m.source_id = s.id
    and m.staff_id = p.staff_id and m.amount = p.amount
    and s.period_id = p.period_id and s.staff_id = p.staff_id
    and s.bank_movement_id = m.id and s.status in ('paid', 'reconciled');
  if n <> 3 then
    raise exception 'Solo % de 3 pagos de la 2da de noviembre siguen como en la vista previa. No se aplica nada.', n;
  end if;

  if exists (
    select 1 from public.bank_movements m
    join _plan p on p.period_id = m.source_id and p.staff_id = m.staff_id
    where m.source_type = 'payroll_period' and p.staff_payment_id is null
  ) then
    raise exception 'Ya hay movimientos por colaborador en estas nóminas. ¿Ya se aplicó? No se aplica nada.';
  end if;

  if to_regclass('fix_backup.bank_movements_payoneer2_20261210') is not null then
    raise exception 'El respaldo ya existe: este script ya se aplicó. No se aplica de nuevo.';
  end if;
end $$;

create schema if not exists fix_backup;

create table fix_backup.bank_movements_payoneer2_20261210 as
select m.*, now() as backed_up_at
from public.bank_movements m
where m.id in (select old_movement_id from _plan);

create table fix_backup.payroll_staff_payments_payoneer2_20261210 as
select s.*, now() as backed_up_at
from public.payroll_staff_payments s
where s.id in (select staff_payment_id from _plan where staff_payment_id is not null);

create table fix_backup.bank_balances_payoneer2_20261210 as
select v.bank_account_id, v.balance, now() as captured_at
from public.bank_account_balances v
where v.bank_account_id in ('bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e', 'fe68695f-bd31-4435-878e-59c6661a27d5');

revoke all on fix_backup.bank_movements_payoneer2_20261210 from public, anon, authenticated;
revoke all on fix_backup.payroll_staff_payments_payoneer2_20261210 from public, anon, authenticated;
revoke all on fix_backup.bank_balances_payoneer2_20261210 from public, anon, authenticated;

-- Esquema anterior: un movimiento por colaborador en Payoneer 2, con su línea del desglose original.
insert into public.bank_movements
  (bank_account_id, agency_id, movement_type, category, amount, description, reference,
   movement_date, source_type, source_id, staff_id, created_by, breakdown)
select
  'fe68695f-bd31-4435-878e-59c6661a27d5', t.agency_id, 'salida', 'nomina', p.amount,
  'Pago de nómina ' || pp.period_name || ' · ' || p.staff_name, m.reference,
  p.new_date, 'payroll_period', p.period_id, p.staff_id, m.created_by,
  jsonb_build_object(
    'items', jsonb_build_array(i),
    'source', coalesce(m.breakdown->>'source', 'registro'),
    'bank_code', m.breakdown->>'bank_code',
    'corrected_from', m.id)
from _plan p
join public.bank_movements m on m.id = p.old_movement_id
join public.payroll_periods pp on pp.id = p.period_id
join public.bank_accounts t on t.id = 'fe68695f-bd31-4435-878e-59c6661a27d5'
join lateral jsonb_array_elements(m.breakdown->'items') i on (i->>'staff_id')::uuid = p.staff_id
where p.staff_payment_id is null;

delete from public.bank_movements
where id in ('13282fec-dbd7-4f85-a855-f4aa8b6cd94a', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c');

-- 2da Quincena Noviembre: misma fila, otra cuenta y la fecha real.
update public.bank_movements m
set bank_account_id = 'fe68695f-bd31-4435-878e-59c6661a27d5',
    movement_date = p.new_date
from _plan p
where m.id = p.old_movement_id and p.staff_payment_id is not null;

update public.payroll_staff_payments s
set actual_payment_date = p.new_date,
    updated_by = '25160f77-b296-400b-ae4a-d7a7b0635b82'
from _plan p
where s.id = p.staff_payment_id;

insert into public.payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
select
  p.period_id, p.staff_id, 'bank_movement_account_corrected',
  'Finanzas confirmó que el pago de ' || p.staff_name || ' salió de Payoneer 2 (A4R), no de Payoneer 1, el '
    || to_char(p.new_date, 'DD/MM/YYYY') || '. Sin cambio de monto.',
  jsonb_build_object('bank_movement_id', b.id, 'bank_account_id', b.bank_account_id, 'bank_name', 'Payoneer 1',
                     'movement_date', b.movement_date, 'amount', p.amount, 'movement_total', b.amount,
                     'consolidated', b.staff_id is null),
  jsonb_build_object('bank_movement_id', n.id, 'bank_account_id', n.bank_account_id, 'bank_name', 'Payoneer 2',
                     'movement_date', n.movement_date, 'amount', n.amount),
  '25160f77-b296-400b-ae4a-d7a7b0635b82'
from _plan p
join fix_backup.bank_movements_payoneer2_20261210 b on b.id = p.old_movement_id
join public.bank_movements n
  on (p.staff_payment_id is not null and n.id = p.old_movement_id)
  or (p.staff_payment_id is null and n.breakdown->>'corrected_from' = p.old_movement_id::text and n.staff_id = p.staff_id);

do $$
declare
  bad int;
begin
  -- Saldos: Payoneer 1 recupera 3,238.80 y Payoneer 2 los pierde. Nada más cambia.
  select count(*) into bad
  from fix_backup.bank_balances_payoneer2_20261210 s
  join public.bank_account_balances v on v.bank_account_id = s.bank_account_id
  where v.balance <> s.balance + case s.bank_account_id
      when 'bd20d874-ebc4-4cd4-bef0-1adf6fb6f58e' then  3238.80
      when 'fe68695f-bd31-4435-878e-59c6661a27d5' then -3238.80
    end;
  if bad > 0 then
    raise exception 'Los saldos no cambiaron exactamente lo esperado. Se deshace todo.';
  end if;

  -- Desglose: cada nómina sigue pagando lo mismo a cada colaborador (todas las cuentas).
  select count(*) into bad
  from _desglose_antes a
  full join (
    select x.period_id, x.staff_id, sum(x.amount) as amount
    from (
      select m.source_id as period_id, (i->>'staff_id')::uuid as staff_id, (i->>'amount')::numeric as amount
      from public.bank_movements m, jsonb_array_elements(m.breakdown->'items') i
      where m.source_type = 'payroll_period' and m.staff_id is null and m.category = 'nomina'
        and m.source_id in (select period_id from _plan)
      union all
      select m.source_id, m.staff_id, m.amount
      from public.bank_movements m
      where m.source_type = 'payroll_period' and m.staff_id is not null and m.category = 'nomina'
        and m.source_id in (select period_id from _plan)
      union all
      select p.period_id, m.staff_id, m.amount
      from public.bank_movements m
      join public.payroll_staff_payments p on p.id = m.source_id
      where m.source_type = 'payroll_staff_payment' and m.category = 'nomina'
        and p.period_id in (select period_id from _plan)
    ) x
    group by 1, 2
  ) d on d.period_id = a.period_id and d.staff_id = a.staff_id
  where a.amount is distinct from d.amount;
  if bad > 0 then
    raise exception 'El desglose de % colaboradores cambió. Se deshace todo.', bad;
  end if;

  -- Cada movimiento nuevo cuadra con su línea del desglose.
  if exists (
    select 1 from public.bank_movements m
    where m.breakdown->>'corrected_from' in ('13282fec-dbd7-4f85-a855-f4aa8b6cd94a', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c')
      and m.amount <> (select sum((i->>'amount')::numeric) from jsonb_array_elements(m.breakdown->'items') i)
  ) or (select count(*) from public.bank_movements
        where breakdown->>'corrected_from' in ('13282fec-dbd7-4f85-a855-f4aa8b6cd94a', 'f1cf0498-c51b-429d-bfdb-19ea2cb8db1c')) <> 7 then
    raise exception 'Los 7 movimientos nuevos no cuadran con el desglose. Se deshace todo.';
  end if;

  if (select count(*) from public.payroll_audit_log
      where action = 'bank_movement_account_corrected'
        and (before->>'bank_movement_id')::uuid in (select id from fix_backup.bank_movements_payoneer2_20261210)) <> 10 then
    raise exception 'La bitácora no tiene los 10 registros. Se deshace todo.';
  end if;
end $$;

commit;
