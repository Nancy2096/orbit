-- Permiso payroll.edit_payment_date: SOLO cambia la fecha de pago de nóminas pagadas.
-- No toca montos. payroll.edit_paid se queda igual y no se otorga a nadie.
--
-- 1) Alta del permiso en el catálogo.
-- 2) Bitácora: nueva acción 'period_payment_date_corrected' (motivo obligatorio).
-- 3) payroll_correct_payment_date: nóminas del esquema anterior (un movimiento por banco).
--    Cambia payroll_periods.payment_date y movement_date de sus movimientos; montos intactos.
-- 4) payroll_sync_staff_movement: la corrección de fecha por colaborador (esquema nuevo)
--    acepta payroll.edit_payment_date además de payroll.edit_paid. Resto sin cambios.
-- 5) Otorga payroll.edit_payment_date a administracion.finanzas@agency4realestate.com.
--
-- Todo en una transacción. Idempotente.

begin;

-- 1) Catálogo
insert into user_permission_keys (key, description)
values ('payroll.edit_payment_date', 'Corregir la fecha de pago de nóminas pagadas (sin cambiar montos)')
on conflict (key) do nothing;

-- 2) Bitácora
alter table payroll_audit_log drop constraint if exists payroll_audit_log_action_check;
alter table payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected'
]));
-- payroll_audit_reason_required ya exige motivo (>= 5) para la acción nueva.

-- 3) Corrección de fecha de una nómina del esquema anterior
create or replace function public.payroll_correct_payment_date(
  p_period uuid, p_date date, p_reason text, p_user uuid
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_movs jsonb;
  v_count int;
  v_email text;
begin
  if not can_manage_paid_payroll(p_user, 'payroll.edit_payment_date') then
    raise exception 'Sin permiso para corregir la fecha de pago de una nómina pagada';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'El motivo debe tener al menos 5 caracteres';
  end if;
  if p_date is null then raise exception 'Fecha inválida'; end if;
  if p_date > (now() at time zone 'America/Mexico_City')::date then
    raise exception 'La fecha de pago no puede ser futura';
  end if;

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;
  if not payroll_is_legacy(p_period) then
    raise exception 'Esta nómina se concilia por colaborador: corrige la fecha en cada renglón';
  end if;

  perform 1 from bank_movements
   where source_type = 'payroll_period' and source_id = p_period
   for update;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'bank_account_id', m.bank_account_id,
           'amount', m.amount, 'movement_date', m.movement_date) order by m.amount desc), '[]'::jsonb)
    into v_movs
    from bank_movements m
   where m.source_type = 'payroll_period' and m.source_id = p_period;

  if v_period.payment_date = p_date
     and not exists (select 1 from jsonb_array_elements(v_movs) x
                     where (x->>'movement_date')::date is distinct from p_date) then
    raise exception 'La nómina y sus movimientos ya tienen esa fecha';
  end if;

  update bank_movements set movement_date = p_date
   where source_type = 'payroll_period' and source_id = p_period;
  get diagnostics v_count = row_count;

  update payroll_periods set payment_date = p_date, updated_at = now() where id = p_period;

  insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
  values (p_period, null, 'period_payment_date_corrected', btrim(p_reason),
          jsonb_build_object('payment_date', v_period.payment_date, 'movements', v_movs),
          jsonb_build_object('payment_date', p_date, 'movement_date', p_date, 'movements_updated', v_count),
          p_user);

  select email into v_email from users where id = p_user;
  insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name,
                          old_values, new_values)
  values (v_period.agency_id, p_user, v_email, 'update', 'payroll_payment_date', p_period, v_period.period_name,
          jsonb_build_object('payment_date', v_period.payment_date, 'movements', v_movs),
          jsonb_build_object('payment_date', p_date, 'movements_updated', v_count, 'reason', btrim(p_reason)));

  return jsonb_build_object('previous_date', v_period.payment_date, 'payment_date', p_date,
                            'movements_updated', v_count);
end $function$;

