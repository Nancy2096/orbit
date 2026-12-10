-- Traspasos entre cuentas bancarias (PR B).
-- Crea la tabla bank_transfers, las funciones para crear y anular, un bloqueo
-- en bank_movements para que nadie edite o borre a mano los movimientos de un
-- traspaso y, opcionalmente, el gasto pagado de la comisión ligado al traspaso
-- (categoría "Comisiones bancarias", sin crear otro movimiento bancario).
-- Solo el servidor (service_role) puede ejecutar las funciones.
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

-- Categoría global para el gasto de la comisión.
insert into public.expense_categories (name, description, expense_type, is_active)
select 'Comisiones bancarias', 'Comisiones que cobra el banco o la plataforma por traspasos', 'financial', true
 where not exists (
   select 1 from public.expense_categories
    where agency_id is null and lower(trim(name)) = 'comisiones bancarias');

-- Gasto de comisión ligado a su traspaso (uno por traspaso).
alter table public.expenses
  add column if not exists bank_transfer_id uuid references public.bank_transfers(id) on delete restrict;
create unique index if not exists uq_expenses_bank_transfer
  on public.expenses(bank_transfer_id) where bank_transfer_id is not null;

-- Bloquea crear, editar o borrar movimientos de traspaso fuera de las funciones,
-- y que un gasto de comisión de traspaso genere su propia salida bancaria.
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
  if tg_op in ('INSERT', 'UPDATE') and new.source_type = 'expense' and exists (
       select 1 from public.expenses e where e.id = new.source_id and e.bank_transfer_id is not null) then
    raise exception 'La comisión de un traspaso ya está en el movimiento del traspaso' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end
$$;

drop trigger if exists trg_10_bank_transfer_guard on public.bank_movements;
create trigger trg_10_bank_transfer_guard
  before insert or update or delete on public.bank_movements
  for each row execute function public.bank_movements_guard_transfer();

-- El gasto de la comisión solo se crea y se anula desde el traspaso. Se pueden
-- cambiar notas y comprobantes; montos, moneda, estado, cuenta, fechas y categoría no.
create or replace function public.expenses_guard_transfer_fee()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.bank_transfer_op', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    if old.bank_transfer_id is not null then
      raise exception 'El gasto de comisión de un traspaso se anula desde el traspaso' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.bank_transfer_id is not null then
      raise exception 'El gasto de comisión solo se crea desde Traspaso entre cuentas' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if old.bank_transfer_id is distinct from new.bank_transfer_id then
    raise exception 'No se puede cambiar el traspaso de un gasto' using errcode = 'P0001';
  end if;
  if old.bank_transfer_id is not null and (
       old.amount, old.tax_amount, old.total_amount, old.currency_id, old.exchange_rate,
       old.status, old.approval_status, old.bank_account_id, old.agency_id, old.category_id,
       old.expense_date, old.payment_date, old.expense_number)
     is distinct from (
       new.amount, new.tax_amount, new.total_amount, new.currency_id, new.exchange_rate,
       new.status, new.approval_status, new.bank_account_id, new.agency_id, new.category_id,
       new.expense_date, new.payment_date, new.expense_number) then
    raise exception 'El gasto de comisión de un traspaso no se edita; anula el traspaso y regístralo de nuevo' using errcode = 'P0001';
  end if;
  return new;
end
$$;

drop trigger if exists trg_10_transfer_fee_guard on public.expenses;
create trigger trg_10_transfer_fee_guard
  before insert or update or delete on public.expenses
  for each row execute function public.expenses_guard_transfer_fee();

drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, uuid, text);
drop function if exists public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text);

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
  p_fee_as_expense boolean,
  p_user_id uuid,
  p_user_name text,
  p_expense_staff_id uuid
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
  a_code text;
  b_code text;
  v_id uuid;
  v_inter boolean;
  v_fee numeric := coalesce(p_fee_amount, 0);
  v_text text;
  v_staff uuid;
  v_category uuid;
  v_rate numeric;
  v_folio text;
  v_expense uuid;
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

  select code into a_code from public.currencies where id = a.currency_id;
  select code into b_code from public.currencies where id = b.currency_id;

  if p_fee_as_expense is true then
    if v_fee <= 0 then
      raise exception 'Para registrar la comisión como gasto escribe el monto de la comisión' using errcode = 'P0001';
    end if;
    -- Responsable del gasto: el elegido en el diálogo o, si no, la ficha del usuario.
    if p_expense_staff_id is not null then
      select id into v_staff from public.staff
       where id = p_expense_staff_id and is_active is not false and employment_status = 'active';
      if v_staff is null then
        raise exception 'El responsable elegido no existe o no está activo en Personal' using errcode = 'P0001';
      end if;
    else
      select id into v_staff from public.staff
       where user_id = p_user_id and is_active is not false and employment_status = 'active'
       order by id limit 1;
      if v_staff is null then
        raise exception 'Tu usuario no tiene ficha activa en Personal; elige el responsable del gasto' using errcode = 'P0001';
      end if;
    end if;
    select id into v_category from public.expense_categories
     where agency_id is null and lower(trim(name)) = 'comisiones bancarias' and is_active is not false
     order by created_at limit 1;
    if v_category is null then
      raise exception 'Falta la categoría de gasto "Comisiones bancarias"' using errcode = 'P0001';
    end if;
    -- Tipo de cambio a pesos del gasto: 1 si la comisión es en MXN; si el traspaso
    -- llega a pesos, el implícito del traspaso (pesos que entran / lo que sale).
    v_rate := case
      when a_code = 'MXN' then 1
      when b_code = 'MXN' then round(p_to_amount / p_from_amount, 6)
    end;
    if v_rate is null then
      raise exception 'No se puede calcular el tipo de cambio a pesos de la comisión (%→%); regístrala como gasto a mano', a_code, b_code using errcode = 'P0001';
    end if;
  end if;

  select name into a_agency from public.agencies where id = a.agency_id;
  select name into b_agency from public.agencies where id = b.agency_id;

  insert into public.bank_transfers (
    from_account_id, to_account_id, from_amount, to_amount, fee_amount, transfer_date,
    reference, description, is_inter_agency, created_by, created_by_name, history
  ) values (
    a.id, b.id, p_from_amount, p_to_amount, v_fee, p_transfer_date,
    nullif(trim(p_reference), ''), nullif(trim(p_description), ''), v_inter, p_user_id, p_user_name,
    '[]'::jsonb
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

  if p_fee_as_expense is true then
    v_folio := 'GAS-' || extract(year from now())::int || '-'
      || lpad(public.next_expense_folio(a.agency_id)::text, 5, '0');
    insert into public.expenses (
      agency_id, category_id, vendor_name, expense_date, description, amount, tax_amount, total_amount,
      currency_id, exchange_rate, payment_method, status, approval_status,
      approved_by, approved_at, approved_by_id, approver_id, paid_at, payment_date,
      requested_by_id, created_by, bank_account_id, expense_number, notes, bank_transfer_id
    ) values (
      a.agency_id, v_category, trim(a.bank_name), p_transfer_date, 'Comisión bancaria · ' || v_text,
      v_fee, 0, v_fee, a.currency_id, v_rate, 'transfer', 'paid', 'approved',
      p_user_id, now(), v_staff, v_staff, now(), p_transfer_date,
      v_staff, p_user_id, a.id, v_folio,
      'Generado por el traspaso. La salida bancaria es la comisión del traspaso; este gasto no crea otra.',
      v_id
    ) returning id into v_expense;
  end if;
  perform set_config('app.bank_transfer_op', 'off', true);

  update public.bank_transfers
     set history = jsonb_build_array(jsonb_build_object(
           'action', 'created', 'at', now(), 'user_id', p_user_id, 'user_name', p_user_name,
           'from_amount', p_from_amount, 'to_amount', p_to_amount, 'fee_amount', v_fee,
           'fee_expense_id', v_expense, 'fee_expense_number', v_folio))
   where id = v_id;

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
  v_expenses jsonb;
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

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', e.id, 'expense_number', e.expense_number, 'total_amount', e.total_amount,
           'status', e.status, 'approval_status', e.approval_status)), '[]'::jsonb)
    into v_expenses
    from public.expenses e
   where e.bank_transfer_id = t.id;

  perform set_config('app.bank_transfer_op', 'on', true);
  delete from public.bank_movements where source_type = 'bank_transfer' and source_id = t.id;
  get diagnostics v_deleted = row_count;
  -- El gasto se conserva (folio e historial) pero sale de los reportes.
  update public.expenses
     set status = 'rejected', approval_status = 'cancelled',
         rejection_reason = 'Traspaso anulado: ' || trim(p_reason), updated_at = now()
   where bank_transfer_id = t.id;
  perform set_config('app.bank_transfer_op', 'off', true);

  update public.bank_transfers
     set status = 'voided', voided_by = p_user_id, voided_by_name = p_user_name, voided_at = now(),
         void_reason = trim(p_reason),
         history = history || jsonb_build_array(jsonb_build_object(
           'action', 'voided', 'at', now(), 'user_id', p_user_id, 'user_name', p_user_name,
           'reason', trim(p_reason), 'movements', v_movements, 'fee_expenses', v_expenses))
   where id = t.id;

  return v_deleted;
end
$$;

revoke all on function public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.bank_transfer_void(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.bank_movements_guard_transfer() from public, anon, authenticated;
revoke all on function public.expenses_guard_transfer_fee() from public, anon, authenticated;
grant execute on function public.bank_transfer_create(uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid) to service_role;
grant execute on function public.bank_transfer_void(uuid, text, uuid, text) to service_role;

commit;
