-- Traspasos: deshace traspaso_comision_destino_aplicar.sql.
-- 2/2 REVERTIR. Restaura bank_transfer_create sin p_fee_charged_to (comisión siempre en origen)
-- y quita bank_transfers.fee_charged_to. Se detiene si ya hay traspasos con la comisión en
-- destino: primero corre traspaso_2cf884a9_comision_destino_revertir.sql o anula esos traspasos.
begin;

do $$
declare
  n integer;
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'bank_transfers' and column_name = 'fee_charged_to') then
    execute 'select count(*) from public.bank_transfers where fee_charged_to = ''destination'' and status <> ''voided''' into n;
    if n > 0 then
      raise exception 'Hay % traspaso(s) activos con la comisión en destino; revierte o anula esos traspasos antes', n;
    end if;
  end if;
end
$$;

drop function if exists public.bank_transfer_create(
  uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid, text);

CREATE OR REPLACE FUNCTION public.bank_transfer_create(p_from_account_id uuid, p_to_account_id uuid, p_from_amount numeric, p_to_amount numeric, p_fee_amount numeric, p_transfer_date date, p_reference text, p_description text, p_confirm_inter_agency boolean, p_fee_as_expense boolean, p_user_id uuid, p_user_name text, p_expense_staff_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
$function$;

revoke all on function public.bank_transfer_create(
  uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.bank_transfer_create(
  uuid, uuid, numeric, numeric, numeric, date, text, text, boolean, boolean, uuid, text, uuid)
  to service_role;

alter table public.bank_transfers drop constraint if exists bank_transfers_fee_charged_to_check;
alter table public.bank_transfers drop column if exists fee_charged_to;

commit;
