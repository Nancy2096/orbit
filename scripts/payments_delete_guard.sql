-- Solo superadmin y finanzas pueden borrar abonos (payments) desde la app.
-- No modifica datos: solo crea una función y un trigger BEFORE DELETE.
--
-- Quién se revisa:
--   - Peticiones de la app (rol JWT 'authenticated' o 'anon'): el usuario de auth.uid()
--     debe estar activo y tener rol superadmin o finanzas; si no, se rechaza.
--   - Conexiones de servidor (service_role o conexión directa a Postgres, usadas por los
--     scripts de corrección): no se bloquean.
--
-- Se usa auth.role() y no current_user porque dentro de SECURITY DEFINER current_user
-- es el dueño de la función, no quien hizo la petición.

create or replace function public.payments_can_delete(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.users u
    join public.roles r on r.id = u.role_id
    where u.id = p_user
      and coalesce(u.is_active, true)
      and r.name in ('superadmin', 'finanzas')
  )
$$;

create or replace function public.payments_delete_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') in ('authenticated', 'anon') then
    if auth.uid() is null or not public.payments_can_delete(auth.uid()) then
      raise exception 'Solo superadmin y finanzas pueden borrar abonos'
        using errcode = '42501';
    end if;
  end if;
  return old;
end;
$$;

revoke all on function public.payments_can_delete(uuid) from public, anon, authenticated;
revoke all on function public.payments_delete_guard() from public, anon, authenticated;

-- El prefijo 00 hace que corra antes que los demás triggers BEFORE DELETE (comisión, historial).
drop trigger if exists payments_00_delete_guard on public.payments;
create trigger payments_00_delete_guard
  before delete on public.payments
  for each row execute function public.payments_delete_guard();
