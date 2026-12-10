-- Traspasos entre cuentas bancarias (PR B).
-- Crea la tabla bank_transfers, las funciones para crear y anular, y un bloqueo
-- en bank_movements para que nadie edite o borre a mano los movimientos de un
-- traspaso. Solo el servidor (service_role) puede ejecutar las funciones.
-- Vista previa: scripts/bank_transfers_1_vista_previa.cjs (corre esto y revierte).
-- Reversión: scripts/bank_transfers_3_revertir.sql

begin;

-- Misma regla que lib/bank-account-identity.ts (bankAccountGroupKey).
create or replace function public.bank_account_physical_key(
  p_bank_name text, p_account_name text, p_account_number text, p_clabe text, p_currency_id uuid
) returns text
language sql immutable
set search_path = public
as $$
  select concat_ws('|',
    lower(trim(coalesce(p_bank_name, ''))),
    trim(coalesce(p_account_number, '')),
    trim(coalesce(p_clabe, '')),
    p_currency_id::text,
    case when trim(coalesce(p_account_number, '')) <> '' or trim(coalesce(p_clabe, '')) <> ''
         then '' else lower(trim(coalesce(p_account_name, ''))) end)
$$;

create table if not exists public.bank_transfers (
  id uuid primary key default gen_random_uuid(),
  from_account_id uuid not null references public.bank_accounts(id) on delete restrict,
  to_account_id uuid not null references public.bank_accounts(id) on delete restrict,
  from_amount numeric(14,2) not null check (from_amount > 0),
  to_amount numeric(14,2) not null check (to_amount > 0),
  fee_amount numeric(14,2) not null default 0 check (fee_amount >= 0),
  transfer_date date not null,
  reference text check (char_length(reference) <= 200),
  description text check (char_length(description) <= 500),
  is_inter_agency boolean not null,
  status text not null default 'active' check (status in ('active', 'voided')),
  created_by uuid references public.users(id) on delete set null,
  created_by_name text,
  created_at timestamptz not null default now(),
  voided_by uuid references public.users(id) on delete set null,
  voided_by_name text,
  voided_at timestamptz,
  void_reason text,
  history jsonb not null default '[]'::jsonb,
  check (from_account_id <> to_account_id)
);
create index if not exists idx_bank_transfers_from on public.bank_transfers(from_account_id);
create index if not exists idx_bank_transfers_to on public.bank_transfers(to_account_id);

alter table public.bank_transfers enable row level security;
revoke all on public.bank_transfers from anon, authenticated;
grant select on public.bank_transfers to authenticated;
drop policy if exists bank_transfers_select on public.bank_transfers;
create policy bank_transfers_select on public.bank_transfers
  for select to authenticated using (true);

-- Bloquea crear, editar o borrar movimientos de traspaso fuera de las funciones.
create or replace function public.bank_movements_guard_transfer()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.bank_transfer_op', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op in ('UPDATE', 'DELETE') and old.source_type = 'bank_transfer' then
    raise exception 'Los movimientos de un traspaso solo se anulan desde el traspaso' using errcode = 'P0001';
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.source_type = 'bank_transfer' then
    raise exception 'Los traspasos solo se crean desde Traspaso entre cuentas' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end
$$;

drop trigger if exists trg_10_bank_transfer_guard on public.bank_movements;
create trigger trg_10_bank_transfer_guard
  before insert or update or delete on public.bank_movements
  for each row execute function public.bank_movements_guard_transfer();