-- Solo el servidor (service_role) la invoca.
revoke all on function public.payroll_correct_payment_date(uuid, date, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_correct_payment_date(uuid, date, text, uuid) to service_role;

-- 4) Esquema nuevo: misma función, solo cambia la validación de permiso al corregir la fecha.
create or replace function public.payroll_sync_staff_movement(
  p_period uuid, p_staff uuid, p_user uuid,
  p_payment_date date default null::date, p_bank_account_id uuid default null::uuid,
  p_amount numeric default null::numeric, p_breakdown jsonb default null::jsonb,
  p_description text default null::text, p_reason text default null::text
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_pay payroll_staff_payments%rowtype;
  v_has_receipt boolean;
  v_old_mov bank_movements%rowtype;
  v_new_mov uuid;
  v_agency uuid;
begin
  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;
  if payroll_is_legacy(p_period) then
    raise exception 'Nómina pagada con el esquema anterior: no se concilia por colaborador';
  end if;

  insert into payroll_staff_payments (period_id, staff_id, updated_by)
  values (p_period, p_staff, p_user)
  on conflict (period_id, staff_id) do nothing;
  select * into v_pay from payroll_staff_payments
   where period_id = p_period and staff_id = p_staff for update;
  if v_pay.status = 'cancelled' then raise exception 'El pago de este colaborador está cancelado'; end if;

  -- Fecha real de pago
  if p_payment_date is not null and p_payment_date is distinct from v_pay.actual_payment_date then
    if v_pay.actual_payment_date is not null then
      if not (can_manage_paid_payroll(p_user, 'payroll.edit_payment_date')
              or can_manage_paid_payroll(p_user, 'payroll.edit_paid')) then
        raise exception 'Sin permiso para corregir la fecha de una nómina pagada';
      end if;
      insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
      values (p_period, p_staff, 'payment_date_corrected', p_reason,
              jsonb_build_object('actual_payment_date', v_pay.actual_payment_date),
              jsonb_build_object('actual_payment_date', p_payment_date), p_user);
    else
      insert into payroll_audit_log (period_id, staff_id, action, after, user_id)
      values (p_period, p_staff, 'payment_date_set',
              jsonb_build_object('actual_payment_date', p_payment_date), p_user);
    end if;
    update payroll_staff_payments set actual_payment_date = p_payment_date, updated_by = p_user
     where id = v_pay.id returning * into v_pay;
  end if;

  select exists (select 1 from payroll_payment_receipts where period_id = p_period and staff_id = p_staff)
    into v_has_receipt;

  -- Quitar el movimiento anterior (se vuelve a crear si aplica).
  if v_pay.bank_movement_id is not null then
    select * into v_old_mov from bank_movements where id = v_pay.bank_movement_id;
    update payroll_staff_payments set bank_movement_id = null, status = 'pending', updated_by = p_user
     where id = v_pay.id;
    delete from bank_movements where id = v_old_mov.id;
  end if;

  if v_has_receipt and v_pay.actual_payment_date is not null
     and p_bank_account_id is not null and coalesce(p_amount, 0) > 0 then
    select agency_id into v_agency from bank_accounts where id = p_bank_account_id and is_active;
    if not found then raise exception 'Cuenta bancaria no encontrada o inactiva'; end if;

    insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description,
                                reference, movement_date, source_type, source_id, staff_id, created_by, breakdown)
    values (p_bank_account_id, v_agency, 'salida', 'nomina', round(p_amount, 2),
            coalesce(p_description, 'Pago de nómina ' || v_period.period_name), v_period.period_name,
            v_pay.actual_payment_date, 'payroll_staff_payment', v_pay.id, p_staff, p_user, p_breakdown)
    returning id into v_new_mov;

    update payroll_staff_payments set bank_movement_id = v_new_mov, status = 'reconciled', updated_by = p_user
     where id = v_pay.id;

    if v_old_mov.id is null then
      insert into payroll_audit_log (period_id, staff_id, action, after, user_id)
      values (p_period, p_staff, 'reconciled',
              jsonb_build_object('bank_account_id', p_bank_account_id, 'amount', round(p_amount, 2),
                                 'movement_date', v_pay.actual_payment_date), p_user);
    end if;
    return jsonb_build_object('status', 'reconciled', 'movement_id', v_new_mov);
  end if;

  if v_old_mov.id is not null then
    insert into payroll_audit_log (period_id, staff_id, action, before, user_id)
    values (p_period, p_staff, 'unreconciled', to_jsonb(v_old_mov), p_user);
  end if;
  return jsonb_build_object('status', 'pending', 'movement_id', null);
end $function$;

-- 5) Otorgar a la cuenta de finanzas (registrado como otorgado por Nancy Hernandez).
do $$
declare
  v_granter uuid;
  v_user uuid;
begin
  select id into v_granter from users where email = 'nancy@agency4realestate.com';
  select id into v_user from users where email = 'administracion.finanzas@agency4realestate.com';
  if v_granter is null or v_user is null then
    raise exception 'No se encontró la cuenta de Nancy o la de finanzas';
  end if;
  insert into user_permissions (user_id, permission_key, granted_by, notes)
  select v_user, 'payroll.edit_payment_date', v_granter,
         'Solicitado por finanzas: corregir fecha de pago de nóminas pagadas. Cuenta compartida.'
  where not exists (
    select 1 from user_permissions
     where user_id = v_user and permission_key = 'payroll.edit_payment_date' and revoked_at is null
  );
end $$;

commit;

-- Reversión (no se ejecuta):
-- begin;
-- update user_permissions set revoked_at = now(), revoked_by = (select id from users where email = 'nancy@agency4realestate.com')
--  where permission_key = 'payroll.edit_payment_date' and revoked_at is null;
-- drop function if exists public.payroll_correct_payment_date(uuid, date, text, uuid);
-- -- payroll_sync_staff_movement: volver a la validación solo con 'payroll.edit_paid'.
-- -- La restricción de la bitácora se deja ampliada si ya hay filas 'period_payment_date_corrected'.
-- commit;
