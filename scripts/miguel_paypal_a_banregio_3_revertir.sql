-- Miguel Sisco: revertir el paso de PayPal a BANREGIO pesos.
-- 3/3 REVERTIR. Solo si se aplicó el script 2 y hay que deshacerlo.
-- Regresa los 4 movimientos a como estaban según el respaldo. La bitácora no se borra:
-- se agrega un registro 'bank_movement_account_reverted' por movimiento.
-- Solo exige que los 4 movimientos sigan exactamente como los dejó el script 2. Los demás
-- movimientos de PayPal y BANREGIO (nuevos o editados desde entonces) no impiden revertir.

begin;

lock table public.bank_movements in share row exclusive mode;

do $$
declare
  n int;
begin
  if to_regclass('fix_backup.bank_movements_miguel_paypal_20261207') is null then
    raise exception 'No existe el respaldo: el script 2 no se aplicó.';
  end if;

  if exists (
    select 1 from public.payroll_audit_log
    where action = 'bank_movement_account_reverted'
      and (after->>'bank_movement_id')::uuid in (select id from fix_backup.bank_movements_miguel_paypal_20261207)
  ) then
    raise exception 'Esta corrección ya se revirtió. No se revierte de nuevo.';
  end if;

  select count(*) into n
  from fix_backup.bank_movements_miguel_paypal_20261207 b
  join public.bank_accounts t on t.id = b.new_bank_account_id
  join public.bank_movements m on m.id = b.id
  where m.bank_account_id = b.new_bank_account_id
    and m.agency_id is not distinct from t.agency_id
    and m.staff_id is not distinct from coalesce(b.staff_id, '254e5c60-88ad-4ba4-bb7a-7ee591339930'::uuid)
    and m.description is not distinct from replace(b.description, ' · Paypal', ' · Miguel Sisco')
    and m.amount = b.amount
    and m.movement_type = b.movement_type
    and m.source_type is not distinct from b.source_type
    and m.source_id is not distinct from b.source_id;
  if n <> 4 then
    raise exception 'Solo % de 4 movimientos siguen como los dejó el script 2. Revisar antes de revertir.', n;
  end if;
end $$;

create temp table _saldos_antes on commit drop as
select v.bank_account_id, v.balance
from public.bank_account_balances v
where v.bank_account_id in (
  select bank_account_id from fix_backup.bank_movements_miguel_paypal_20261207
  union
  select new_bank_account_id from fix_backup.bank_movements_miguel_paypal_20261207
);

insert into public.payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
select
  b.source_id,
  '254e5c60-88ad-4ba4-bb7a-7ee591339930',
  'bank_movement_account_reverted',
  'Reversión del paso de PayPal a BANREGIO pesos del pago de Miguel Sisco.',
  jsonb_build_object('bank_movement_id', m.id, 'bank_account_id', m.bank_account_id,
                     'staff_id', m.staff_id, 'description', m.description),
  jsonb_build_object('bank_movement_id', b.id, 'bank_account_id', b.bank_account_id,
                     'staff_id', b.staff_id, 'description', b.description),
  '25160f77-b296-400b-ae4a-d7a7b0635b82'
from fix_backup.bank_movements_miguel_paypal_20261207 b
join public.bank_movements m on m.id = b.id;

update public.bank_movements m
set bank_account_id = b.bank_account_id,
    agency_id = b.agency_id,
    staff_id = b.staff_id,
    description = b.description
from fix_backup.bank_movements_miguel_paypal_20261207 b
where m.id = b.id;

do $$
begin
  if exists (
    select 1
    from _saldos_antes s
    join public.bank_account_balances v on v.bank_account_id = s.bank_account_id
    where v.balance <> s.balance + case s.bank_account_id
        when 'cafa4b46-9c6f-474d-b321-a0837fc402c1' then -21000
        when '5e9f29a6-7e1d-4347-96bb-5f2798ae758b' then  21000
        when 'f392bd25-0b99-44d3-9bb0-f3bcf11a9254' then  -7000
        when 'b4c594e8-e079-4439-bdcf-938a67da537c' then   7000
      end
  ) then
    raise exception 'Los saldos no cambiaron exactamente lo que suman los 4 movimientos. Se deshace la reversión.';
  end if;

  if (select count(*) from public.payroll_audit_log
      where action = 'bank_movement_account_reverted'
        and (after->>'bank_movement_id')::uuid in (select id from fix_backup.bank_movements_miguel_paypal_20261207)) <> 4 then
    raise exception 'La bitácora no tiene los 4 registros de reversión. Se deshace la reversión.';
  end if;
end $$;

commit;
