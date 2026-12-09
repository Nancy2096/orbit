-- Folio HIS asignado solo al guardar la factura histórica.
-- Se aplica DESPUÉS de scripts/historical_invoices_setup.sql.
--
--  * Un trigger BEFORE INSERT pone el folio HIS en la misma transacción del INSERT:
--    si el guardado falla, el contador no avanza y no se pierde ningún folio.
--  * El folio que mande la app para una factura histórica se ignora; siempre lo asigna la base.
--  * next_historical_folio ya no se puede llamar desde la app (solo la usa este trigger);
--    sigue validando por dentro que el usuario sea superadmin o finanzas.

create or replace function public.assign_historical_folio()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.is_historical then
    new.invoice_number := public.next_historical_folio(new.agency_id, new.issue_date);
  end if;
  return new;
end;
$$;

revoke all on function public.assign_historical_folio() from public, anon, authenticated;

-- Corre después de trg_00_date_range y antes de trg_01_historical (orden alfabético),
-- así trg_01_historical ya ve el folio HIS asignado.
drop trigger if exists trg_00_historical_folio on public.invoices;
create trigger trg_00_historical_folio before insert on public.invoices
  for each row execute function public.assign_historical_folio();

revoke execute on function public.next_historical_folio(uuid, date) from authenticated;
