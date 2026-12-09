-- Rango de fechas permitido en nómina, gastos, pagos, facturas y bancos: 01/01/2026 a 31/12/2030.
-- Solo se valida una fecha cuando se inserta o cuando cambia, así los registros viejos
-- fuera de rango se pueden seguir editando en otros campos sin corregir la fecha.
--
-- Excepción de históricos: un argumento que empieza con '@' nombra una columna booleana.
-- Solo se usa en invoices.is_historical: si está en true, el mínimo de emisión y vencimiento baja a 01/01/2015.
-- Los abonos no tienen excepción. Quién puede marcar una factura como histórica lo controla
-- scripts/historical_invoices_setup.sql (superadmin y finanzas).

create or replace function public.enforce_record_date_range()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  col text;
  new_val text;
  old_val text;
  d date;
  v_min date := date '2026-01-01';
begin
  foreach col in array tg_argv loop
    if left(col, 1) = '@' then
      if coalesce((to_jsonb(new) ->> substr(col, 2))::boolean, false) then
        v_min := date '2015-01-01';
      end if;
      continue;
    end if;
    new_val := to_jsonb(new) ->> col;
    if new_val is null then
      continue;
    end if;
    if tg_op = 'UPDATE' then
      old_val := to_jsonb(old) ->> col;
      if new_val is not distinct from old_val then
        continue;
      end if;
    end if;
    d := new_val::date;
    if d < v_min or d > date '2030-12-31' then
      raise exception 'La fecha % debe estar entre % y 31/12/2030 (se recibió %).',
        col, to_char(v_min, 'DD/MM/YYYY'), to_char(d, 'DD/MM/YYYY')
        using errcode = 'check_violation';
    end if;
  end loop;
  return new;
end;
$$;

revoke all on function public.enforce_record_date_range() from public, anon, authenticated;

drop trigger if exists trg_00_date_range on public.payroll_periods;
create trigger trg_00_date_range before insert or update on public.payroll_periods
  for each row execute function public.enforce_record_date_range('start_date', 'end_date', 'payment_date');

drop trigger if exists trg_00_date_range on public.payroll_staff_payments;
create trigger trg_00_date_range before insert or update on public.payroll_staff_payments
  for each row execute function public.enforce_record_date_range('actual_payment_date');

drop trigger if exists trg_00_date_range on public.expenses;
create trigger trg_00_date_range before insert or update on public.expenses
  for each row execute function public.enforce_record_date_range('expense_date', 'start_date', 'end_date', 'payment_date');

drop trigger if exists trg_00_date_range on public.payments;
create trigger trg_00_date_range before insert or update on public.payments
  for each row execute function public.enforce_record_date_range('payment_date');

drop trigger if exists trg_00_date_range on public.invoices;
create trigger trg_00_date_range before insert or update on public.invoices
  for each row execute function public.enforce_record_date_range('@is_historical', 'issue_date', 'due_date');

drop trigger if exists trg_00_date_range on public.bank_movements;
create trigger trg_00_date_range before insert or update on public.bank_movements
  for each row execute function public.enforce_record_date_range('movement_date');

drop trigger if exists trg_00_date_range on public.bank_accounts;
create trigger trg_00_date_range before insert or update on public.bank_accounts
  for each row execute function public.enforce_record_date_range('initial_balance_date');

drop trigger if exists trg_00_date_range on public.equity_transactions;
create trigger trg_00_date_range before insert or update on public.equity_transactions
  for each row execute function public.enforce_record_date_range('transaction_date');
