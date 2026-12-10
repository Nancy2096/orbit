-- "Corregir pago" en nóminas pagadas: cambia fecha y/o banco de UN colaborador.
-- * Solo superadmin y finanzas (rol activo).
-- * Solo hacia una cuenta activa de la misma moneda y la misma agencia.
-- * Nunca cambia montos: verifica que el monto del movimiento y el total de la nómina queden iguales.
-- * Motivo (>= 5) y nombre de quien hace el cambio (>= 3) obligatorios.
-- * Historial en payroll_audit_log ('payment_corrected' / 'payment_correction_reverted') y audit_logs.
-- * No toca el flujo de marcar pagada ni payroll_sync_staff_movement.
-- * anon y authenticated NO pueden ejecutarlas; solo service_role (la API).
-- Reversión del despliegue: scripts/corregir_pago_nomina_revertir.sql

begin;

alter table public.payroll_audit_log drop constraint payroll_audit_log_action_check;
alter table public.payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected', 'tax_config_inherited', 'tax_config_changed',
  'staff_payment_date_split', 'staff_payment_date_unsplit', 'payment_date_reverted',
  'breakdown_lines_rebuilt', 'breakdown_lines_rebuild_reverted', 'exchange_rate_set',
  'exchange_rate_changed', 'exchange_rate_backfilled', 'bank_movement_account_corrected',
  'bank_movement_account_reverted',
  'payment_corrected', 'payment_correction_reverted'
]::text[]));

