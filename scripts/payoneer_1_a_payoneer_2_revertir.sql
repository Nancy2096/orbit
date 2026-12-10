-- Nóminas pagadas: deshacer el paso de Payoneer 1 a Payoneer 2.
-- 3/3 REVERTIR. Deja los movimientos, fechas y saldos exactamente como estaban antes de aplicar.
-- Una sola transacción: si cualquier validación falla, no se guarda nada.

begin;

lock table public.bank_movements in share row exclusive mode;
lock table public.payroll_staff_payments in share row exclusive mode;

do $$
begin
  if to_regclass('fix_backup.bank_movements_payoneer2_20261210') is null
     or to_regclass('fix_backup.payroll_staff_payments_payoneer2_20261210') is null
     or to_regclass('fix_backup.bank_balances_payoneer2_20261210') is null then
    raise exception 'No existe el respaldo: el script no se aplicó o ya se revirtió. No se hace nada.';
  end if;

  if (select count(*) from public.bank_movements
      where bank_account_id = 'fe68695f-bd31-4435-878e-59c6661a27d5'
        and breakdown->>'corrected_from' in (select id::text from fix_backup.bank_movements_payoneer2_20261210 where staff_id is null)) <> 7 then
    raise exception 'Los 7 movimientos por colaborador ya no están como se aplicaron en Payoneer 2. Revisar antes de revertir.';
  end if;

  if (select count(*) from public.bank_movements m
      join fix_backup.bank_movements_payoneer2_20261210 b on b.id = m.id
      where b.staff_id is not null
        and m.bank_account_id = 'fe68695f-bd31-4435-878e-59c6661a27d5'
        and m.movement_date = '2026-11-30' and m.amount = b.amount) <> 3 then
    raise exception 'Los 3 pagos de la 2da de noviembre ya no están como se aplicaron. Revisar antes de revertir.';
  end if;

  if exists (select 1 from public.bank_movements m
             join fix_backup.bank_movements_payoneer2_20261210 b on b.id = m.id
             where b.staff_id is null) then
    raise exception 'Los movimientos consolidados originales ya existen. Revisar antes de revertir.';
  end if;
end $$;

create temp table _corregidos on commit drop as
select m.id, m.source_id as period_id, m.staff_id, m.amount, m.movement_date, (m.breakdown->>'corrected_from')::uuid as original_id
from public.bank_movements m
where m.breakdown->>'corrected_from' in (select id::text from fix_backup.bank_movements_payoneer2_20261210 where staff_id is null);

delete from public.bank_movements where id in (select id from _corregidos);

insert into public.bank_movements
  (id, bank_account_id, agency_id, movement_type, category, amount, description, reference,
   movement_date, source_type, source_id, created_by, created_at, breakdown, staff_id)
select id, bank_account_id, agency_id, movement_type, category, amount, description, reference,
       movement_date, source_type, source_id, created_by, created_at, breakdown, staff_id
from fix_backup.bank_movements_payoneer2_20261210
where staff_id is null;

update public.bank_movements m
set bank_account_id = b.bank_account_id,
    movement_date = b.movement_date
from fix_backup.bank_movements_payoneer2_20261210 b
where m.id = b.id and b.staff_id is not null;

update public.payroll_staff_payments s
set actual_payment_date = b.actual_payment_date,
    updated_by = b.updated_by
from fix_backup.payroll_staff_payments_payoneer2_20261210 b
where s.id = b.id;

insert into public.payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
select c.period_id, c.staff_id, 'bank_movement_account_reverted',
       'Se revierte el paso de Payoneer 1 a Payoneer 2 del 10/12/2026.',
       jsonb_build_object('bank_movement_id', c.id, 'bank_name', 'Payoneer 2', 'movement_date', c.movement_date, 'amount', c.amount),
       jsonb_build_object('bank_movement_id', c.original_id, 'bank_name', 'Payoneer 1', 'movement_date', b.movement_date, 'movement_total', b.amount),
       '25160f77-b296-400b-ae4a-d7a7b0635b82'::uuid
from _corregidos c
join fix_backup.bank_movements_payoneer2_20261210 b on b.id = c.original_id
union all
select s.period_id, b.staff_id, 'bank_movement_account_reverted',
       'Se revierte el paso de Payoneer 1 a Payoneer 2 del 10/12/2026.',
       jsonb_build_object('bank_movement_id', b.id, 'bank_name', 'Payoneer 2', 'movement_date', '2026-11-30', 'amount', b.amount),
       jsonb_build_object('bank_movement_id', b.id, 'bank_name', 'Payoneer 1', 'movement_date', b.movement_date, 'amount', b.amount),
       '25160f77-b296-400b-ae4a-d7a7b0635b82'::uuid
from fix_backup.bank_movements_payoneer2_20261210 b
join fix_backup.payroll_staff_payments_payoneer2_20261210 s on s.id = b.source_id
where b.staff_id is not null;

do $$
begin
  if exists (
    select 1 from fix_backup.bank_balances_payoneer2_20261210 s
    join public.bank_account_balances v on v.bank_account_id = s.bank_account_id
    where v.balance <> s.balance
  ) then
    raise exception 'Los saldos no regresaron a los de antes de aplicar. Se deshace todo.';
  end if;

  if exists (
    select 1 from fix_backup.bank_movements_payoneer2_20261210 b
    left join public.bank_movements m on m.id = b.id
    where m.id is null
       or (m.bank_account_id, m.agency_id, m.movement_type, m.category, m.amount, m.description, m.reference,
           m.movement_date, m.source_type, m.source_id, m.created_by, m.created_at, m.breakdown, m.staff_id)
          is distinct from
          (b.bank_account_id, b.agency_id, b.movement_type, b.category, b.amount, b.description, b.reference,
           b.movement_date, b.source_type, b.source_id, b.created_by, b.created_at, b.breakdown, b.staff_id)
  ) then
    raise exception 'Algún movimiento no quedó idéntico al respaldo. Se deshace todo.';
  end if;
end $$;

drop table fix_backup.bank_movements_payoneer2_20261210;
drop table fix_backup.payroll_staff_payments_payoneer2_20261210;
drop table fix_backup.bank_balances_payoneer2_20261210;

commit;
