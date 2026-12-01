-- Paso b) Renumerar pagos con folio repetido dentro de la misma agencia. Requiere el paso a.
-- Se conserva el folio del registro más antiguo; los más recientes reciben uno nuevo
-- del contador de su agencia y año (hoy A4R: PAG-2026-00089 en adelante).
-- Hoy son 8 pagos de A4R (folios 27, 28, 29, 44 x2, 45, 51 y 70). Ninguno tiene
-- comisiones ligadas; las comisiones se ligan por payment_id, no por folio.
-- El historial (finance_history) no se modifica: registra el folio que tenía cada pago
-- cuando ocurrió el movimiento.

-- 1. Vista previa (solo lectura): lista exacta de cambios.
with ranked as (
  select p.id, p.agency_id, p.payment_number, p.created_at, p.payment_date, p.amount,
         row_number() over (partition by p.agency_id, p.payment_number order by p.created_at, p.id) rn
  from public.payments p
)
select a.name as agencia, r.payment_number as folio_actual, r.payment_date, r.amount,
       i.invoice_number as factura, r.created_at
from ranked r
join public.agencies a on a.id = r.agency_id
left join public.payments p on p.id = r.id
left join public.invoices i on i.id = p.invoice_id
where r.rn > 1
order by r.payment_number, r.created_at;

-- 2. Corrección (en una transacción).
begin;

create temporary table pag_renames on commit drop as
with ranked as (
  select id, agency_id, payment_number,
         row_number() over (partition by agency_id, payment_number order by created_at, id) rn
  from public.payments
)
select id, agency_id, payment_number as old_number, null::text as new_number
from ranked
where rn > 1
order by payment_number, id;

update pag_renames
set new_number = public.next_payment_folio(agency_id);

update public.payments p
set payment_number = r.new_number, updated_at = now()
from pag_renames r
where p.id = r.id;

-- Si queda algún duplicado, se aborta toda la transacción.
do $$
begin
  if exists (
    select 1 from public.payments
    group by agency_id, payment_number having count(*) > 1
  ) then
    raise exception 'Siguen existiendo folios de pago duplicados en la misma agencia';
  end if;
end $$;

select * from pag_renames order by old_number;

commit;
