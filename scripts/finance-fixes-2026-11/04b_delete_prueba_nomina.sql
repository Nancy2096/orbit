-- 04b · Borrar la nómina de prueba 'Prueba nomina' (15 al 29 de noviembre de 2026)
-- NO EJECUTAR sin aprobación de finanzas.
-- Revisión (30/11/2026, solo lectura): id e7abd755-8b8a-416b-b10f-04a48452d512, estado 'calculating',
-- tasas en 0%, totales guardados $117,189.00 bruto / $116,689.00 neto, sin líneas guardadas.
-- No tiene préstamos, pagos de préstamo, incentivos, bonos, comisiones, pagos por colaborador,
-- recibos, notas ni registro detallado ligados; solo 5 entradas en payroll_history.
-- El script libera cualquier cosa que se haya ligado después y la respalda.

-- ── VISTA PREVIA (solo lectura) ─────────────────────────────────────────────
with t as (
  select id, period_name, status, start_date, end_date from payroll_periods
  where id = 'e7abd755-8b8a-416b-b10f-04a48452d512'
)
select t.period_name, t.status, t.start_date, t.end_date,
  (select count(*) from payroll_details d where d.payroll_period_id = t.id) lineas,
  (select count(*) from loan_payments lp where lp.payroll_period_id = t.id
     or lp.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) pagos_prestamo,
  (select count(*) from incentives i where i.payroll_period_id = t.id) incentivos,
  (select count(*) from bonuses b where b.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) bonos,
  (select count(*) from commissions c where c.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) comisiones,
  (select count(*) from payroll_staff_payments s where s.period_id = t.id) pagos_colaborador,
  (select count(*) from payroll_payment_receipts r where r.period_id = t.id) recibos,
  (select count(*) from payroll_notes n where n.payroll_period_id = t.id) notas,
  (select count(*) from payroll_audit_log a where a.period_id = t.id) registro_detallado,
  (select count(*) from payroll_history h where h.payroll_period_id = t.id) historial
from t;

-- ── APLICAR ─────────────────────────────────────────────────────────────────
begin;
create schema if not exists fix_backup;

create temp table target_period on commit drop as
  select id from payroll_periods
  where id = 'e7abd755-8b8a-416b-b10f-04a48452d512'
    and period_name = 'Prueba nomina'
    and start_date = '2026-11-15' and end_date = '2026-11-29'
    and status <> 'paid';

do $$
begin
  if (select count(*) from target_period) <> 1 then
    raise exception 'No se encontró ''Prueba nomina'' sin pagar con el id y las fechas esperadas';
  end if;
  if exists (select 1 from payroll_staff_payments where period_id in (select id from target_period)) then
    raise exception 'La nómina ya tiene pagos por colaborador; revisar antes de borrar';
  end if;
  if exists (select 1 from payroll_audit_log where period_id in (select id from target_period)) then
    raise exception 'La nómina ya está en el registro detallado (no se puede borrar); revisar antes de seguir';
  end if;
end $$;

create table fix_backup.prueba_nomina_period as select * from payroll_periods where id in (select id from target_period);
create table fix_backup.prueba_nomina_history as select * from payroll_history where payroll_period_id in (select id from target_period);
create table fix_backup.prueba_nomina_details as select * from payroll_details where payroll_period_id in (select id from target_period);
create table fix_backup.prueba_nomina_notes as select * from payroll_notes where payroll_period_id in (select id from target_period);
create table fix_backup.prueba_nomina_receipts as select * from payroll_payment_receipts where period_id in (select id from target_period);
create table fix_backup.prueba_nomina_incentive_links as
  select id, payroll_period_id, status, paid_at from incentives where payroll_period_id in (select id from target_period);
create table fix_backup.prueba_nomina_loan_payment_links as
  select * from loan_payments where payroll_period_id in (select id from target_period)
    or payroll_detail_id in (select id from fix_backup.prueba_nomina_details);
create table fix_backup.prueba_nomina_bonus_links as
  select id, payroll_detail_id from bonuses where payroll_detail_id in (select id from fix_backup.prueba_nomina_details);
create table fix_backup.prueba_nomina_commission_links as
  select id, payroll_detail_id from commissions where payroll_detail_id in (select id from fix_backup.prueba_nomina_details);

update incentives set payroll_period_id = null where id in (select id from fix_backup.prueba_nomina_incentive_links);
update loan_payments set payroll_period_id = null, payroll_detail_id = null
  where id in (select id from fix_backup.prueba_nomina_loan_payment_links);
-- payroll_details, payroll_history, payroll_notes y recibos se borran en cascada;
-- bonos y comisiones quedan con payroll_detail_id = NULL (ON DELETE SET NULL).
delete from payroll_periods where id in (select id from target_period);

select count(*) as sigue_existiendo from payroll_periods where id = 'e7abd755-8b8a-416b-b10f-04a48452d512';
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- insert into payroll_periods select * from fix_backup.prueba_nomina_period;
-- insert into payroll_details select * from fix_backup.prueba_nomina_details;
-- insert into payroll_history select * from fix_backup.prueba_nomina_history;
-- insert into payroll_notes select * from fix_backup.prueba_nomina_notes;
-- insert into payroll_payment_receipts select * from fix_backup.prueba_nomina_receipts;
-- update incentives i set payroll_period_id = b.payroll_period_id from fix_backup.prueba_nomina_incentive_links b where i.id = b.id;
-- update loan_payments l set payroll_period_id = b.payroll_period_id, payroll_detail_id = b.payroll_detail_id
--   from fix_backup.prueba_nomina_loan_payment_links b where l.id = b.id;
-- update bonuses x set payroll_detail_id = b.payroll_detail_id from fix_backup.prueba_nomina_bonus_links b where x.id = b.id;
-- update commissions x set payroll_detail_id = b.payroll_detail_id from fix_backup.prueba_nomina_commission_links b where x.id = b.id;
-- commit;