create or replace function public.payroll_check_payment_correction(p_user uuid, p_reason text, p_actor_name text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if not exists (
    select 1 from users u join roles r on r.id = u.role_id
     where u.id = p_user and coalesce(u.is_active, true) and r.name in ('superadmin', 'finanzas')
  ) then
    raise exception 'Solo superadmin y finanzas pueden corregir pagos de nómina';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'El motivo debe tener al menos 5 caracteres';
  end if;
  if length(btrim(coalesce(p_actor_name, ''))) < 3 then
    raise exception 'Escribe el nombre de quien hace el cambio';
  end if;
end $function$;

create or replace function public.payroll_correct_staff_payment(
  p_period uuid, p_staff uuid, p_date date, p_bank_account uuid,
  p_reason text, p_actor_name text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_pay payroll_staff_payments%rowtype;
  v_m bank_movements%rowtype;
  v_g bank_movements%rowtype;
  v_from bank_accounts%rowtype;
  v_to bank_accounts%rowtype;
  v_legacy boolean;
  v_n int;
  v_items jsonb;
  v_item jsonb;
  v_rest jsonb;
  v_sum numeric;
  v_amt numeric;
  v_new uuid;
  v_total_before numeric;
  v_total_after numeric;
  v_created_split boolean := false;
  v_grouped_id uuid;
  v_new_bank uuid;
  v_new_date date;
  v_before jsonb;
  v_after jsonb;
  v_name text := btrim(coalesce(p_actor_name, ''));
  v_email text;
begin
  perform payroll_check_payment_correction(p_user, p_reason, p_actor_name);
  if p_date is null and p_bank_account is null then
    raise exception 'Indica la nueva fecha o el nuevo banco';
  end if;
  if p_date is not null and p_date > (now() at time zone 'America/Mexico_City')::date then
    raise exception 'La fecha de pago no puede ser futura';
  end if;

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;
  v_legacy := payroll_is_legacy(p_period);

  if p_bank_account is not null then
    select * into v_to from bank_accounts where id = p_bank_account;
    if not found or not coalesce(v_to.is_active, true) then
      raise exception 'La cuenta destino no existe o está inactiva';
    end if;
  end if;

  if v_legacy then
    perform 1 from bank_movements where source_type = 'payroll_period' and source_id = p_period for update;
    select coalesce(sum(amount), 0) into v_total_before
      from bank_movements where source_type = 'payroll_period' and source_id = p_period;

    select count(*) into v_n from bank_movements
     where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff;
    if v_n > 1 then
      raise exception 'El colaborador tiene más de un movimiento separado en esta nómina; no se puede corregir aquí';
    elsif v_n = 1 then
      select * into v_m from bank_movements
       where source_type = 'payroll_period' and source_id = p_period and staff_id = p_staff;
    else
      select count(*) into v_n from bank_movements g
       where g.source_type = 'payroll_period' and g.source_id = p_period and g.staff_id is null
         and jsonb_typeof(g.breakdown->'items') = 'array'
         and exists (select 1 from jsonb_array_elements(g.breakdown->'items') x
                      where x->>'staff_id' = p_staff::text and (x->>'amount')::numeric > 0);
      if v_n = 0 then raise exception 'Esta nómina no tiene el desglose de este colaborador'; end if;
      if v_n > 1 then
        raise exception 'El colaborador aparece en varios bancos de esta nómina; no se puede corregir aquí';
      end if;
      select * into v_g from bank_movements g
       where g.source_type = 'payroll_period' and g.source_id = p_period and g.staff_id is null
         and jsonb_typeof(g.breakdown->'items') = 'array'
         and exists (select 1 from jsonb_array_elements(g.breakdown->'items') x
                      where x->>'staff_id' = p_staff::text and (x->>'amount')::numeric > 0);
      v_m := v_g;
    end if;
  else
    select * into v_pay from payroll_staff_payments
     where period_id = p_period and staff_id = p_staff for update;
    if not found or v_pay.actual_payment_date is null then
      raise exception 'Este colaborador aún no tiene fecha real: captúrala en su renglón';
    end if;
    if v_pay.status = 'cancelled' then raise exception 'El pago de este colaborador está cancelado'; end if;
    if v_pay.bank_movement_id is null then
      raise exception 'Este colaborador no tiene movimiento bancario (falta comprobante)';
    end if;
    select * into v_m from bank_movements where id = v_pay.bank_movement_id for update;
    if not found then raise exception 'No se encontró el movimiento bancario del colaborador'; end if;
    v_total_before := v_m.amount;
  end if;

  select * into v_from from bank_accounts where id = v_m.bank_account_id;
  if p_bank_account is not null then
    if v_to.currency_id is distinct from v_from.currency_id then
      raise exception 'Solo se puede cambiar a una cuenta de la misma moneda';
    end if;
    if v_to.agency_id is distinct from v_from.agency_id then
      raise exception 'Solo se puede cambiar a una cuenta de la misma agencia';
    end if;
  end if;
  v_new_bank := coalesce(p_bank_account, v_m.bank_account_id);
  v_new_date := coalesce(p_date, v_m.movement_date);
  if v_new_bank = v_m.bank_account_id and v_new_date = v_m.movement_date
     and (v_legacy or v_pay.actual_payment_date = v_new_date) then
    raise exception 'El colaborador ya tiene esa fecha y ese banco';
  end if;

  -- Esquema anterior sin separar: primero se separa su línea (mismo banco y fecha que el agrupado).
  if v_legacy and v_m.staff_id is null then
    v_items := v_g.breakdown->'items';
    select coalesce(sum((x->>'amount')::numeric), 0) into v_sum from jsonb_array_elements(v_items) x;
    if round(v_sum, 2) <> round(v_g.amount, 2) then
      raise exception 'El desglose del movimiento % no cuadra con su monto (% vs %)', v_g.id, v_sum, v_g.amount;
    end if;
    select count(*) into v_n from jsonb_array_elements(v_items) x where x->>'staff_id' = p_staff::text;
    if v_n <> 1 then
      raise exception 'El colaborador aparece % veces en el desglose del movimiento %', v_n, v_g.id;
    end if;
    select x into v_item from jsonb_array_elements(v_items) t(x) where x->>'staff_id' = p_staff::text;
    v_amt := round((v_item->>'amount')::numeric, 2);
    if v_amt > v_g.amount then raise exception 'Monto del colaborador mayor que el movimiento %', v_g.id; end if;

    select coalesce(jsonb_agg(x order by ord), '[]'::jsonb) into v_rest
      from jsonb_array_elements(v_items) with ordinality t(x, ord)
     where (x->>'staff_id') is distinct from p_staff::text;
    update bank_movements
       set amount = round(v_g.amount - v_amt, 2), breakdown = jsonb_set(v_g.breakdown, '{items}', v_rest)
     where id = v_g.id;
    insert into bank_movements (bank_account_id, agency_id, movement_type, category, amount, description,
                                reference, movement_date, source_type, source_id, staff_id, created_by, breakdown)
    values (v_g.bank_account_id, v_g.agency_id, v_g.movement_type, v_g.category, v_amt,
            'Pago de nómina ' || v_period.period_name || ' · ' || coalesce(v_item->>'name', 'Colaborador'),
            v_g.reference, v_g.movement_date, 'payroll_period', p_period, p_staff, p_user,
            jsonb_build_object('source', coalesce(v_g.breakdown->>'source', 'registro'),
                               'bank_code', v_g.breakdown->>'bank_code',
                               'items', jsonb_build_array(v_item),
                               'split_from', v_g.id))
    returning id into v_new;
    select * into v_m from bank_movements where id = v_new;
    v_created_split := true;
    v_grouped_id := v_g.id;
  end if;

  v_before := jsonb_build_object(
    'movement_id', v_m.id, 'amount', v_m.amount,
    'bank_account_id', v_m.bank_account_id, 'bank_name', v_from.bank_name,
    'movement_date', v_m.movement_date,
    'actual_payment_date', v_pay.actual_payment_date,
    'created_split', v_created_split, 'grouped_id', v_grouped_id);

  update bank_movements
     set bank_account_id = v_new_bank,
         agency_id = case when p_bank_account is not null then v_to.agency_id else agency_id end,
         movement_date = v_new_date
   where id = v_m.id;
  if not v_legacy then
    update payroll_staff_payments set actual_payment_date = v_new_date, updated_by = p_user where id = v_pay.id;
  end if;

  -- Montos intactos.
  if (select amount from bank_movements where id = v_m.id) <> v_m.amount then
    raise exception 'El monto del movimiento cambió; se deshace la corrección';
  end if;
  if v_legacy then
    select coalesce(sum(amount), 0) into v_total_after
      from bank_movements where source_type = 'payroll_period' and source_id = p_period;
  else
    select amount into v_total_after from bank_movements where id = v_m.id;
  end if;
  if round(v_total_after, 2) <> round(v_total_before, 2) then
    raise exception 'El total de la nómina cambió (% vs %); se deshace la corrección', v_total_after, v_total_before;
  end if;

  v_after := jsonb_build_object(
    'movement_id', v_m.id, 'amount', v_m.amount,
    'bank_account_id', v_new_bank,
    'bank_name', (select bank_name from bank_accounts where id = v_new_bank),
    'movement_date', v_new_date,
    'actual_payment_date', case when v_legacy then null else v_new_date end,
    'created_split', v_created_split, 'grouped_id', v_grouped_id,
    'actor_name', v_name);

  insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id, created_at)
  values (p_period, p_staff, 'payment_corrected', btrim(p_reason), v_before, v_after, p_user, clock_timestamp());

  select email into v_email from users where id = p_user;
  insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name,
                          old_values, new_values)
  values (v_period.agency_id, p_user, v_email, 'update', 'payroll_staff_payment', p_period,
          v_period.period_name, v_before || jsonb_build_object('staff_id', p_staff),
          v_after || jsonb_build_object('staff_id', p_staff, 'reason', btrim(p_reason)));

  return jsonb_build_object('mode', case when v_created_split then 'split' else 'update' end, 'after', v_after);
