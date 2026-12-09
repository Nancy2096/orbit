-- Corrección de fecha de pago POR COLABORADOR en nóminas pagadas. Nunca cambia montos totales.
--
-- 1) Bitácora: acciones nuevas (todas exigen motivo >= 5 por payroll_audit_reason_required).
-- 2) payroll_correct_staff_date: corrige la fecha de uno o varios colaboradores.
--    - Esquema nuevo (un movimiento por colaborador): SOLO actualiza la fecha del pago y de su
--      movimiento. No lo borra ni recalcula monto o banco.
--    - Esquema anterior (un movimiento por banco): separa la línea del colaborador del movimiento
--      agrupado en un movimiento propio (misma cuenta, misma nómina) con la fecha real. Verifica
--      que agrupado + separado = monto original, al centavo.
-- 3) payroll_revert_staff_date: revierte la corrección.
--    - Esquema anterior: vuelve a juntar la línea en el movimiento agrupado y borra el separado.
--    - Esquema nuevo: regresa a la fecha anterior a la última corrección.
-- 4) payroll_correct_payment_date (nómina completa, esquema anterior) solo mueve los movimientos
--    agrupados; los colaboradores separados conservan su fecha.
--
-- Todas exigen motivo y el nombre de quien hace el cambio (la cuenta de finanzas es compartida).
-- Todo en una transacción. Idempotente.

begin;

-- 1) Bitácora
alter table payroll_audit_log drop constraint if exists payroll_audit_log_action_check;
alter table payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected', 'tax_config_inherited', 'tax_config_changed',
  'staff_payment_date_split', 'staff_payment_date_unsplit', 'payment_date_reverted',
  'breakdown_lines_rebuilt', 'breakdown_lines_rebuild_reverted'
]));

-- Validaciones comunes
create or replace function public.payroll_check_date_correction(
  p_user uuid, p_date date, p_reason text, p_actor_name text, p_need_date boolean
) returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if not (can_manage_paid_payroll(p_user, 'payroll.edit_payment_date')
          or can_manage_paid_payroll(p_user, 'payroll.edit_paid')) then
    raise exception 'Sin permiso para corregir la fecha de una nómina pagada';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'El motivo debe tener al menos 5 caracteres';
  end if;
  if length(btrim(coalesce(p_actor_name, ''))) < 3 then
    raise exception 'Escribe el nombre de quien hace el cambio';
  end if;
  if p_need_date then
    if p_date is null then raise exception 'Fecha inválida'; end if;
    if p_date > (now() at time zone 'America/Mexico_City')::date then
      raise exception 'La fecha de pago no puede ser futura';
    end if;
  end if;
end $function$;

revoke all on function public.payroll_check_date_correction(uuid, date, text, text, boolean) from public, anon, authenticated;
grant execute on function public.payroll_check_date_correction(uuid, date, text, text, boolean) to service_role;

