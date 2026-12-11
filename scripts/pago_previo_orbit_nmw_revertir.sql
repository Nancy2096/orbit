-- Revierte scripts/pago_previo_orbit_nmw_aplicar.sql: los tres abonos vuelven a sumar en Lead Bank DolarApp.
-- Usa la misma función de "Revertir", así queda en la bitácora y en el historial de cada factura.

begin;

create temporary table nmw_ids (id uuid primary key) on commit drop;
insert into nmw_ids values
  ('15fcf33e-2c9d-47d0-88e9-f507bbc5c6cb'),
  ('8e08a92d-3eb7-4fb8-95bb-d4cce0590843'),
  ('6f4fa6e8-bf40-4f2b-aec9-a405fb886ab5');

do $$
declare v_count int;
begin
  select count(*) into v_count
    from public.payments
   where id in (select id from nmw_ids)
     and is_historical and pre_orbit_marked_at is not null;
  if v_count <> 3 then
    raise exception 'Se esperaban 3 abonos marcados y se encontraron %; no se cambió nada', v_count;
  end if;
end $$;

select public.payment_pre_orbit_apply(
         p.id, false,
         'Reversión de la corrección del 10/12/2026 (pagos de No Manches Wuey previos a Orbit).',
         null, 'Reversión (v0)')
  from public.payments p
 where p.id in (select id from nmw_ids)
 order by p.payment_number;

commit;
