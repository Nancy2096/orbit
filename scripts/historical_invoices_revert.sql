-- Reversión de scripts/historical_invoices_setup.sql + scripts/record_date_range_guard.sql
-- Generado el 2026-12-09 con las definiciones vigentes antes del cambio.
-- La usa: node scripts/historical_invoices_preview.mjs --revert
-- Se detiene si ya hay facturas históricas o pagos previos a Orbit (habría que borrarlos primero).

do $$
begin
  if exists (select 1 from public.invoices where is_historical)
     or exists (select 1 from public.payments where is_pre_orbit) then
    raise exception 'Hay facturas históricas o pagos previos a Orbit registrados; bórralos antes de revertir';
  end if;
end $$;

drop trigger if exists trg_01_historical on public.invoices;
drop trigger if exists trg_01_pre_orbit on public.payments;
drop trigger if exists trg_00_date_range on public.payroll_periods;
drop trigger if exists trg_00_date_range on public.payroll_staff_payments;
drop trigger if exists trg_00_date_range on public.expenses;
drop trigger if exists trg_00_date_range on public.payments;
drop trigger if exists trg_00_date_range on public.invoices;
drop trigger if exists trg_00_date_range on public.bank_movements;
drop trigger if exists trg_00_date_range on public.bank_accounts;
drop trigger if exists trg_00_date_range on public.equity_transactions;
drop function if exists public.enforce_record_date_range();
drop function if exists public.enforce_invoice_historical();
drop function if exists public.enforce_payment_pre_orbit();
drop function if exists public.next_historical_folio(uuid, text, date);
drop function if exists public.historical_actor_allowed();
drop function if exists public.finance_can_manage_historical(uuid);
drop table if exists public.historical_folio_counters;

-- Definición original de log_finance_payment
CREATE OR REPLACE FUNCTION public.log_finance_payment()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if NEW.invoice_id is null then return NEW; end if;
  insert into finance_history(entity_type, entity_id, action, description, details, user_id)
  values ('invoice', NEW.invoice_id,
    case when TG_OP = 'INSERT' then 'payment_registered' else 'payment_updated' end,
    case when TG_OP = 'INSERT' then 'Pago registrado' else 'Pago modificado' end
      || ' por $' || to_char(coalesce(NEW.amount,0), 'FM999,999,999,990.00')
      || coalesce(' (' || NEW.payment_number || ')', ''),
    jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'payment_date', NEW.payment_date,
      'reference', NEW.reference_number), finance_history_actor());
  return NEW;
end $function$;

-- Definición original de next_invoice_folio
CREATE OR REPLACE FUNCTION public.next_invoice_folio(p_agency_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_folio integer;
  v_max_existing integer;
begin
  -- Folio mas alto ya usado por la agencia (digitos finales del invoice_number,
  -- p.ej. 'FAC-2026-00062' -> 62).
  select coalesce(max(nullif(substring(invoice_number from '(\d+)$'), '')::int), 0)
    into v_max_existing
  from public.invoices
  where agency_id = p_agency_id;

  insert into public.invoice_folio_counters (agency_id, last_folio)
  values (p_agency_id, greatest(1, v_max_existing + 1))
  on conflict (agency_id) do update
    set last_folio = greatest(public.invoice_folio_counters.last_folio + 1, v_max_existing + 1),
        updated_at = now()
  returning last_folio into v_folio;

  return v_folio;
end;
$function$;

-- Definición original de payment_commission_lines
CREATE OR REPLACE FUNCTION public.payment_commission_lines(p_payment_id uuid)
 RETURNS TABLE(staff_id uuid, account_service_id uuid, service_name text, base_amount numeric, commission_percentage numeric, commission_amount numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with st as (
    select * from payment_commission_settings where id
  ),
  pay as (
    select p.id, p.amount, i.id as invoice_id, i.total_amount,
           coalesce(i.account_id, p.account_id) as account_id
    from payments p
    join invoices i on i.id = p.invoice_id
    where p.id = p_payment_id
      and p.status = 'completed'
      and coalesce(i.total_amount, 0) > 0
      and coalesce(p.amount, 0) > 0
  ),
  items as (
    select ii.service_id, sum(ii.subtotal) as subtotal
    from invoice_items ii
    join pay on pay.invoice_id = ii.invoice_id
    where ii.service_id is not null
    group by ii.service_id
  ),
  -- Si la cuenta tiene el mismo servicio registrado más de una vez, se usa una
  -- sola configuración por asesora y servicio (la del servicio activo y, si
  -- empatan, la más reciente) para no pagar doble.
  cfg as (
    select distinct on (x.staff_id, asv.service_id)
      x.staff_id,
      asv.id as account_service_id,
      asv.service_id,
      x.commission_percentage,
      coalesce(nullif(asv.custom_name, ''), s.name) as service_name
    from account_service_commissions x
    join account_services asv on asv.id = x.account_service_id
    join pay on asv.account_id = pay.account_id
    left join services s on s.id = asv.service_id
    cross join st
    where x.commission_percentage > 0
      and asv.is_commissionable
      and (st.include_inactive_services or asv.is_active)
    order by x.staff_id, asv.service_id, asv.is_active desc, x.updated_at desc
  )
  select
    cfg.staff_id,
    cfg.account_service_id,
    cfg.service_name,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1), 2),
    cfg.commission_percentage,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1)
          * cfg.commission_percentage / 100, 2)
  from cfg
  join items on items.service_id = cfg.service_id
  cross join pay;
$function$;

alter table public.payments drop constraint if exists payments_pre_orbit_no_bank;
alter table public.invoices drop constraint if exists invoices_sat_folio_len;
drop index if exists public.invoices_historical_idx;
alter table public.payments drop column if exists is_pre_orbit;
alter table public.invoices drop column if exists sat_folio;
alter table public.invoices drop column if exists is_historical;
