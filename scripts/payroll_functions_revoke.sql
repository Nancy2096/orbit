-- Quita el acceso directo (PostgREST /rpc) a las funciones internas y de
-- conciliación de nómina para usuarios con sesión y anónimos.
--
-- Por qué: varias son SECURITY DEFINER y reciben p_user como parámetro sin
-- compararlo con auth.uid(), así que un usuario con sesión podía llamarlas
-- haciéndose pasar por otro. La app ya las usa sólo desde el servidor con la
-- clave de servicio (lib/payroll-reconciliation-server.ts y
-- app/api/payroll/[id]/reconciliation/route.ts), y las internas
-- (_payroll_*) sólo las llaman otras funciones SECURITY DEFINER, que corren
-- como su dueño (postgres) y no dependen de estos permisos.
--
-- Se conserva el acceso de authenticated a:
--   * payroll_set_tax_config: la usa el navegador y valida auth.uid().
--   * funciones de trigger: no se pueden invocar directamente.
--
-- Nota: CREATE OR REPLACE conserva estos permisos; un DROP + CREATE los
-- restablecería a los de Supabase por defecto y habría que repetir este script.

begin;

revoke execute on function public._payroll_recompute_totals(uuid) from public, anon, authenticated;
revoke execute on function public._payroll_release_staff_items(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.can_manage_paid_payroll(uuid, text) from public, anon, authenticated;
revoke execute on function public.payroll_cancel_period_payment(uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.payroll_cancel_staff_payment(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.payroll_edit_paid_entry(uuid, uuid, jsonb, text, uuid) from public, anon, authenticated;
revoke execute on function public.payroll_sync_staff_movement(uuid, uuid, uuid, date, uuid, numeric, jsonb, text, text) from public, anon, authenticated;
revoke execute on function public.payroll_is_legacy(uuid) from public, anon, authenticated;
revoke execute on function public.payroll_correct_payment_date(uuid, date, text, uuid) from public, anon, authenticated;

grant execute on function public._payroll_recompute_totals(uuid) to service_role;
grant execute on function public._payroll_release_staff_items(uuid, uuid) to service_role;
grant execute on function public.can_manage_paid_payroll(uuid, text) to service_role;
grant execute on function public.payroll_cancel_period_payment(uuid, text, uuid) to service_role;
grant execute on function public.payroll_cancel_staff_payment(uuid, uuid, text, uuid) to service_role;
grant execute on function public.payroll_edit_paid_entry(uuid, uuid, jsonb, text, uuid) to service_role;
grant execute on function public.payroll_sync_staff_movement(uuid, uuid, uuid, date, uuid, numeric, jsonb, text, text) to service_role;
grant execute on function public.payroll_is_legacy(uuid) to service_role;
grant execute on function public.payroll_correct_payment_date(uuid, date, text, uuid) to service_role;

commit;

-- Verificación
-- select p.proname,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') svc_exec
-- from pg_proc p join pg_namespace n on n.oid = p.pronamespace
-- where n.nspname = 'public' and (p.proname like '%payroll%' or p.proname = 'can_manage_paid_payroll')
-- order by 1;

-- Rollback (restaura el acceso anterior de authenticated; payroll_correct_payment_date ya estaba sin él)
-- grant execute on function public._payroll_recompute_totals(uuid) to authenticated;
-- grant execute on function public._payroll_release_staff_items(uuid, uuid) to authenticated;
-- grant execute on function public.can_manage_paid_payroll(uuid, text) to authenticated;
-- grant execute on function public.payroll_cancel_period_payment(uuid, text, uuid) to authenticated;
-- grant execute on function public.payroll_cancel_staff_payment(uuid, uuid, text, uuid) to authenticated;
-- grant execute on function public.payroll_edit_paid_entry(uuid, uuid, jsonb, text, uuid) to authenticated;
-- grant execute on function public.payroll_sync_staff_movement(uuid, uuid, uuid, date, uuid, numeric, jsonb, text, text) to authenticated;
-- grant execute on function public.payroll_is_legacy(uuid) to authenticated;
