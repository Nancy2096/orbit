-- Paso B (datos). Requiere el paso A. Revisar la vista previa antes de ejecutar.

-- ===== VISTA PREVIA =====
-- 1) Préstamo de Agata: se entrega en la 2da Quincena Noviembre 2026 (16–30 nov).
select l.loan_number, s.first_name || ' ' || s.last_name colaborador, l.principal_amount,
       l.start_date inicio_descuentos, l.disburse_in_payroll_date actual, date '2026-11-30' nueva
  from loans l join staff s on s.id = l.staff_id
 where l.loan_number = 'PR-2026-0002';

-- 2) Comisiones de Paulina por PAG-2026-00078.
--    period_date pasa a 15/11 para que el código actual (que incluye comisiones
--    aprobadas o pagadas por period_date) no las meta en la 2da quincena.
select cm.id, cm.description, cm.commission_amount, cm.status, cm.period_date, date '2026-11-15' nueva_period_date,
       cm.paid_outside_payroll
  from commissions cm join payments p on p.id = cm.payment_id
 where p.payment_number = 'PAG-2026-00078'
   and cm.id in ('0f20d648-8bca-4308-9519-b7dddcb0d235', 'c2ff6d15-b770-4ee0-968e-108d8e7491e5');

-- ===== APLICAR =====
begin;

update loans set disburse_in_payroll_date = date '2026-11-30', updated_at = now()
 where loan_number = 'PR-2026-0002' and disbursed_at is null;

with u as (
  update commissions
     set status = 'paid',
         paid_at = timestamptz '2026-11-15 12:00:00-06',
         period_date = date '2026-11-15',
         paid_outside_payroll = true,
         paid_outside_reason = 'Pagada en la 1ra quincena de noviembre, fuera del cálculo automático',
         paid_outside_marked_at = now(),
         updated_at = now()
   where id in ('0f20d648-8bca-4308-9519-b7dddcb0d235', 'c2ff6d15-b770-4ee0-968e-108d8e7491e5')
     and status in ('pending', 'approved')
  returning id, payment_id, commission_amount, description)
insert into finance_history (entity_type, entity_id, action, description, details)
select 'invoice', p.invoice_id, 'commission_paid_outside_payroll',
       'Comisión marcada como pagada fuera de nómina: ' || u.description,
       jsonb_build_object('commission_id', u.id, 'payment_id', u.payment_id, 'amount', u.commission_amount,
                          'paid_date', '2026-11-15',
                          'reason', 'Pagada en la 1ra quincena de noviembre, fuera del cálculo automático',
                          'source', 'script nomina_entregas_comisiones_b_datos.sql')
  from u join payments p on p.id = u.payment_id;

commit;

-- ===== ROLLBACK =====
-- begin;
-- update loans set disburse_in_payroll_date = null, updated_at = now()
--  where loan_number = 'PR-2026-0002' and disbursed_at is null;
-- update commissions
--    set status = 'pending', paid_at = null, period_date = date '2026-11-30', paid_outside_payroll = false, paid_outside_reason = null,
--        paid_outside_by = null, paid_outside_marked_at = null, updated_at = now()
--  where id in ('0f20d648-8bca-4308-9519-b7dddcb0d235', 'c2ff6d15-b770-4ee0-968e-108d8e7491e5');
-- delete from finance_history where action = 'commission_paid_outside_payroll'
--    and details->>'source' = 'script nomina_entregas_comisiones_b_datos.sql';
-- commit;
