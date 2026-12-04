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

-- finance_history no acepta incentivos; el registro queda en incentives.notes
-- (se conserva lo que ya tenga) y el estado previo completo en fix_backup.agata_incentive.
update incentives set amount = 5000.00,
  currency_id = (select id from currencies where code = 'MXN'),
  notes = concat_ws(E'\n', nullif(btrim(notes), ''),
    'Corrección 30/11/2026: monto capturado como USD 246.30 por error de moneda; el monto correcto es MXN 5,000.00. Autorizado por finanzas, aplicado por Nancy Hernandez.'),
  updated_at = now()
where incentive_number = 'INC-2026-0001';

select i.incentive_number, i.amount, c.code, i.notes from incentives i
join currencies c on c.id = i.currency_id where i.incentive_number = 'INC-2026-0001';
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- update incentives i set amount = b.amount, currency_id = b.currency_id,
--   notes = b.notes, updated_at = now()
-- from fix_backup.agata_incentive b where i.id = b.id;
-- commit;
