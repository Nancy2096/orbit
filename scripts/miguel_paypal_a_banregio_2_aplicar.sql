-- Miguel Sisco: pasar 4 pagos de nómina de PayPal a BANREGIO pesos (misma agencia).
-- 2/3 APLICAR. Ejecutar solo con la confirmación de finanzas.
-- Una sola transacción: si cualquier validación falla, no se guarda nada.
-- No crea ni reemplaza funciones. Los dos movimientos de PayPal en $0.00 no se tocan.

begin;

create temp table _plan (
  movement_id uuid primary key,
  period_id uuid not null,
  from_account uuid not null,
  to_account uuid not null
) on commit drop;

insert into _plan values
  ('aee5bce1-9beb-4c63-9562-6e960c8b81cf', '12080950-cc19-4074-8ce6-6970a58648d4', 'cafa4b46-9c6f-474d-b321-a0837fc402c1', '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'),
  ('79c0b345-0535-4e99-8492-b758275de78d', '049dd6c2-8628-4445-8dbf-8f5a2138a755', 'cafa4b46-9c6f-474d-b321-a0837fc402c1', '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'),
  ('2efa3f7e-dcb1-4fec-b3d0-8e341f540934', 'c3ca731c-c245-488d-b39a-72ab63e29691', 'cafa4b46-9c6f-474d-b321-a0837fc402c1', '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'),
  ('1b962f04-9fa6-4ddf-95cb-4e8aa7564700', 'a2227b44-3c92-40d3-a81d-b575ba594c07', 'f392bd25-0b99-44d3-9bb0-f3bcf11a9254', 'b4c594e8-e079-4439-bdcf-938a67da537c');

lock table public.bank_movements in share row exclusive mode;

do $$
declare
  n int;
begin
  select count(*) into n
  from _plan p
  join public.bank_movements m on m.id = p.movement_id
  where m.bank_account_id = p.from_account
    and m.amount = 7000
    and m.movement_type = 'salida'
    and m.source_type = 'payroll_period'
    and m.source_id = p.period_id;
  if n <> 4 then
    raise exception 'Solo % de 4 movimientos siguen como en la vista previa. No se aplica nada.', n;
  end if;

  select count(*) into n
  from _plan p
  join public.bank_accounts f on f.id = p.from_account
  join public.bank_accounts t on t.id = p.to_account
  where f.agency_id = t.agency_id
    and f.currency_id = t.currency_id
    and t.bank_name = 'BANREGIO pesos'
    and t.is_active;
  if n <> 4 then
    raise exception 'La cuenta destino no es BANREGIO pesos activa de la misma agencia y moneda.';
  end if;
end $$;

do $$
begin
  if to_regclass('fix_backup.bank_movements_miguel_paypal_20261207') is not null then
    raise exception 'El respaldo ya existe: este script ya se aplicó. No se aplica de nuevo.';
  end if;
end $$;

create table fix_backup.bank_movements_miguel_paypal_20261207 as
select m.*, p.to_account as new_bank_account_id, now() as backed_up_at
from public.bank_movements m
join _plan p on p.movement_id = m.id;

create table fix_backup.bank_balances_miguel_paypal_20261207 as
select v.bank_account_id, v.balance, now() as captured_at
from public.bank_account_balances v
where v.bank_account_id in (select from_account from _plan union select to_account from _plan);

revoke all on fix_backup.bank_movements_miguel_paypal_20261207 from public, anon, authenticated;
revoke all on fix_backup.bank_balances_miguel_paypal_20261207 from public, anon, authenticated;

alter table public.payroll_audit_log drop constraint payroll_audit_log_action_check;
alter table public.payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected', 'tax_config_inherited', 'tax_config_changed',
  'staff_payment_date_split', 'staff_payment_date_unsplit', 'payment_date_reverted',
  'breakdown_lines_rebuilt', 'breakdown_lines_rebuild_reverted',
  'exchange_rate_set', 'exchange_rate_changed', 'exchange_rate_backfilled',
  'bank_movement_account_corrected', 'bank_movement_account_reverted'
]::text[]));

update public.bank_movements m
set bank_account_id = p.to_account,
    agency_id = t.agency_id,
    staff_id = coalesce(m.staff_id, '254e5c60-88ad-4ba4-bb7a-7ee591339930'::uuid),
    description = replace(m.description, ' · Paypal', ' · Miguel Sisco')
from _plan p
join public.bank_accounts t on t.id = p.to_account
where m.id = p.movement_id;

insert into public.payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
select
  b.source_id,
  '254e5c60-88ad-4ba4-bb7a-7ee591339930',
  'bank_movement_account_corrected',
  'Pago de Miguel Sisco registrado en PayPal; finanzas confirmó que salió de BANREGIO pesos de MOCSHARA S.A. de C.V. (***0044), cuenta compartida entre A4R y MKTnDigital.',
  jsonb_build_object('bank_movement_id', b.id, 'bank_account_id', b.bank_account_id, 'bank_name', fa.bank_name,
                     'agency', fag.name, 'amount', b.amount, 'staff_id', b.staff_id, 'description', b.description),
  jsonb_build_object('bank_movement_id', m.id, 'bank_account_id', m.bank_account_id, 'bank_name', ta.bank_name,
                     'agency', tag.name, 'amount', m.amount, 'staff_id', m.staff_id, 'description', m.description),
  '25160f77-b296-400b-ae4a-d7a7b0635b82'
from fix_backup.bank_movements_miguel_paypal_20261207 b
join public.bank_movements m on m.id = b.id
join public.bank_accounts fa on fa.id = b.bank_account_id
join public.agencies fag on fag.id = fa.agency_id
join public.bank_accounts ta on ta.id = m.bank_account_id
join public.agencies tag on tag.id = ta.agency_id;

do $$
declare
  bad int;
begin
  select count(*) into bad
  from fix_backup.bank_balances_miguel_paypal_20261207 s
  join public.bank_account_balances v on v.bank_account_id = s.bank_account_id
  where v.balance <> s.balance + case s.bank_account_id
      when 'cafa4b46-9c6f-474d-b321-a0837fc402c1' then  21000
      when '5e9f29a6-7e1d-4347-96bb-5f2798ae758b' then -21000
      when 'f392bd25-0b99-44d3-9bb0-f3bcf11a9254' then   7000
      when 'b4c594e8-e079-4439-bdcf-938a67da537c' then  -7000
    end;
  if bad > 0 then
    raise exception 'Los saldos no cambiaron exactamente lo esperado. Se deshace todo.';
  end if;

  if exists (
    select 1 from public.bank_account_balances
    where bank_account_id in ('cafa4b46-9c6f-474d-b321-a0837fc402c1', 'f392bd25-0b99-44d3-9bb0-f3bcf11a9254')
      and balance <> 0
  ) then
    raise exception 'PayPal no quedó en 0 en alguna agencia. Se deshace todo.';
  end if;

  if (select count(*) from public.payroll_audit_log
      where action = 'bank_movement_account_corrected'
        and (before->>'bank_movement_id')::uuid in (select id from fix_backup.bank_movements_miguel_paypal_20261207)) <> 4 then
    raise exception 'La bitácora no tiene los 4 registros. Se deshace todo.';
  end if;
end $$;

commit;
