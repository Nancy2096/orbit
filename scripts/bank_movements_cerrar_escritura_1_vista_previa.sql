-- VISTA PREVIA: cierra la escritura del navegador en public.bank_movements.
-- Corre todo dentro de una transacción y termina con ROLLBACK: no guarda nada.
--
-- Después del cambio, solo el servidor (service_role) puede crear, editar o
-- borrar movimientos. Los usuarios con sesión siguen pudiendo leerlos.

begin;

-- Estado actual
select 'antes' as momento, grantee,
       string_agg(privilege_type, ',' order by privilege_type) as permisos
  from information_schema.role_table_grants
 where table_schema = 'public' and table_name = 'bank_movements'
   and grantee in ('anon', 'authenticated')
 group by grantee;

select 'antes' as momento, policyname, cmd
  from pg_policies
 where schemaname = 'public' and tablename = 'bank_movements'
 order by policyname;

-- Mismo cambio que 2_aplicar.sql
revoke insert, update, delete, truncate, trigger, references
  on table public.bank_movements from authenticated, anon;

drop policy if exists bank_movements_insert on public.bank_movements;
drop policy if exists bank_movements_update on public.bank_movements;
drop policy if exists bank_movements_delete on public.bank_movements;

-- Estado resultante: authenticated debe quedar solo con SELECT,
-- y solo debe quedar la política bank_movements_select.
select 'despues' as momento, grantee,
       string_agg(privilege_type, ',' order by privilege_type) as permisos
  from information_schema.role_table_grants
 where table_schema = 'public' and table_name = 'bank_movements'
   and grantee in ('anon', 'authenticated')
 group by grantee;

select 'despues' as momento, policyname, cmd
  from pg_policies
 where schemaname = 'public' and tablename = 'bank_movements'
 order by policyname;

-- Prueba: un usuario con sesión ya no puede insertar.
set local role authenticated;
do $$
begin
  begin
    insert into public.bank_movements (movement_type, amount, movement_date, description)
    values ('egreso', 1, current_date, 'prueba cierre escritura');
    raise notice 'FALLA: authenticated todavía puede insertar';
  exception when insufficient_privilege then
    raise notice 'OK: authenticated ya no puede insertar';
  end;
end $$;
-- Y sí puede leer.
select 'lectura authenticated' as prueba, count(*) >= 0 as ok from public.bank_movements;
reset role;

rollback;
