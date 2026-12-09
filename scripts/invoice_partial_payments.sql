-- Pagos parciales: el saldo, lo pagado y el estado de la factura se calculan en la base
-- a partir de sus abonos (payments con status 'completed'), al crear, editar o borrar uno.
-- Se aplica con scripts/invoice_partial_payments_preview.mjs (vista previa por defecto).

create or replace function public.invoice_recalc_payment_totals(p_invoice_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total numeric;
  v_status text;
  v_paid numeric;
  v_last_date date;
  v_new_status text;
begin
  if p_invoice_id is null then
    return;
  end if;

  select total_amount, status into v_total, v_status
  from invoices where id = p_invoice_id;
  if not found then
    return;
  end if;

  select coalesce(round(sum(amount), 2), 0), max(payment_date)
    into v_paid, v_last_date
  from payments
  where invoice_id = p_invoice_id and status = 'completed';

  v_new_status := case
    when v_status in ('draft', 'validated', 'cancelled') then v_status
    when v_total > 0 and v_paid >= v_total - 0.005 then 'paid'
    when v_paid > 0 then 'partial'
    when v_status in ('paid', 'partial') then 'pending'
    else v_status
  end;

  update invoices
     set paid_amount = v_paid,
         balance_due = greatest(round(v_total - v_paid, 2), 0),
         status = v_new_status,
         payment_date = case
           when v_new_status = 'paid' then coalesce(payment_date, v_last_date::timestamptz)
           when v_status = 'paid' and v_new_status <> 'paid' then null
           else payment_date
         end,
         updated_at = now()
   where id = p_invoice_id
     and (paid_amount is distinct from v_paid
          or balance_due is distinct from greatest(round(v_total - v_paid, 2), 0)
          or status is distinct from v_new_status
          or (v_new_status = 'paid' and payment_date is null and v_last_date is not null)
          or (v_status = 'paid' and v_new_status <> 'paid' and payment_date is not null));
end;
$$;

-- Antes de guardar un abono: monto positivo, factura activa y sin exceder el saldo.
create or replace function public.trg_payment_validate_balance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total numeric;
  v_status text;
  v_number text;
  v_other numeric;
begin
  if new.amount is null or new.amount <= 0 then
    raise exception 'El monto del abono debe ser mayor a 0';
  end if;

  if new.invoice_id is null or new.status <> 'completed' then
    return new;
  end if;

  -- Bloquea la factura para que dos abonos simultáneos no excedan el saldo.
  select total_amount, status, invoice_number into v_total, v_status, v_number
  from invoices where id = new.invoice_id
  for update;

  if v_status in ('draft', 'cancelled') then
    raise exception 'No se pueden registrar abonos en la factura % (estado %)', v_number, v_status;
  end if;

  select coalesce(sum(amount), 0) into v_other
  from payments
  where invoice_id = new.invoice_id
    and status = 'completed'
    and id is distinct from new.id;

  if v_other + new.amount > v_total + 0.005 then
    raise exception 'El abono de % excede el saldo pendiente de la factura % (saldo %)',
      new.amount, v_number, greatest(round(v_total - v_other, 2), 0);
  end if;

  return new;
end;
$$;

create or replace function public.trg_payment_recalc_invoice()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    perform invoice_recalc_payment_totals(old.invoice_id);
    return null;
  end if;
  if tg_op = 'UPDATE' and old.invoice_id is distinct from new.invoice_id then
    perform invoice_recalc_payment_totals(old.invoice_id);
  end if;
  perform invoice_recalc_payment_totals(new.invoice_id);
  return null;
end;
$$;

-- En esta base las funciones nuevas de public dan EXECUTE a authenticated por omisión;
-- los triggers no lo necesitan (el permiso solo se revisa al crear el trigger).
revoke execute on function public.invoice_recalc_payment_totals(uuid) from public, anon, authenticated;
revoke execute on function public.trg_payment_validate_balance() from public, anon, authenticated;
revoke execute on function public.trg_payment_recalc_invoice() from public, anon, authenticated;

drop trigger if exists trg_payment_validate_balance on public.payments;
create trigger trg_payment_validate_balance
  before insert or update of amount, status, invoice_id on public.payments
  for each row execute function public.trg_payment_validate_balance();

drop trigger if exists trg_payment_recalc_invoice on public.payments;
create trigger trg_payment_recalc_invoice
  after insert or update of amount, status, invoice_id, payment_date or delete on public.payments
  for each row execute function public.trg_payment_recalc_invoice();

-- Recalcula una vez todas las facturas con sus abonos actuales.
select public.invoice_recalc_payment_totals(id) from public.invoices;
