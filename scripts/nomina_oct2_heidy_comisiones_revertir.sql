-- Revierte nomina_oct2_heidy_comisiones_aplicar.sql: borra las 4 comisiones creadas, restaura el
-- desglose y totales de la nómina 2nda Quincena Octubre 2026 y el movimiento de DolarApp desde el respaldo.
begin;

do $$
begin
  if to_regclass('fix_backup.payroll_oct2_heidy_period_20261211') is null
     or to_regclass('fix_backup.payroll_oct2_heidy_movement_20261211') is null
     or to_regclass('fix_backup.payroll_oct2_heidy_commission_ids_20261211') is null then
    raise exception 'No existe el respaldo de esta corrección; no hay nada que revertir';
  end if;
end $$;

delete from public.commissions c
 using fix_backup.payroll_oct2_heidy_commission_ids_20261211 b
 where c.id = b.commission_id;

update public.payroll_periods p
   set entries_snapshot = b.entries_snapshot,
       total_gross = b.total_gross,
       total_deductions = b.total_deductions,
       total_net = b.total_net,
       updated_at = now()
  from fix_backup.payroll_oct2_heidy_period_20261211 b
 where p.id = b.id;

update public.bank_movements m
   set amount = b.amount,
       movement_date = b.movement_date,
       breakdown = b.breakdown
  from fix_backup.payroll_oct2_heidy_movement_20261211 b
 where m.id = b.id;

delete from public.payroll_history
 where payroll_period_id = 'a2227b44-3c92-40d3-a81d-b575ba594c07'
   and action = 'commissions_registered'
   and details->>'fix' = 'payroll_oct2_heidy_20261211';

drop table fix_backup.payroll_oct2_heidy_commission_ids_20261211;
drop table fix_backup.payroll_oct2_heidy_movement_20261211;
drop table fix_backup.payroll_oct2_heidy_period_20261211;

commit;
