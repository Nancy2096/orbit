-- Revierte invoice_income_type_2_aplicar.sql. Borra la clasificación guardada.
-- Si el código del PR ya está desplegado, revierte también el PR: el código lee estas columnas.

begin;

drop view if exists public.invoice_income_split;
drop trigger if exists trg_00_invoice_item_income_type on public.invoice_items;
drop function if exists public.invoice_item_default_income_type();
drop index if exists public.invoices_income_type_idx;

alter table public.invoice_items drop constraint if exists invoice_items_income_type_check;
alter table public.invoices drop constraint if exists invoices_income_type_check;

alter table public.invoice_items drop column if exists income_type;

alter table public.invoices disable trigger trg_finance_history;
alter table public.invoices drop column if exists income_type;
alter table public.invoices enable trigger trg_finance_history;

commit;