-- 2) Corregir fecha de un colaborador
create or replace function public.payroll_correct_staff_date(
  p_period uuid, p_staff uuid, p_date date, p_reason text, p_actor_name text, p_user uuid
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_pay payroll_staff_payments%rowtype;
  v_g bank_movements%rowtype;
  v_items jsonb;
  v_item jsonb;
  v_rest jsonb;
  v_sum numeric;
  v_amt numeric;
  v_matches int;
  v_new uuid;
  v_check numeric;
  v_old_mov_date date;
  v_before jsonb := '[]'::jsonb;
  v_after jsonb := '[]'::jsonb;
  v_result jsonb;
  v_action text;
  v_name text := btrim(coalesce(p_actor_name, ''));
  v_email text;
begin
  perform payroll_check_date_correction(p_user, p_date, p_reason, p_actor_name, true);

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;

  if payroll_is_legacy(p_period) then
    v_action := 'staff_payment_date_split';
    perform 1 from bank_movements
     where source_type = 'payroll_period' and source_id = p_period
     for update;

    if exists (select 1 from bank_movements
                where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff) then
      -- Ya separado: solo se mueve su fecha.
      if not exists (select 1 from bank_movements
                      where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff
                        and movement_date is distinct from p_date) then
        raise exception 'El colaborador ya tiene esa fecha';
      end if;
      select jsonb_agg(jsonb_build_object('id', id, 'amount', amount, 'movement_date', movement_date))
        into v_before
        from bank_movements
       where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff;
      update bank_movements set movement_date = p_date
       where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff;
      select jsonb_agg(jsonb_build_object('id', id, 'amount', amount, 'movement_date', movement_date))
        into v_after
        from bank_movements
       where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff;
      v_result := jsonb_build_object('mode', 'date_only', 'movement_date', p_date);
      v_after := jsonb_build_object('movement_date', p_date, 'created_split', false, 'actor_name', v_name,
                                    'movements', v_after);
      v_before := jsonb_build_object('movements', v_before);
    else
      for v_g in
        select * from bank_movements
         where source_type = 'payroll_period' and source_id = p_period and staff_id is null
           and jsonb_typeof(breakdown->'items') = 'array'
           and exists (select 1 from jsonb_array_elements(breakdown->'items') x
                        where x->>'staff_id' = p_staff::text)
         order by amount desc
      loop
        v_items := v_g.breakdown->'items';

        select coalesce(sum((x->>'amount')::numeric), 0) into v_sum from jsonb_array_elements(v_items) x;
        if round(v_sum, 2) <> round(v_g.amount, 2) then
          raise exception 'El desglose del movimiento % no cuadra con su monto (% vs %)', v_g.id, v_sum, v_g.amount;
        end if;

        select count(*) into v_matches from jsonb_array_elements(v_items) x where x->>'staff_id' = p_staff::text;
        if v_matches <> 1 then
          raise exception 'El colaborador aparece % veces en el desglose del movimiento %', v_matches, v_g.id;
        end if;

        select x into v_item from jsonb_array_elements(v_items) t(x) where x->>'staff_id' = p_staff::text;
        v_amt := round((v_item->>'amount')::numeric, 2);
        if v_amt <= 0 then continue; end if;
        if v_amt > v_g.amount then raise exception 'Monto del colaborador mayor que el movimiento %', v_g.id; end if;

        select coalesce(jsonb_agg(x order by ord), '[]'::jsonb) into v_rest
          from jsonb_array_elements(v_items) with ordinality t(x, ord)
         where (x->>'staff_id') is distinct from p_staff::text;

        update bank_movements
           set amount = round(v_g.amount - v_amt, 2),
               breakdown = jsonb_set(v_g.breakdown, '{items}', v_rest)
         where id = v_g.id;

        insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description,
                                    reference, movement_date, source_type, source_id, staff_id, created_by, breakdown)
        values (v_g.bank_account_id, v_g.agency_id, v_g.movement_type, v_g.category, v_amt,
                'Pago de nómina ' || v_period.period_name || ' · ' || coalesce(v_item->>'name', 'Colaborador'),
                v_g.reference, p_date, 'payroll_period', p_period, p_staff, p_user,
                jsonb_build_object('source', coalesce(v_g.breakdown->>'source', 'registro'),
                                   'bank_code', v_g.breakdown->>'bank_code',
                                   'items', jsonb_build_array(v_item),
                                   'split_from', v_g.id))
        returning id into v_new;

        select sum(amount) into v_check from bank_movements where id in (v_g.id, v_new);
        if round(v_check, 2) <> round(v_g.amount, 2) then
          raise exception 'La separación no cuadra con el monto original (% vs %)', v_check, v_g.amount;
        end if;

        v_before := v_before || jsonb_build_object('grouped_id', v_g.id, 'amount', v_g.amount,
                                                   'movement_date', v_g.movement_date);
        v_after := v_after || jsonb_build_object('split_id', v_new, 'grouped_id', v_g.id, 'amount', v_amt,
                                                 'grouped_amount', round(v_g.amount - v_amt, 2));
      end loop;

      if jsonb_array_length(v_after) = 0 then
        raise exception 'Esta nómina no tiene el desglose de este colaborador';
      end if;
      v_result := jsonb_build_object('mode', 'split', 'movements', v_after);
      v_before := jsonb_build_object('movements', v_before);
      v_after := jsonb_build_object('movement_date', p_date, 'created_split', true, 'actor_name', v_name,
                                    'movements', v_after);
    end if;
  else
    v_action := 'payment_date_corrected';
    select * into v_pay from payroll_staff_payments
     where period_id = p_period and staff_id = p_staff for update;
    if not found or v_pay.actual_payment_date is null then
      raise exception 'Este colaborador aún no tiene fecha real: captúrala en su renglón';
    end if;
    if v_pay.status = 'cancelled' then raise exception 'El pago de este colaborador está cancelado'; end if;
    if v_pay.actual_payment_date = p_date then raise exception 'El colaborador ya tiene esa fecha'; end if;

    if v_pay.bank_movement_id is not null then
      select movement_date into v_old_mov_date from bank_movements where id = v_pay.bank_movement_id for update;
      update bank_movements set movement_date = p_date where id = v_pay.bank_movement_id;
    end if;
    update payroll_staff_payments set actual_payment_date = p_date, updated_by = p_user where id = v_pay.id;

    v_before := jsonb_build_object('actual_payment_date', v_pay.actual_payment_date,
                                   'movement_id', v_pay.bank_movement_id, 'movement_date', v_old_mov_date);
    v_after := jsonb_build_object('actual_payment_date', p_date, 'movement_id', v_pay.bank_movement_id,
                                  'actor_name', v_name);
    v_result := jsonb_build_object('mode', 'date_only', 'movement_date', p_date);
  end if;

  insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
  values (p_period, p_staff, v_action, btrim(p_reason), v_before, v_after, p_user);

  select email into v_email from users where id = p_user;
  insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name,
                          old_values, new_values)
  values (v_period.agency_id, p_user, v_email, 'update', 'payroll_staff_payment_date', p_period,
          v_period.period_name, v_before || jsonb_build_object('staff_id', p_staff),
          v_after || jsonb_build_object('staff_id', p_staff, 'reason', btrim(p_reason)));

  return v_result;