end $function$;

create or replace function public.payroll_revert_staff_payment(
  p_period uuid, p_staff uuid, p_reason text, p_actor_name text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_period payroll_periods%rowtype;
  v_pay payroll_staff_payments%rowtype;
  v_last payroll_audit_log%rowtype;
  v_m bank_movements%rowtype;
  v_g bank_movements%rowtype;
  v_legacy boolean;
  v_items jsonb;
  v_sum numeric;
  v_total_before numeric;
  v_total_after numeric;
  v_prev_bank uuid;
  v_prev_date date;
  v_before jsonb;
  v_after jsonb;
  v_name text := btrim(coalesce(p_actor_name, ''));
  v_email text;
begin
  perform payroll_check_payment_correction(p_user, p_reason, p_actor_name);

  select * into v_period from payroll_periods where id = p_period for update;
  if not found then raise exception 'Nómina no encontrada'; end if;
  if v_period.status <> 'paid' then raise exception 'La nómina no está pagada'; end if;
  v_legacy := payroll_is_legacy(p_period);

  select * into v_last from payroll_audit_log
   where period_id = p_period and staff_id = p_staff
     and action in ('payment_corrected', 'payment_correction_reverted',
                    'payment_date_set', 'payment_date_corrected', 'payment_date_reverted',
                    'staff_payment_date_split', 'staff_payment_date_unsplit',
                    'reconciled', 'unreconciled', 'bank_movement_account_corrected')
   order by created_at desc limit 1;
  if not found or v_last.action <> 'payment_corrected' then
    raise exception 'Este colaborador no tiene una corrección de pago que revertir';
  end if;
  v_prev_bank := (v_last.before->>'bank_account_id')::uuid;
  v_prev_date := (v_last.before->>'movement_date')::date;

  if v_legacy then
    perform 1 from bank_movements where source_type = 'payroll_period' and source_id = p_period for update;
    select coalesce(sum(amount), 0) into v_total_before
      from bank_movements where source_type = 'payroll_period' and source_id = p_period;
    select * into v_m from bank_movements
     where id = (v_last.after->>'movement_id')::uuid and source_type = 'payroll_period'
       and source_id = p_period and staff_id = p_staff;
    if not found then raise exception 'El movimiento corregido ya no existe; no se puede revertir'; end if;
  else
    select * into v_pay from payroll_staff_payments
     where period_id = p_period and staff_id = p_staff for update;
    if not found or v_pay.status = 'cancelled' or v_pay.bank_movement_id is null then
      raise exception 'El pago del colaborador cambió después de la corrección; no se puede revertir';
    end if;
    select * into v_m from bank_movements where id = v_pay.bank_movement_id for update;
    v_total_before := v_m.amount;
    if v_pay.actual_payment_date is distinct from (v_last.after->>'actual_payment_date')::date then
      raise exception 'La fecha cambió después de la corrección; no se puede revertir';
    end if;
  end if;

  if v_m.bank_account_id is distinct from (v_last.after->>'bank_account_id')::uuid
     or v_m.movement_date is distinct from (v_last.after->>'movement_date')::date
     or round(v_m.amount, 2) <> round((v_last.after->>'amount')::numeric, 2) then
    raise exception 'El movimiento cambió después de la corrección; no se puede revertir';
  end if;

  v_before := jsonb_build_object('movement_id', v_m.id, 'amount', v_m.amount,
                                 'bank_account_id', v_m.bank_account_id, 'movement_date', v_m.movement_date,
                                 'actual_payment_date', v_pay.actual_payment_date);

  if v_legacy and coalesce((v_last.after->>'created_split')::boolean, false) then
    -- La línea vuelve al movimiento agrupado original (que sigue en el banco anterior).
    select * into v_g from bank_movements
     where id = (v_last.after->>'grouped_id')::uuid and source_type = 'payroll_period'
       and source_id = p_period and staff_id is null;
    if not found then raise exception 'No se encontró el movimiento agrupado original'; end if;
    if v_g.bank_account_id is distinct from v_prev_bank then
      raise exception 'El movimiento agrupado cambió de banco; no se puede revertir';
    end if;
    if exists (select 1 from jsonb_array_elements(v_g.breakdown->'items') x where x->>'staff_id' = p_staff::text) then
      raise exception 'El colaborador ya está en el movimiento agrupado';
    end if;
    select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) into v_items
      from jsonb_array_elements(coalesce(v_g.breakdown->'items', '[]'::jsonb)
                                || coalesce(v_m.breakdown->'items', '[]'::jsonb)) x;
    select coalesce(sum((x->>'amount')::numeric), 0) into v_sum from jsonb_array_elements(v_items) x;
    if round(v_sum, 2) <> round(v_g.amount + v_m.amount, 2) then
      raise exception 'Al juntar, el desglose no cuadra (% vs %)', v_sum, v_g.amount + v_m.amount;
    end if;
    update bank_movements
       set amount = round(v_g.amount + v_m.amount, 2), breakdown = jsonb_set(v_g.breakdown, '{items}', v_items)
     where id = v_g.id;
    delete from bank_movements where id = v_m.id;
    v_after := jsonb_build_object('grouped_id', v_g.id, 'grouped_amount', round(v_g.amount + v_m.amount, 2),
                                  'bank_account_id', v_g.bank_account_id, 'movement_date', v_g.movement_date);
  else
    update bank_movements
       set bank_account_id = v_prev_bank,
           agency_id = (select agency_id from bank_accounts where id = v_prev_bank),
           movement_date = v_prev_date
     where id = v_m.id;
    if not v_legacy then
      update payroll_staff_payments
         set actual_payment_date = (v_last.before->>'actual_payment_date')::date, updated_by = p_user
       where id = v_pay.id;
    end if;
    v_after := jsonb_build_object('movement_id', v_m.id, 'bank_account_id', v_prev_bank,
                                  'movement_date', v_prev_date,
                                  'actual_payment_date', v_last.before->>'actual_payment_date');
  end if;

  if v_legacy then
    select coalesce(sum(amount), 0) into v_total_after
      from bank_movements where source_type = 'payroll_period' and source_id = p_period;
  else
    select amount into v_total_after from bank_movements where id = v_m.id;
  end if;
  if round(v_total_after, 2) <> round(v_total_before, 2) then
    raise exception 'El total de la nómina cambió (% vs %); se deshace la reversión', v_total_after, v_total_before;
  end if;

  v_after := v_after || jsonb_build_object('reverted_audit_id', v_last.id, 'actor_name', v_name);
  insert into payroll_audit_log (period_id, staff_id, action, reason, before, after, user_id, created_at)
  values (p_period, p_staff, 'payment_correction_reverted', btrim(p_reason), v_before, v_after, p_user, clock_timestamp());

  select email into v_email from users where id = p_user;
  insert into audit_logs (agency_id, user_id, user_email, action, entity_type, entity_id, entity_name,
                          old_values, new_values)
  values (v_period.agency_id, p_user, v_email, 'update', 'payroll_staff_payment', p_period,
          v_period.period_name, v_before || jsonb_build_object('staff_id', p_staff),
          v_after || jsonb_build_object('staff_id', p_staff, 'reason', btrim(p_reason), 'reverted', true));

  return jsonb_build_object('action', 'payment_correction_reverted', 'after', v_after);
end $function$;

revoke all on function public.payroll_check_payment_correction(uuid, text, text) from public, anon, authenticated;
revoke all on function public.payroll_correct_staff_payment(uuid, uuid, date, uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public.payroll_revert_staff_payment(uuid, uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_check_payment_correction(uuid, text, text) to service_role;
grant execute on function public.payroll_correct_staff_payment(uuid, uuid, date, uuid, text, text, uuid) to service_role;
grant execute on function public.payroll_revert_staff_payment(uuid, uuid, text, text, uuid) to service_role;

commit;
