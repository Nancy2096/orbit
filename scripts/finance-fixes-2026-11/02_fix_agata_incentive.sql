-- 02 · Incentivo INC-2026-0001 (Ágata): USD 246.30 → MXN 5,000.00
-- NO EJECUTAR sin aprobación de finanzas. Orden: 2 de 5.
-- USD 246.30 era la conversión de $5,000 a 20.30. El préstamo PR-2026-0002 no se toca.

-- ── VISTA PREVIA (solo lectura) ─────────────────────────────────────────────
select i.incentive_number, i.amount, c.code as moneda, i.status, i.pay_in_payroll_date,
       i.payroll_period_id, 5000.00 as nuevo_monto, 'MXN' as nueva_moneda
from incentives i left join currencies c on c.id = i.currency_id
where i.incentive_number = 'INC-2026-0001';

-- ── APLICAR ─────────────────────────────────────────────────────────────────
begin;
create schema if not exists fix_backup;

do $$
begin
  if (select count(*) from incentives i join currencies c on c.id = i.currency_id
      where i.incentive_number = 'INC-2026-0001' and i.amount = 246.30 and c.code = 'USD'
        and i.payroll_period_id is null and i.paid_at is null) <> 1 then
    raise exception 'INC-2026-0001 cambió desde la revisión (monto, moneda o ya ligado a una nómina)';
  end if;
  if (select count(*) from currencies where code = 'MXN') <> 1 then
    raise exception 'No se encontró una única moneda MXN';
  end if;
end $$;

create table fix_backup.agata_incentive as
  select * from incentives where incentive_number = 'INC-2026-0001';

update incentives set amount = 5000.00,
  currency_id = (select id from currencies where code = 'MXN'),
  updated_at = now()
where incentive_number = 'INC-2026-0001';

insert into finance_history (entity_type, entity_id, action, description, details)
select 'incentive', id, 'edited',
  'Corrección: monto capturado en USD era la conversión de MXN 5,000.00 a 20.30',
  jsonb_build_object('changes', jsonb_build_array(
    jsonb_build_object('field', 'amount', 'from', '246.30', 'to', '5000.00'),
    jsonb_build_object('field', 'currency', 'from', 'USD', 'to', 'MXN')),
    'approved_by', 'finanzas')
from incentives where incentive_number = 'INC-2026-0001';

select i.incentive_number, i.amount, c.code from incentives i
join currencies c on c.id = i.currency_id where i.incentive_number = 'INC-2026-0001';
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- update incentives i set amount = b.amount, currency_id = b.currency_id, updated_at = now()
-- from fix_backup.agata_incentive b where i.id = b.id;
-- insert into finance_history (entity_type, entity_id, action, description, details)
-- select 'incentive', id, 'edited', 'Reversión de la corrección MXN 5,000.00',
--   jsonb_build_object('changes', jsonb_build_array(
--     jsonb_build_object('field', 'amount', 'from', '5000.00', 'to', '246.30'),
--     jsonb_build_object('field', 'currency', 'from', 'MXN', 'to', 'USD')))
-- from fix_backup.agata_incentive;
-- commit;
