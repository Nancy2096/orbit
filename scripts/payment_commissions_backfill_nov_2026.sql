-- =====================================================================
-- Comisiones por pago de clientes: noviembre 2026 (script de una sola vez)
--
-- NO EJECUTAR hasta que se apruebe.
-- Requiere payment_commissions_setup.sql instalado.
--
-- Pagos completados con fecha del 1 al 30 de noviembre de 2026, de A4R y
-- MKTnDigital, con las mismas reglas que la automatización.
--
-- Duplicados con capturas a mano: si una asesora tiene una comisión que no
-- viene de citas (prospect_id vacío), sin pago ligado y capturada desde el
-- 1 dic 2026, se omite a esa asesora en ese pago y se avisa. Revisa la
-- columna posibles_manuales del PASO 1 antes de aplicar.
-- =====================================================================

-- PASO 1: VISTA PREVIA (solo lectura) -----------------------------------
begin read only;

with pays as (
  select p.id, p.payment_number, p.payment_date, a.name as agencia,
         i.invoice_number, acc.account_name,
         coalesce(p.currency_id, i.currency_id) as currency_id
    from payments p
    join agencies a on a.id = p.agency_id
    left join invoices i on i.id = p.invoice_id
    left join accounts acc on acc.id = coalesce(i.account_id, p.account_id)
   where p.status = 'completed'
     and p.payment_date between date '2026-11-01' and date '2026-11-30'
     and a.name in ('A4R', 'MKTnDigital')
)
select s.first_name || ' ' || s.last_name as asesora,
       pays.payment_number, pays.payment_date, pays.agencia, pays.account_name,
       pays.invoice_number, l.service_name, l.base_amount,
       l.commission_percentage, l.commission_amount, cur.code as moneda,
       exists (
         select 1 from commissions c
          where c.payment_id = pays.id and c.staff_id = l.staff_id
            and c.account_service_id = l.account_service_id
            and c.status <> 'cancelled') as ya_generada,
       (select string_agg(coalesce(c.description, '(sin descripción)')
                 || ' $' || c.commission_amount || ' ' || c.status, ' | ')
          from commissions c
         where c.staff_id = l.staff_id and c.payment_id is null
           and c.prospect_id is null and c.status <> 'cancelled'
           and c.created_at >= timestamptz '2026-12-01 00:00-06') as posibles_manuales
  from pays
  cross join lateral payment_commission_lines(pays.id) l
  join staff s on s.id = l.staff_id
  left join currencies cur on cur.id = pays.currency_id
 order by asesora, pays.payment_date, pays.payment_number, l.service_name;

rollback;

-- PASO 2: APLICAR ----------------------------------------------------------
-- Termina en COMMIT. Para solo ver el resultado, cambia el commit final por rollback.
begin;

create table if not exists public.payment_commissions_backfill_nov2026 (
  commission_id uuid primary key,
  payment_id uuid,
  staff_id uuid,
  created_at timestamptz not null default now()
);
alter table public.payment_commissions_backfill_nov2026 enable row level security;

do $$
declare
  p record;
  v_skip uuid[];
  -- Asesoras a omitir además de las detectadas (ids de staff), si hace falta.
  v_extra_skip uuid[] := '{}';
  v_total integer := 0;
begin
  for p in
    select pm.id, pm.payment_number
      from payments pm
      join agencies a on a.id = pm.agency_id
     where pm.status = 'completed'
       and pm.payment_date between date '2026-11-01' and date '2026-11-30'
       and a.name in ('A4R', 'MKTnDigital')
     order by pm.payment_date, pm.payment_number
  loop
    select coalesce(array_agg(distinct l.staff_id), '{}') into v_skip
      from payment_commission_lines(p.id) l
     where exists (
       select 1 from commissions c
        where c.staff_id = l.staff_id and c.payment_id is null
          and c.prospect_id is null and c.status <> 'cancelled'
          and c.created_at >= timestamptz '2026-12-01 00:00-06');
    v_skip := v_skip || v_extra_skip;
    if cardinality(v_skip) > 0 then
      raise notice 'Pago %: se omiten % asesora(s) con comisión capturada a mano', p.payment_number, cardinality(v_skip);
    end if;
    v_total := v_total + sync_payment_commissions(p.id, v_skip);
  end loop;
  raise notice 'Comisiones generadas: %', v_total;
end $$;

-- now() es la hora de inicio de esta transacción: identifica lo recién creado.
insert into public.payment_commissions_backfill_nov2026 (commission_id, payment_id, staff_id)
select id, payment_id, staff_id
  from commissions
 where auto_generated and created_at = now()
on conflict (commission_id) do nothing;

select c.source_payment_number, s.first_name || ' ' || s.last_name as asesora,
       c.description, c.base_amount, c.commission_percentage,
       c.commission_amount, cur.code as moneda, c.status, c.period_date
  from public.payment_commissions_backfill_nov2026 b
  join commissions c on c.id = b.commission_id
  join staff s on s.id = c.staff_id
  left join currencies cur on cur.id = c.currency_id
 order by asesora, c.period_date;

commit;

-- =====================================================================
-- REVERTIR (solo borra las que no se han pagado):
-- begin;
--   insert into finance_history (entity_type, entity_id, action, description, details)
--   select 'invoice', p.invoice_id, 'commission_reverted',
--          'Comisión revertida (noviembre): ' || coalesce(c.description, ''),
--          jsonb_build_object('commission_id', c.id, 'payment_id', c.payment_id, 'amount', c.commission_amount)
--     from public.payment_commissions_backfill_nov2026 b
--     join commissions c on c.id = b.commission_id
--     join payments p on p.id = c.payment_id
--    where c.status in ('pending', 'approved') and p.invoice_id is not null;
--   delete from commissions
--    where id in (select commission_id from public.payment_commissions_backfill_nov2026)
--      and status in ('pending', 'approved');
--   -- Las que queden ya se pagaron en nómina: revisarlas a mano.
--   select c.id, c.description, c.commission_amount, c.status
--     from public.payment_commissions_backfill_nov2026 b
--     join commissions c on c.id = b.commission_id;
-- commit;
-- =====================================================================
