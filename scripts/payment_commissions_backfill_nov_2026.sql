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
-- No necesita el setup: repite el cálculo de payment_commission_lines con los
-- ajustes por omisión (servicios inactivos sí cuentan).
begin read only;

with pays as (
  select p.id, p.payment_number, p.payment_date, p.amount, i.id as invoice_id,
         i.invoice_number, i.total_amount, acc.account_name,
         cl.company_name as cliente,
         coalesce(i.account_id, p.account_id) as account_id,
         coalesce(p.currency_id, i.currency_id) as currency_id
    from payments p
    join agencies a on a.id = p.agency_id
    join invoices i on i.id = p.invoice_id
    left join accounts acc on acc.id = coalesce(i.account_id, p.account_id)
    left join clients cl on cl.id = acc.client_id
   where p.status = 'completed'
     and p.payment_date between date '2026-11-01' and date '2026-11-30'
     and a.name in ('A4R', 'MKTnDigital')
     and coalesce(i.total_amount, 0) > 0
     and coalesce(p.amount, 0) > 0
),
items as (
  select ii.invoice_id, ii.service_id, sum(ii.subtotal) as subtotal
    from invoice_items ii
   where ii.service_id is not null
   group by ii.invoice_id, ii.service_id
),
cfg as (
  select distinct on (pays.id, x.staff_id, asv.service_id)
         pays.id as payment_id, x.staff_id, asv.id as account_service_id,
         asv.service_id, x.commission_percentage,
         coalesce(nullif(asv.custom_name, ''), sv.name) as service_name
    from pays
    join account_services asv on asv.account_id = pays.account_id
    join account_service_commissions x on x.account_service_id = asv.id
    left join services sv on sv.id = asv.service_id
   where x.commission_percentage > 0
     and asv.is_commissionable
   order by pays.id, x.staff_id, asv.service_id, asv.is_active desc, x.updated_at desc
),
lines as (
  select pays.*, cfg.staff_id, cfg.account_service_id, cfg.service_name,
         cfg.commission_percentage,
         round(items.subtotal * least(pays.amount / pays.total_amount, 1), 2) as base_amount,
         round(items.subtotal * least(pays.amount / pays.total_amount, 1)
               * cfg.commission_percentage / 100, 2) as commission_amount,
         case when pays.payment_number = 'PAG-2026-00078'
              then date '2026-11-30' else pays.payment_date end as period_date
    from pays
    join cfg on cfg.payment_id = pays.id
    join items on items.invoice_id = pays.invoice_id and items.service_id = cfg.service_id
)
select s.first_name || ' ' || s.last_name as asesora,
       l.payment_number, l.payment_date, l.cliente, l.account_name,
       l.service_name, l.commission_percentage, l.base_amount,
       l.commission_amount, cur.code as moneda, l.period_date,
       (select string_agg(pp.period_name, ' / ')
          from payroll_periods pp
         where l.period_date between pp.start_date and pp.end_date
           and pp.period_name not ilike 'prueba%') as nomina,
       exists (
         select 1 from commissions c
          where c.payment_id = l.id and c.staff_id = l.staff_id
            and c.status <> 'cancelled') as ya_existe_ligada,
       (select string_agg(coalesce(c.description, '(sin descripción)')
                 || ' $' || c.commission_amount || ' ' || c.status, ' | ')
          from commissions c
         where c.staff_id = l.staff_id and c.payment_id is null
           and c.prospect_id is null and c.status <> 'cancelled'
           and c.created_at >= timestamptz '2026-11-01 00:00-06') as posibles_manuales
  from lines l
  join staff s on s.id = l.staff_id
  left join currencies cur on cur.id = l.currency_id
 order by asesora, l.payment_date, l.payment_number, l.service_name;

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
          and c.created_at >= timestamptz '2026-11-01 00:00-06');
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

-- PAG-2026-00078 (TOK, 13/11): la comisión no existía al cerrar la 1ra
-- quincena, así que se paga en la 2da (30/11 queda fuera de "Prueba nomina").
-- La automatización no lo regresa al 13/11: solo actúa en pagos desde el 1 dic.
with moved as (
  update commissions c
     set period_date = date '2026-11-30',
         notes = coalesce(c.notes || E'\n', '')
               || 'Pago del 13/11; comisión generada después del cierre de la 1ra quincena',
         updated_at = now()
    from public.payment_commissions_backfill_nov2026 b
   where b.commission_id = c.id
     and c.source_payment_number = 'PAG-2026-00078'
     and c.created_at = now()
  returning c.id, c.payment_id
)
insert into finance_history (entity_type, entity_id, action, description, details, user_id)
select 'invoice', p.invoice_id, 'commission_period_moved',
       'Comisión del pago PAG-2026-00078 movida a la 2da quincena de noviembre',
       jsonb_build_object('commission_id', m.id, 'payment_id', m.payment_id,
                          'period_date', '2026-11-30'),
       finance_history_actor()
  from moved m
  join payments p on p.id = m.payment_id
 where p.invoice_id is not null;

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
