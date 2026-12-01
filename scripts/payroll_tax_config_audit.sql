-- Tasas de impuestos de nómina: bitácora detallada + cambio controlado.
-- NO ejecutado automáticamente. Correr manualmente tras revisión de finanzas.
--
-- 1) Permite dos acciones nuevas en payroll_audit_log:
--    - tax_config_inherited: tasas copiadas al crear la nómina (no requiere motivo).
--    - tax_config_changed:   cambio manual de tasas (requiere motivo de 5+ caracteres).
-- 2) payroll_set_tax_config(): única vía para guardar tasas; registra antes/después,
--    nómina de origen y correo del usuario en la bitácora (inmutable).
--
-- Reversión al final del archivo.

begin;

alter table public.payroll_audit_log drop constraint if exists payroll_audit_log_action_check;
alter table public.payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected', 'tax_config_inherited', 'tax_config_changed'
]::text[]));

alter table public.payroll_audit_log drop constraint if exists payroll_audit_reason_required;
alter table public.payroll_audit_log add constraint payroll_audit_reason_required check (
  action = any (array['payment_date_set', 'reconciled', 'unreconciled', 'tax_config_inherited']::text[])
  or length(btrim(coalesce(reason, ''))) >= 5
);

create or replace function public.payroll_set_tax_config(
  p_period uuid,
  p_config jsonb,
  p_kind text,
  p_reason text default null,
  p_source_period uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user   uuid := auth.uid();
  v_period payroll_periods%rowtype;
  v_source payroll_periods%rowtype;
  v_email  text;
  v_new    jsonb;
  v_tax    numeric := coalesce((p_config->>'taxRate')::numeric, 0);
  v_imss   numeric := coalesce((p_config->>'imssRate')::numeric, 0);
  v_isr    numeric := coalesce((p_config->>'isrRate')::numeric, 0);
  v_other  numeric := coalesce((p_config->>'otherDeductions')::numeric, 0);
begin
  if v_user is null then raise exception 'Sesión requerida'; end if;

  -- Mismo acceso que hoy tiene la pantalla de nómina para modificar/recalcular,
  -- sin incluir payroll_own ni payroll_subordinates (solo consulta propia o de equipo).
  if not exists (
    select 1
    from users u
    join roles r on r.id = u.role_id
    where u.id = v_user
      and (
        r.name = 'superadmin'
        or exists (
          select 1
          from role_permissions rp
          join permissions p on p.id = rp.permission_id
          where rp.role_id = r.id
            and p.module in ('payroll', 'payroll_all')
        )
      )
  ) then
    raise exception 'Sin permiso para cambiar las tasas de nómina';
  end if;
  if p_kind not in ('inherited', 'changed') then raise exception 'Tipo de cambio inválido'; end if;

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status = 'paid' then
    raise exception 'La nómina ya está pagada: no se pueden cambiar las tasas';
  end if;
  if p_kind = 'inherited' and v_period.tax_config is not null then
    raise exception 'La nómina ya tiene tasas guardadas; usa un cambio con motivo';
  end if;

  if v_tax not between 0 and 100 or v_imss not between 0 and 100 or v_isr not between 0 and 100 then
    raise exception 'Las tasas deben estar entre 0 y 100';
  end if;
  if v_tax + v_imss + v_isr > 100 then raise exception 'La suma de tasas no puede superar 100%%'; end if;
  if v_other < 0 then raise exception 'Otras deducciones no puede ser negativo'; end if;

  v_new := jsonb_build_object('taxRate', v_tax, 'imssRate', v_imss, 'isrRate', v_isr, 'otherDeductions', v_other);

  if v_period.tax_config is not null
     and (v_period.tax_config->>'taxRate')::numeric = v_tax
     and (v_period.tax_config->>'imssRate')::numeric = v_imss
     and coalesce((v_period.tax_config->>'isrRate')::numeric, 0) = v_isr
     and coalesce((v_period.tax_config->>'otherDeductions')::numeric, 0) = v_other then
    return v_period.tax_config;
  end if;

  if p_source_period is not null then
    select * into v_source from payroll_periods where id = p_source_period;
  end if;
  select email into v_email from users where id = v_user;

  insert into payroll_audit_log (period_id, action, reason, before, after, user_id)
  values (
    p_period,
    case p_kind when 'inherited' then 'tax_config_inherited' else 'tax_config_changed' end,
    nullif(btrim(coalesce(p_reason, '')), ''),
    jsonb_build_object('tax_config', v_period.tax_config),
    jsonb_build_object(
      'tax_config', v_new,
      'total_rate', v_tax + v_imss + v_isr,
      'source_period_id', v_source.id,
      'source_period_name', v_source.period_name,
      'user_email', v_email
    ),
    v_user
  );

  update payroll_periods set tax_config = v_new, updated_at = now() where id = p_period;
  return v_new;
end $$;

revoke all on function public.payroll_set_tax_config(uuid, jsonb, text, text, uuid) from public, anon;
grant execute on function public.payroll_set_tax_config(uuid, jsonb, text, text, uuid) to authenticated;

commit;

-- Vista previa (solo lectura) después de aplicar:
-- select a.created_at, p.period_name, a.action, a.reason, a.before, a.after
--   from payroll_audit_log a join payroll_periods p on p.id = a.period_id
--  where a.action in ('tax_config_inherited', 'tax_config_changed')
--  order by a.created_at desc;

-- Reversión (solo si aún no hay filas con las acciones nuevas; la bitácora es inmutable):
-- begin;
-- drop function if exists public.payroll_set_tax_config(uuid, jsonb, text, text, uuid);
-- alter table public.payroll_audit_log drop constraint payroll_audit_log_action_check;
-- alter table public.payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
--   'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
--   'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
--   'period_payment_date_corrected']::text[]));
-- alter table public.payroll_audit_log drop constraint payroll_audit_reason_required;
-- alter table public.payroll_audit_log add constraint payroll_audit_reason_required check (
--   action = any (array['payment_date_set', 'reconciled', 'unreconciled']::text[])
--   or length(btrim(coalesce(reason, ''))) >= 5);
-- commit;
