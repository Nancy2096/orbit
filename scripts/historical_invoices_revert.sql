-- Reversión de scripts/historical_invoices_setup.sql + scripts/record_date_range_guard.sql
-- Generado el 2026-12-09 con las definiciones vigentes antes del cambio.
-- La usa: node scripts/historical_invoices_preview.mjs --revert
-- Se detiene si ya hay facturas históricas (habría que borrarlas primero).

do $$
begin
  if exists (select 1 from public.invoices where is_historical) then
    raise exception 'Hay facturas históricas registradas; bórralas antes de revertir';
  end if;
end $$;

drop trigger if exists trg_01_historical on public.invoices;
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
drop function if exists public.next_historical_folio(uuid, date);
drop function if exists public.historical_actor_allowed();
drop function if exists public.finance_can_manage_historical(uuid);
drop table if exists public.historical_folio_counters;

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

alter table public.invoices drop constraint if exists invoices_sat_folio_len;
drop index if exists public.invoices_historical_idx;
alter table public.invoices drop column if exists sat_folio;
alter table public.invoices drop column if exists is_historical;