end $function$;

revoke all on function public.payroll_correct_staff_date(uuid, uuid, date, text, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_correct_staff_date(uuid, uuid, date, text, text, uuid) to service_role;

-- 3) Revertir la corrección de un colaborador
create or replace function public.payroll_revert_staff_date(
  p_period uuid, p_staff uuid, p_reason text, p_actor_name text, p_user uuid
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_pay payroll_staff_payments%rowtype;
  v_split bank_movements%rowtype;
  v_g bank_movements%rowtype;
  v_items jsonb;
  v_sum numeric;
  v_last payroll_audit_log%rowtype;
  v_prev date;
  v_before jsonb := '[]'::jsonb;
  v_after jsonb := '[]'::jsonb;
  v_action text;
  v_name text := btrim(coalesce(p_actor_name, ''));
  v_email text;
begin
  perform payroll_check_date_correction(p_user, null, p_reason, p_actor_name, false);

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;

  if payroll_is_legacy(p_period) then
    v_action := 'staff_payment_date_unsplit';
    perform 1 from bank_movements
     where source_type = 'payroll_period' and source_id = p_period
     for update;

    for v_split in
      select * from bank_movements
       where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff
    loop
      select * into v_g from bank_movements
       where id = (v_split.breakdown->>'split_from')::uuid
         and source_type = 'payroll_period' and source_id = p_period and staff_id is null;
      if not found then
        raise exception 'No se encontró el movimiento agrupado original de %', v_split.id;
      end if;
      if exists (select 1 from jsonb_array_elements(v_g.breakdown->'items') x
                  where x->>'staff_id' = p_staff::text) then
        raise exception 'El colaborador ya está en el movimiento agrupado %', v_g.id;
      end if;

      select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) into v_items
        from jsonb_array_elements(coalesce(v_g.breakdown->'items', '[]'::jsonb)
                                  || coalesce(v_split.breakdown->'items', '[]'::jsonb)) x;
      select coalesce(sum((x->>'amount')::numeric), 0) into v_sum from jsonb_array_elements(v_items) x;
      if round(v_sum, 2) <> round(v_g.amount + v_split.amount, 2) then
        raise exception 'Al juntar, el desglose no cuadra (% vs %)', v_sum, v_g.amount + v_split.amount;
      end if;

      update bank_movements
         set amount = round(v_g.amount + v_split.amount, 2),
             breakdown = jsonb_set(v_g.breakdown, '{items}', v_items)
       where id = v_g.id;
      delete from bank_movements where id = v_split.id;

      v_before := v_before || jsonb_build_object('split_id', v_split.id, 'amount', v_split.amount,
                                                 'movement_date', v_split.movement_date,
                                                 'grouped_id', v_g.id, 'grouped_amount', v_g.amount);
      v_after := v_after || jsonb_build_object('grouped_id', v_g.id,
                                               'grouped_amount', round(v_g.amount + v_split.amount, 2),
                                               'movement_date', v_g.movement_date);
    end loop;

    if jsonb_array_length(v_before) = 0 then
      raise exception 'Este colaborador no tiene una corrección de fecha que revertir';
    end if;
    v_before := jsonb_build_object('movements', v_before);
    v_after := jsonb_build_object('movements', v_after, 'actor_name', v_name);
  else
    v_action := 'payment_date_reverted';
    select * into v_pay from payroll_staff_payments
     where period_id = p_period and staff_id = p_staff for update;
    if not found then raise exception 'Este colaborador no tiene una corrección de fecha que revertir'; end if;
    if v_pay.status = 'cancelled' then raise exception 'El pago de este colaborador está cancelado'; end if;

    select * into v_last from payroll_audit_log
     where period_id = p_period and staff_id = p_staff
       and action in ('payment_date_set', 'payment_date_corrected', 'payment_date_reverted')
     order by created_at desc limit 1;
    if not found or v_last.action <> 'payment_date_corrected' then
      raise exception 'Este colaborador no tiene una corrección de fecha que revertir';
    end if;
    if (v_last.after->>'actual_payment_date')::date is distinct from v_pay.actual_payment_date then
      raise exception 'La fecha cambió después de la última corrección; no se puede revertir';
    end if;
    v_prev := (v_last.before->>'actual_payment_date')::date;
    if v_prev is null then raise exception 'La corrección no tiene fecha anterior registrada'; end if;

    if v_pay.bank_movement_id is not null then
      update bank_movements set movement_date = v_prev where id = v_pay.bank_movement_id;
    end if;
    update payroll_staff_payments set actual_payment_date = v_prev, updated_by = p_user where id = v_pay.id;

    v_before := jsonb_build_object('actual_payment_date', v_pay.actual_payment_date,
                                   'movement_id', v_pay.bank_movement_id);
    v_after := jsonb_build_object('actual_payment_date', v_prev, 'movement_id', v_pay.bank_movement_id,
                                  'reverted_audit_id', v_last.id, 'actor_name', v_name);
  end if;

  insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id)
  values (p_period, p_staff, v_action, btrim(p_reason), v_before, v_after, p_user);

  select email into v_email from users where id = p_user;
  insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name,
                          old_values, new_values)
  values (v_period.agency_id, p_user, v_email, 'update', 'payroll_staff_payment_date', p_period,
          v_period.period_name, v_before || jsonb_build_object('staff_id', p_staff),
          v_after || jsonb_build_object('staff_id', p_staff, 'reason', btrim(p_reason), 'reverted', true));

  return jsonb_build_object('action', v_action, 'after', v_after);
