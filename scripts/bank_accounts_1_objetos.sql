-- Proteger cuentas bancarias · Paso 1: objetos nuevos.
-- No cambia saldos ni permisos existentes: la pantalla actual sigue funcionando.
-- Ejecutar ANTES de publicar el PR (las rutas nuevas usan estos objetos).

begin;

-- Día al que corresponde el saldo inicial, según el estado de cuenta.
alter table public.bank_accounts add column if not exists initial_balance_date date;

-- Historial de cambios en cuentas bancarias. Sin FK a bank_accounts para que
-- el registro de una cuenta borrada se conserve.
create table if not exists public.bank_account_audit_log (
  id uuid primary key default gen_random_uuid(),
  bank_account_ids uuid[] not null,
  action text not null check (action in (
    'created', 'updated', 'deactivated', 'reactivated', 'deleted', 'initial_balance_set'
  )),
  old_values jsonb,
  new_values jsonb,
  reason text,
  balance_date date,
  user_id uuid,
  user_name text,
  created_at timestamptz not null default now()
);
create index if not exists bank_account_audit_log_ids_idx
  on public.bank_account_audit_log using gin (bank_account_ids);
create index if not exists bank_account_audit_log_created_idx
  on public.bank_account_audit_log (created_at desc);

-- Solo el servidor (service_role) lee y escribe el historial; nadie lo edita ni borra.
alter table public.bank_account_audit_log enable row level security;
revoke all on public.bank_account_audit_log from public, anon, authenticated;
grant select, insert on public.bank_account_audit_log to service_role;

-- Saldo inicial de una cuenta, una sola vez aunque esté compartida por agencias.
-- Agrupa igual que la pantalla de Bancos: mismo banco, número, CLABE y moneda
-- (o mismo nombre de cuenta si no tiene número ni CLABE). El saldo queda en la
-- fila activa más antigua y las demás en 0, para no contarlo doble.
create or replace function public.bank_account_set_initial_balance(
  p_account_id uuid,
  p_value numeric,
  p_balance_date date,
  p_reason text,
  p_user_id uuid,
  p_user_name text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref public.bank_accounts%rowtype;
  v_ids uuid[];
  v_target uuid;
  v_old jsonb;
  v_old_total numeric;
  v_value numeric := round(p_value, 2);
begin
  if p_value is null or abs(p_value) >= 1e13 then
    raise exception 'Saldo inicial inválido';
  end if;
  if p_balance_date is null then
    raise exception 'Falta la fecha del saldo';
  end if;
  if coalesce(length(trim(p_reason)), 0) < 5 then
    raise exception 'Escribe el motivo (mínimo 5 caracteres)';
  end if;

  select * into v_ref from public.bank_accounts where id = p_account_id;
  if not found then
    raise exception 'Cuenta no encontrada';
  end if;

  select array_agg(b.id order by coalesce(b.is_active, true) desc, b.created_at, b.id)
    into v_ids
  from public.bank_accounts b
  where lower(trim(b.bank_name)) = lower(trim(v_ref.bank_name))
    and coalesce(trim(b.account_number), '') = coalesce(trim(v_ref.account_number), '')
    and coalesce(trim(b.clabe), '') = coalesce(trim(v_ref.clabe), '')
    and b.currency_id = v_ref.currency_id
    and (
      coalesce(trim(v_ref.account_number), '') <> ''
      or coalesce(trim(v_ref.clabe), '') <> ''
      or lower(trim(b.account_name)) = lower(trim(v_ref.account_name))
    );

  perform 1 from public.bank_accounts where id = any(v_ids) order by id for update;

  v_target := v_ids[1];

  select
    jsonb_agg(jsonb_build_object(
      'id', b.id,
      'agency', a.name,
      'initial_balance', b.initial_balance,
      'initial_balance_date', b.initial_balance_date
    ) order by b.id),
    coalesce(sum(b.initial_balance), 0)
    into v_old, v_old_total
  from public.bank_accounts b
  left join public.agencies a on a.id = b.agency_id
  where b.id = any(v_ids);

  update public.bank_accounts
     set initial_balance = case when id = v_target then v_value else 0 end,
         initial_balance_date = p_balance_date,
         updated_at = now()
   where id = any(v_ids);

  insert into public.bank_account_audit_log
    (bank_account_ids, action, old_values, new_values, reason, balance_date, user_id, user_name)
  values (
    v_ids,
    'initial_balance_set',
    jsonb_build_object('total', v_old_total, 'rows', v_old),
    jsonb_build_object('total', v_value, 'applied_to', v_target, 'balance_date', p_balance_date),
    trim(p_reason),
    p_balance_date,
    p_user_id,
    p_user_name
  );

  return jsonb_build_object(
    'ids', to_jsonb(v_ids),
    'applied_to', v_target,
    'old_total', v_old_total,
    'new_total', v_value
  );
end;
$$;

-- Borra una cuenta solo si no tiene ningún registro ligado. Bloquea la fila
-- para que nadie la referencie mientras se revisa.
create or replace function public.bank_account_delete(
  p_account_id uuid,
  p_reason text,
  p_user_id uuid,
  p_user_name text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.bank_accounts%rowtype;
  v_refs jsonb;
begin
  select * into v_row from public.bank_accounts where id = p_account_id for update;
  if not found then
    raise exception 'Cuenta no encontrada';
  end if;

  v_refs := jsonb_strip_nulls(jsonb_build_object(
    'pagos', nullif((select count(*) from public.payments where bank_account_id = p_account_id), 0),
    'movimientos bancarios', nullif((select count(*) from public.bank_movements where bank_account_id = p_account_id), 0),
    'gastos', nullif((select count(*) from public.expenses where bank_account_id = p_account_id), 0),
    'facturas', nullif((select count(*) from public.invoices where bank_account_id = p_account_id), 0),
    'aportaciones de capital', nullif((select count(*) from public.equity_transactions where bank_account_id = p_account_id), 0),
    'cuentas de cliente', nullif((select count(*) from public.accounts where bank_account_id = p_account_id), 0),
    'proyectos', nullif((select count(*) from public.projects where bank_account_id = p_account_id), 0)
  ));

  if v_refs <> '{}'::jsonb then
    return jsonb_build_object('deleted', false, 'references', v_refs);
  end if;

  insert into public.bank_account_audit_log
    (bank_account_ids, action, old_values, new_values, reason, user_id, user_name)
  values (
    array[p_account_id], 'deleted', to_jsonb(v_row), null,
    nullif(trim(coalesce(p_reason, '')), ''), p_user_id, p_user_name
  );

  delete from public.bank_accounts where id = p_account_id;

  return jsonb_build_object('deleted', true);
end;
$$;

revoke all on function public.bank_account_set_initial_balance(uuid, numeric, date, text, uuid, text) from public, anon, authenticated;
revoke all on function public.bank_account_delete(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.bank_account_set_initial_balance(uuid, numeric, date, text, uuid, text) to service_role;
grant execute on function public.bank_account_delete(uuid, text, uuid, text) to service_role;

commit;
