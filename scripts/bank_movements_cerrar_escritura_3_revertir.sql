-- REVERTIR: devuelve a public.bank_movements los permisos y políticas que tenía
-- antes de 2_aplicar.sql (estado tomado de la base el 9/12/2026).

begin;

grant insert, update, delete, truncate, trigger, references
  on table public.bank_movements to authenticated;

drop policy if exists bank_movements_insert on public.bank_movements;
drop policy if exists bank_movements_update on public.bank_movements;
drop policy if exists bank_movements_delete on public.bank_movements;

create policy bank_movements_insert on public.bank_movements
  for insert to public
  with check (auth.role() = 'authenticated');

create policy bank_movements_update on public.bank_movements
  for update to public
  using (auth.role() = 'authenticated');

create policy bank_movements_delete on public.bank_movements
  for delete to public
  using (auth.role() = 'authenticated');

-- Verificación: authenticated con todos los permisos y las cuatro políticas.
select grantee, string_agg(privilege_type, ',' order by privilege_type) as permisos
  from information_schema.role_table_grants
 where table_schema = 'public' and table_name = 'bank_movements'
   and grantee in ('anon', 'authenticated')
 group by grantee;

select policyname, cmd
  from pg_policies
 where schemaname = 'public' and tablename = 'bank_movements'
 order by policyname;

commit;
