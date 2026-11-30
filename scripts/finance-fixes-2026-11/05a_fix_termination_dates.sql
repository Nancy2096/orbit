-- 05a · Fecha real de baja de 3 colaboradores (hoy todos tienen 30/09/2026)
-- NO EJECUTAR sin aprobación de finanzas. Va junto con el script de agosto (05b),
-- que está detenido: ver la nota en el PR.
--
-- Efecto en nóminas pagadas:
-- - Las que tienen snapshot guardado (2da agosto en adelante) no cambian.
-- - 2nda Julio y 1ra Agosto no tienen líneas guardadas y se reconstruyen en vivo,
--   filtrando por fecha de baja: al aplicar esto los tres dejan de aparecer ahí
--   y el total recalculado en pantalla baja. El total registrado no cambia.

-- ── VISTA PREVIA (solo lectura) ─────────────────────────────────────────────
with fix(first_name_like, last_name_like, real_date) as (values
  ('Valentina%', 'Garc%', date '2026-05-06'),
  ('Nestor%', 'Torres%', date '2026-06-10'),
  ('Bryan%', '%', date '2026-07-01'))
select s.id, s.first_name, s.last_name, s.employment_status, s.is_active,
       s.status_change_date as fecha_actual, f.real_date as fecha_real
from fix f join staff s on s.first_name ilike f.first_name_like and s.last_name ilike f.last_name_like
  and s.status_change_date = '2026-09-30' and s.is_active = false
order by f.real_date;

-- ── APLICAR ─────────────────────────────────────────────────────────────────
begin;
create schema if not exists fix_backup;

create temp table term_fix on commit drop as
with fix(first_name_like, last_name_like, real_date) as (values
  ('Valentina%', 'Garc%', date '2026-05-06'),
  ('Nestor%', 'Torres%', date '2026-06-10'),
  ('Bryan%', '%', date '2026-07-01'))
select s.id, f.real_date
from fix f join staff s on s.first_name ilike f.first_name_like and s.last_name ilike f.last_name_like
  and s.status_change_date = '2026-09-30' and s.is_active = false;

do $$
begin
  if (select count(*) from term_fix) <> 3 or (select count(distinct id) from term_fix) <> 3 then
    raise exception 'Se esperaban exactamente 3 colaboradores; revisar la vista previa';
  end if;
end $$;

create table fix_backup.term_dates as
  select id, status_change_date, updated_at from staff where id in (select id from term_fix);

update staff s set status_change_date = t.real_date, updated_at = now()
from term_fix t where s.id = t.id;

select first_name, last_name, status_change_date from staff where id in (select id from term_fix);
commit;

-- ── REVERSIÓN ───────────────────────────────────────────────────────────────
-- begin;
-- update staff s set status_change_date = b.status_change_date, updated_at = now()
-- from fix_backup.term_dates b where s.id = b.id;
-- commit;
