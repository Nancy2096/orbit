-- Revierte scripts/historical_folio_on_save.sql: la app vuelve a pedir el folio HIS antes de guardar.
drop trigger if exists trg_00_historical_folio on public.invoices;
drop function if exists public.assign_historical_folio();
grant execute on function public.next_historical_folio(uuid, date) to authenticated;
