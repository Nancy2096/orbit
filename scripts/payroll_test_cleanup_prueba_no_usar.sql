-- Borra la nómina de prueba 'PRUEBA – no usar' creada para probar el PR #165.
-- NO se ejecuta automáticamente. Correr primero la VISTA PREVIA, luego APLICAR.
--
-- Se cancela (rollback) si:
--   - no hay exactamente 1 nómina con ese nombre,
--   - la nómina está pagada,
--   - tiene pagos por colaborador (payroll_staff_payments),
--   - tiene registros en payroll_audit_log (bitácora inmutable: no se puede borrar).
-- Si algún préstamo, bono, comisión o incentivo quedó ligado, lo suelta (vuelve a
-- pendiente de nómina) y guarda el estado anterior en fix_backup.

-- ============ 1) VISTA PREVIA (solo lectura) ============
begin read only;
select p.id, p.period_name, p.status, p.start_date, p.end_date, p.tax_config, p.created_at,
  (select count(*) from payroll_details d where d.payroll_period_id = p.id)          as lineas,
  (select count(*) from payroll_staff_payments s where s.period_id = p.id)           as pagos_colaborador,
  (select count(*) from payroll_audit_log a where a.period_id = p.id)                as bitacora_detallada,
  (select count(*) from payroll_history h where h.payroll_period_id = p.id)          as historial,
  (select count(*) from payroll_notes n where n.payroll_period_id = p.id)            as notas,
  (select count(*) from payroll_payment_receipts r where r.period_id = p.id)         as comprobantes,
  (select count(*) from incentives i where i.payroll_period_id = p.id)               as incentivos,
  (select count(*) from loan_payments l where l.payroll_period_id = p.id
      or l.payroll_detail_id in (select id from payroll_details where payroll_period_id = p.id)) as pagos_prestamo,
  (select count(*) from bonuses b where b.payroll_detail_id in
      (select id from payroll_details where payroll_period_id = p.id))               as bonos,
  (select count(*) from commissions c where c.payroll_detail_id in
      (select id from payroll_details where payroll_period_id = p.id))               as comisiones
from payroll_periods p
where p.period_name ilike 'PRUEBA%no usar%';
rollback;

-- ============ 2) APLICAR ============
begin;

create temp table _target on commit drop as
  select id from payroll_periods where period_name ilike 'PRUEBA%no usar%';

do $$
declare v_n int; v_paid int; v_staff int; v_audit int;
begin
  select count(*) into v_n from _target;
  if v_n <> 1 then raise exception 'Se esperaba 1 nómina de prueba, hay %', v_n; end if;
  select count(*) into v_paid from payroll_periods where id in (select id from _target) and status = 'paid';
  if v_paid > 0 then raise exception 'La nómina de prueba está pagada: no se borra'; end if;
  select count(*) into v_staff from payroll_staff_payments where period_id in (select id from _target);
  if v_staff > 0 then raise exception 'Tiene % pagos por colaborador: no se borra', v_staff; end if;
  select count(*) into v_audit from payroll_audit_log where period_id in (select id from _target);
  if v_audit > 0 then
    raise exception 'Tiene % registros en la bitácora detallada (inmutable): no se puede borrar', v_audit;
  end if;
end $$;

create temp table _details on commit drop as
  select id from payroll_details where payroll_period_id in (select id from _target);

create table if not exists fix_backup.prueba_no_usar_period as select * from payroll_periods where false;
create table if not exists fix_backup.prueba_no_usar_history as select * from payroll_history where false;
create table if not exists fix_backup.prueba_no_usar_details as select * from payroll_details where false;
create table if not exists fix_backup.prueba_no_usar_links (
  table_name text, row_id uuid, payroll_period_id uuid, payroll_detail_id uuid, status text, paid_at timestamptz,
  backed_up_at timestamptz default now()
);

insert into fix_backup.prueba_no_usar_period  select * from payroll_periods where id in (select id from _target);
insert into fix_backup.prueba_no_usar_history select * from payroll_history where payroll_period_id in (select id from _target);
insert into fix_backup.prueba_no_usar_details select * from payroll_details where id in (select id from _details);

insert into fix_backup.prueba_no_usar_links (table_name, row_id, payroll_period_id, payroll_detail_id, status, paid_at)
  select 'incentives', id, payroll_period_id, null, status, paid_at from incentives
   where payroll_period_id in (select id from _target)
  union all
  select 'loan_payments', id, payroll_period_id, payroll_detail_id, status, null from loan_payments
   where payroll_period_id in (select id from _target) or payroll_detail_id in (select id from _details)
  union all
  select 'bonuses', id, null, payroll_detail_id, status, paid_at from bonuses where payroll_detail_id in (select id from _details)
  union all
  select 'commissions', id, null, payroll_detail_id, status, paid_at from commissions where payroll_detail_id in (select id from _details);

update incentives set payroll_period_id = null, updated_at = now()
 where payroll_period_id in (select id from _target);
update loan_payments set payroll_period_id = null, payroll_detail_id = null
 where payroll_period_id in (select id from _target) or payroll_detail_id in (select id from _details);
update bonuses set payroll_detail_id = null, updated_at = now() where payroll_detail_id in (select id from _details);
update commissions set payroll_detail_id = null, updated_at = now() where payroll_detail_id in (select id from _details);

-- payroll_details, payroll_history, payroll_notes y payroll_payment_receipts se borran en cascada.
delete from payroll_periods where id in (select id from _target);

select 'borradas' as resultado, count(*) from fix_backup.prueba_no_usar_period;
commit;

-- ============ 3) COMPROBAR (solo lectura) ============
-- begin read only;
-- select count(*) as debe_ser_0 from payroll_periods where period_name ilike 'PRUEBA%no usar%';
-- select table_name, count(*) from fix_backup.prueba_no_usar_links group by 1;  -- lo que se soltó
-- rollback;

-- ============ REVERSIÓN ============
-- begin;
-- insert into payroll_periods  select * from fix_backup.prueba_no_usar_period;
-- insert into payroll_details  select * from fix_backup.prueba_no_usar_details;
-- insert into payroll_history  select * from fix_backup.prueba_no_usar_history;
-- update incentives i set payroll_period_id = b.payroll_period_id from fix_backup.prueba_no_usar_links b
--  where b.table_name = 'incentives' and b.row_id = i.id;
-- update loan_payments l set payroll_period_id = b.payroll_period_id, payroll_detail_id = b.payroll_detail_id
--   from fix_backup.prueba_no_usar_links b where b.table_name = 'loan_payments' and b.row_id = l.id;
-- update bonuses x set payroll_detail_id = b.payroll_detail_id from fix_backup.prueba_no_usar_links b
--  where b.table_name = 'bonuses' and b.row_id = x.id;
-- update commissions x set payroll_detail_id = b.payroll_detail_id from fix_backup.prueba_no_usar_links b
--  where b.table_name = 'commissions' and b.row_id = x.id;
-- commit;
