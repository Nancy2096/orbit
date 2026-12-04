-- 04 · Borrar las 3 nóminas de prueba del 16 al 30 de noviembre de 2026
-- NO EJECUTAR sin aprobación de finanzas. Orden: 4 de 5.
-- Revisión: ninguna tiene préstamos, pagos de préstamo, incentivos, bonos, comisiones,
-- pagos por colaborador, líneas ni registro detallado ligados; solo payroll_history.
-- El script libera cualquier cosa que se haya ligado después y la respalda.

-- ── VISTA PREVIA (solo lectura) ─────────────────────────────────────────────
with t as (
  select id, period_name, status from payroll_periods
  where start_date = '2026-11-16' and end_date = '2026-11-30'
    and period_name in ('2da Quincena Noviembre 2026', '2nda Quincena Noviembre 2026', 'prueba')
)
select t.period_name, t.status,
  (select count(*) from payroll_details d where d.payroll_period_id = t.id) lineas,
  (select count(*) from loan_payments lp where lp.payroll_period_id = t.id
     or lp.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) pagos_prestamo,
  (select count(*) from incentives i where i.payroll_period_id = t.id) incentivos,
  (select count(*) from bonuses b where b.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) bonos,
  (select count(*) from commissions c where c.payroll_detail_id in (select id from payroll_details where payroll_period_id = t.id)) comisiones,
  (select count(*) from payroll_staff_payments s where s.period_id = t.id) pagos_colaborador,
  (select count(*) from payroll_audit_log a where a.period_id = t.id) registro_detallado,
  (select count(*) from payroll_history h where h.payroll_period_id = t.id) historial
from t order by t.period_name;

-- ── APLICAR ─────────────────────────────────────────────────────────────────
begin;
create schema if not exists fix_backup;

create temp table test_periods on commit drop as
  select id from payroll_periods
  where start_date = '2026-11-16' and end_date = '2026-11-30'
    and period_name in ('2da Quincena Noviembre 2026', '2nda Quincena Noviembre 2026', 'prueba')
    and status <> 'paid';

do $$
begin
  if (select count(*) from test_periods) <> 3 then
    raise exception 'Se esperaban 3 nóminas de prueba sin pagar; hay %', (select count(*) from test_periods);
  end if;
  if exists (select 1 from payroll_staff_payments where period_id in (select id from test_periods)) then
    raise exception 'Alguna nómina ya tiene pagos por colaborador; revisar antes de borrar';
  end if;
end $$;

create table fix_backup.test_payroll_periods as select * from payroll_periods where id in (select id from test_periods);
create table fix_backup.test_payroll_history as select * from payroll_history where payroll_period_id in (select id from test_periods);
create table fix_backup.test_payroll_details as select * from payroll_details where payroll_period_id in (select id from test_periods);
create table fix_backup.test_payroll_notes as select * from payroll_notes where payroll_period_id in (select id from test_periods);
create table fix_backup.test_payroll_audit as select * from payroll_audit_log where period_id in (select id from test_periods);
create table fix_backup.test_incentive_links as select id, payroll_period_id, status, paid_at from incentives where payroll_period_id in (select id from test_periods);
create table fix_backup.test_loan_payment_links as
  select * from loan_payments where payroll_period_id in (select id from test_periods)
    or payroll_detail_id in (select id from fix_backup.test_payroll_details);

update incentives set payroll_period_id = null where id in (select id from fix_backup.test_incentive_links);
update loan_payments set payroll_period_id = null, payroll_detail_id = null
  where id in (select id from fix_backup.test_loan_payment_links);
delete from payroll_audit_log where period_id in (select id from test_periods);
-- payroll_details, payroll_history, payroll_notes y recibos se borran en cascada;
-- bonos y comisiones quedan con payroll_detail_id = NULL (ON DELETE SET NULL).
delete from payroll_periods where id in (select id from test_periods);

select count(*) as nominas_restantes from payroll_periods
where start_date = '2026-11-16' and end_date = '2026-11-30';
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- insert into payroll_periods select * from fix_backup.test_payroll_periods;
-- insert into payroll_details select * from fix_backup.test_payroll_details;
-- insert into payroll_history select * from fix_backup.test_payroll_history;
-- insert into payroll_notes select * from fix_backup.test_payroll_notes;
-- insert into payroll_audit_log select * from fix_backup.test_payroll_audit;
-- update incentives i set payroll_period_id = b.payroll_period_id from fix_backup.test_incentive_links b where i.id = b.id;
-- update loan_payments l set payroll_period_id = b.payroll_period_id, payroll_detail_id = b.payroll_detail_id
--   from fix_backup.test_loan_payment_links b where l.id = b.id;
-- commit;