end $function$;

revoke all on function public.payroll_revert_staff_date(uuid, uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_revert_staff_date(uuid, uuid, text, text, uuid) to service_role;

-- 4) Nómina completa (esquema anterior): solo movimientos agrupados (staff_id is null).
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
   where m.source_type = 'payroll_period' and m.source_id = p_period and m.staff_id is null;

  if v_period.payment_date = p_date
     and not exists (select 1 from jsonb_array_elements(v_movs) x
                     where (x->>'movement_date')::date is distinct from p_date) then
    raise exception 'La nómina y sus movimientos ya tienen esa fecha';
  end if;

  update bank_movements set movement_date = p_date
   where source_type = 'payroll_period' and source_id = p_period and staff_id is null;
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

revoke all on function public.payroll_correct_payment_date(uuid, date, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_correct_payment_date(uuid, date, text, uuid) to service_role;

-- Verificación dentro de la transacción: si algún rol con sesión o anónimo conserva acceso, se aborta todo.
do $verify$
declare
  v_fn regprocedure;
  v_role text;
begin
  foreach v_fn in array array[
    'public.payroll_check_date_correction(uuid, date, text, text, boolean)'::regprocedure,
    'public.payroll_correct_staff_date(uuid, uuid, date, text, text, uuid)'::regprocedure,
    'public.payroll_revert_staff_date(uuid, uuid, text, text, uuid)'::regprocedure,
    'public.payroll_correct_payment_date(uuid, date, text, uuid)'::regprocedure
  ] loop
    foreach v_role in array array['authenticated', 'anon'] loop
      if has_function_privilege(v_role, v_fn, 'EXECUTE') then
        raise exception '% todavía puede ejecutar %', v_role, v_fn;
      end if;
    end loop;
    if not has_function_privilege('service_role', v_fn, 'EXECUTE') then
      raise exception 'service_role no puede ejecutar %', v_fn;
    end if;
  end loop;
end $verify$;

commit;

-- Reversión de la migración (no se ejecuta). Antes, revertir con payroll_revert_staff_date
-- cualquier colaborador separado, para no dejar movimientos con staff_id en nóminas anteriores.
-- begin;
-- drop function if exists public.payroll_correct_staff_date(uuid, uuid, date, text, text, uuid);
-- drop function if exists public.payroll_revert_staff_date(uuid, uuid, text, text, uuid);
-- drop function if exists public.payroll_check_date_correction(uuid, date, text, text, boolean);
-- -- payroll_correct_payment_date: volver a la versión de scripts/payroll_payment_date_permission.sql.
-- -- La restricción de la bitácora se deja ampliada si ya hay filas con las acciones nuevas.
-- commit;
