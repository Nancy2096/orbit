-- APLICAR: cierra la escritura del navegador en public.bank_movements.
-- Ejecutar SOLO después de desplegar a producción la rama
-- v0/proteger-movimientos-bancarios (rutas de gastos, movimientos manuales,
-- cuentas bancarias y nómina). Si se aplica antes, esas pantallas fallan al guardar.
--
-- Revertir con 3_revertir.sql.

begin;

revoke insert, update, delete, truncate, trigger, references
  on table public.bank_movements from authenticated, anon;

drop policy if exists bank_movements_insert on public.bank_movements;
drop policy if exists bank_movements_update on public.bank_movements;
drop policy if exists bank_movements_delete on public.bank_movements;

-- Verificación: authenticated debe aparecer solo con SELECT; anon no debe aparecer.
select grantee, string_agg(privilege_type, ',' order by privilege_type) as permisos
  from information_schema.role_table_grants
 where table_schema = 'public' and table_name = 'bank_movements'
   and grantee in ('anon', 'authenticated')
 group by grantee;

-- Verificación: solo debe quedar bank_movements_select.
select policyname, cmd
  from pg_policies
 where schemaname = 'public' and tablename = 'bank_movements';

commit;