create or replace function public.bank_transfer_create(
  p_from_account_id uuid,
  p_to_account_id uuid,
  p_from_amount numeric,
  p_to_amount numeric,
  p_fee_amount numeric,
  p_transfer_date date,
  p_reference text,
  p_description text,
  p_confirm_inter_agency boolean,
  p_user_id uuid,
  p_user_name text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  a public.bank_accounts%rowtype;
  b public.bank_accounts%rowtype;
  a_agency text;
  b_agency text;
  v_id uuid;
  v_inter boolean;
  v_fee numeric := coalesce(p_fee_amount, 0);
  v_text text;
begin
  if p_from_account_id is null or p_to_account_id is null then
    raise exception 'Elige la cuenta origen y la cuenta destino' using errcode = 'P0001';
  end if;
  if p_from_account_id = p_to_account_id then
    raise exception 'La cuenta origen y la destino son la misma' using errcode = 'P0001';
  end if;

  -- Orden fijo de bloqueo para evitar interbloqueos entre traspasos cruzados.
  perform 1 from public.bank_accounts
   where id in (p_from_account_id, p_to_account_id) order by id for share;
  select * into a from public.bank_accounts where id = p_from_account_id;
  select * into b from public.bank_accounts where id = p_to_account_id;
  if a.id is null or b.id is null then
    raise exception 'La cuenta bancaria no existe' using errcode = 'P0001';
  end if;
  if a.is_active is false or b.is_active is false then
    raise exception 'La cuenta origen o la destino está inactiva' using errcode = 'P0001';
  end if;
  if public.bank_account_physical_key(a.bank_name, a.account_name, a.account_number, a.clabe, a.currency_id)
   = public.bank_account_physical_key(b.bank_name, b.account_name, b.account_number, b.clabe, b.currency_id) then
    raise exception 'Es la misma cuenta física dada de alta en dos agencias; no se puede traspasar dentro de ella' using errcode = 'P0001';
  end if;

  if p_from_amount is null or p_from_amount <= 0 or p_from_amount <> round(p_from_amount, 2)
     or p_to_amount is null or p_to_amount <= 0 or p_to_amount <> round(p_to_amount, 2)
     or v_fee < 0 or v_fee <> round(v_fee, 2)
     or p_from_amount > 1000000000 or p_to_amount > 1000000000 or v_fee > 1000000000 then
    raise exception 'Montos inválidos: mayores a cero y con máximo dos decimales' using errcode = 'P0001';
  end if;
  if a.currency_id = b.currency_id and p_from_amount <> p_to_amount then
    raise exception 'Con la misma moneda, el monto que sale y el que entra deben ser iguales' using errcode = 'P0001';
  end if;
  if p_transfer_date is null then
    raise exception 'Falta la fecha del traspaso' using errcode = 'P0001';
  end if;

  v_inter := a.agency_id <> b.agency_id;
  if v_inter and p_confirm_inter_agency is not true then
    raise exception 'Confirma que es un traspaso entre agencias' using errcode = 'P0001';
  end if;

  select name into a_agency from public.agencies where id = a.agency_id;
  select name into b_agency from public.agencies where id = b.agency_id;

  insert into public.bank_transfers (
    from_account_id, to_account_id, from_amount, to_amount, fee_amount, transfer_date,
    reference, description, is_inter_agency, created_by, created_by_name, history
  ) values (
    a.id, b.id, p_from_amount, p_to_amount, v_fee, p_transfer_date,
    nullif(trim(p_reference), ''), nullif(trim(p_description), ''), v_inter, p_user_id, p_user_name,
    jsonb_build_array(jsonb_build_object(
      'action', 'created', 'at', now(), 'user_id', p_user_id, 'user_name', p_user_name,
      'from_amount', p_from_amount, 'to_amount', p_to_amount, 'fee_amount', v_fee))
  ) returning id into v_id;

  v_text := coalesce(nullif(trim(p_description), ''),
    'Traspaso ' || a.bank_name || coalesce(' (' || a_agency || ')', '') || ' → '
    || b.bank_name || coalesce(' (' || b_agency || ')', ''))
    || case when v_inter then ' · Traspaso entre agencias' else '' end;

  perform set_config('app.bank_transfer_op', 'on', true);
  insert into public.bank_movements
    (bank_account_id, agency_id, movement_type, category, amount, description, reference,
     movement_date, source_type, source_id, created_by)
  values
    (a.id, a.agency_id, 'salida', 'traspaso', p_from_amount, v_text, nullif(trim(p_reference), ''),
     p_transfer_date, 'bank_transfer', v_id, p_user_id),
    (b.id, b.agency_id, 'ingreso', 'traspaso', p_to_amount, v_text, nullif(trim(p_reference), ''),
     p_transfer_date, 'bank_transfer', v_id, p_user_id);
  if v_fee > 0 then
    insert into public.bank_movements
      (bank_account_id, agency_id, movement_type, category, amount, description, reference,
       movement_date, source_type, source_id, created_by)
    values
      (a.id, a.agency_id, 'salida', 'comision_bancaria', v_fee, 'Comisión bancaria · ' || v_text,
       nullif(trim(p_reference), ''), p_transfer_date, 'bank_transfer', v_id, p_user_id);
  end if;
  perform set_config('app.bank_transfer_op', 'off', true);

  return v_id;
end
$$;

create or replace function public.bank_transfer_void(
  p_transfer_id uuid,
  p_reason text,
  p_user_id uuid,
  p_user_name text
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.bank_transfers%rowtype;
  v_movements jsonb;
  v_deleted integer;
begin
  if nullif(trim(coalesce(p_reason, '')), '') is null then
    raise exception 'Escribe el motivo de la anulación' using errcode = 'P0001';
  end if;
  select * into t from public.bank_transfers where id = p_transfer_id for update;
  if t.id is null then
    raise exception 'El traspaso no existe' using errcode = 'P0001';
  end if;
  if t.status = 'voided' then
    raise exception 'El traspaso ya está anulado' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'bank_account_id', m.bank_account_id, 'movement_type', m.movement_type,
           'category', m.category, 'amount', m.amount, 'movement_date', m.movement_date)
         order by m.movement_type, m.category), '[]'::jsonb)
    into v_movements
    from public.bank_movements m
   where m.source_type = 'bank_transfer' and m.source_id = t.id;

  perform set_config('app.bank_transfer_op', 'on', true);
  delete from public.bank_movements where source_type = 'bank_transfer' and source_id = t.id;
  get diagnostics v_deleted = row_count;
  perform set_config('app.bank_transfer_op', 'off', true);

  update public.bank_transfers
     set status = 'voided', voided_by = p_user_id, voided_by_name = p_user_name, voided_at = now(),
         void_reason = trim(p_reason),
         history = history || jsonb_build_array(jsonb_build_object(
           'action', 'voided', 'at', now(), 'user_id', p_user_id, 'user_name', p_user_name,
           'reason', trim(p_reason), 'movements', v_movements))
   where id = t.id;

  return v_deleted;
end
$$;

revoke all on function public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, uuid, text) from public, anon, authenticated;
revoke all on function public.bank_transfer_void(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.bank_movements_guard_transfer() from public, anon, authenticated;
grant execute on function public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, uuid, text) to service_role;
grant execute on function public.bank_transfer_void(uuid, text, uuid, text) to service_role;

commit;
