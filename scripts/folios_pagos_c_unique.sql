-- Paso c) Regla de folio único por agencia. Ejecutar solo después del paso b.

-- Debe regresar 0 filas antes de continuar.
select agency_id, payment_number, count(*)
from public.payments
group by 1, 2
having count(*) > 1;

alter table public.payments
  add constraint payments_agency_id_payment_number_key unique (agency_id, payment_number);

-- Reversión:
-- alter table public.payments drop constraint if exists payments_agency_id_payment_number_key;
