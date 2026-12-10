-- Tipo de ingreso en facturas y sus líneas (paso 7 de docs/pendientes-orbit.md).
-- Aplicar solo después de los pasos 1 a 6. Revertir con invoice_income_type_3_revertir.sql.
--
-- Valores:
--   agency_income      = Ingreso de la agencia
--   client_investment  = Inversión del cliente
-- La factura lleva un tipo obligatorio que sirve de valor por defecto para sus líneas;
-- cada línea guarda su propio tipo y los reportes excluyen solo las líneas de inversión.

begin;

alter table public.invoices add column if not exists income_type text;
alter table public.invoice_items add column if not exists income_type text;

-- Clasificar sin llenar el historial de finanzas con 237 cambios automáticos.
alter table public.invoices disable trigger trg_finance_history;

update public.invoices i
   set income_type = case
         when exists (select 1 from public.third_party_payments t where t.invoice_id = i.id)
           then 'client_investment'
         else 'agency_income'
       end
 where i.income_type is null;

alter table public.invoices enable trigger trg_finance_history;

-- Facturas de pagos por cuenta de cliente: la línea de comisión es ingreso de la agencia,
-- la del monto original es inversión del cliente. El resto de las líneas hereda el tipo de su factura.
update public.invoice_items ii
   set income_type = case
         when i.income_type = 'client_investment' and ii.description ilike 'Comisión por gestión de pago%'
           then 'agency_income'
         else i.income_type
       end
  from public.invoices i
 where i.id = ii.invoice_id
   and ii.income_type is null;

-- Valor por defecto para que el código anterior (que no envía income_type) siga creando facturas.
-- La pantalla nueva lo pide obligatorio.
alter table public.invoices
  alter column income_type set default 'agency_income',
  alter column income_type set not null,
  add constraint invoices_income_type_check
    check (income_type in ('agency_income', 'client_investment'));

alter table public.invoice_items
  alter column income_type set not null,
  add constraint invoice_items_income_type_check
    check (income_type in ('agency_income', 'client_investment'));

-- Valor por defecto de la línea: el tipo de su factura y, si no se encuentra, 'agency_income'.
-- Va en el trigger y no como DEFAULT de columna porque un DEFAULT llenaría la línea antes del
-- trigger y la línea dejaría de heredar el tipo de su factura.
create or replace function public.invoice_item_default_income_type()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.income_type is null then
    select income_type into new.income_type from public.invoices where id = new.invoice_id;
    new.income_type := coalesce(new.income_type, 'agency_income');
  end if;
  return new;
end;
$$;

revoke all on function public.invoice_item_default_income_type() from public, anon, authenticated;

drop trigger if exists trg_00_invoice_item_income_type on public.invoice_items;
create trigger trg_00_invoice_item_income_type
  before insert on public.invoice_items
  for each row execute function public.invoice_item_default_income_type();

create index if not exists invoices_income_type_idx on public.invoices (income_type);

-- Montos por tipo de cada factura. security_invoker respeta el RLS de invoice_items.
create or replace view public.invoice_income_split
with (security_invoker = true) as
select ii.invoice_id,
       coalesce(sum(ii.subtotal) filter (where ii.income_type = 'client_investment'), 0) as investment_subtotal,
       coalesce(sum(ii.total)    filter (where ii.income_type = 'client_investment'), 0) as investment_total,
       coalesce(sum(ii.subtotal) filter (where ii.income_type = 'agency_income'), 0)     as agency_subtotal,
       coalesce(sum(ii.total)    filter (where ii.income_type = 'agency_income'), 0)     as agency_total
  from public.invoice_items ii
 group by ii.invoice_id;

revoke all on public.invoice_income_split from public, anon;
grant select on public.invoice_income_split to authenticated, service_role;

commit;
