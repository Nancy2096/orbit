-- Miguel Sisco: revertir el paso de PayPal a BANREGIO pesos.
-- 3/3 REVERTIR. Solo si se aplicó el script 2 y hay que deshacerlo.
-- Regresa los 4 movimientos a como estaban según el respaldo. La bitácora no se borra:
-- se agrega un registro 'bank_movement_account_reverted' por movimiento.

begin;

lock table public.bank_movements in share row exclusive mode;

do $$
declare
  n int;
begin
  if to_regclass('fix_backup.bank_movements_miguel_paypal_20261207') is null then
    raise exception 'No existe el respaldo: el script 2 no se aplicó.';
  end if;

  select count(*) into n
  from fix_backup.bank_movements_miguel_paypal_20261207 b
  join public.bank_movements m on m.id = b.id
  where m.bank_account_id = b.new_bank_account_id
    and m.amount = b.amount
    and m.movement_type = b.movement_type
    and m.source_id is not distinct from b.source_id;
  if n <> 4 then
    raise exception 'Solo % de 4 movimientos siguen como los dejó el script 2. Revisar antes de revertir.', n;
  end if;
end $$;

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
    from fix_backup.bank_balances_miguel_paypal_20261207 s
    join public.bank_account_balances v on v.bank_account_id = s.bank_account_id
    where v.balance <> s.balance
  ) then
    raise exception 'Los saldos no regresaron a los del respaldo (hubo otros movimientos desde entonces). Se deshace la reversión.';
  end if;
end $$;

commit;
