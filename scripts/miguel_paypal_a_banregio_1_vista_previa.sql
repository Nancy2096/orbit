-- Miguel Sisco: pasar 4 pagos de nómina de PayPal a BANREGIO pesos (misma agencia).
-- 1/3 VISTA PREVIA. Solo lectura: no cambia nada.

begin read only;

with plan(movement_id, period_id, from_account, to_account) as (
  values
    ('aee5bce1-9beb-4c63-9562-6e960c8b81cf'::uuid, '12080950-cc19-4074-8ce6-6970a58648d4'::uuid, 'cafa4b46-9c6f-474d-b321-a0837fc402c1'::uuid, '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'::uuid),
    ('79c0b345-0535-4e99-8492-b758275de78d'::uuid, '049dd6c2-8628-4445-8dbf-8f5a2138a755'::uuid, 'cafa4b46-9c6f-474d-b321-a0837fc402c1'::uuid, '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'::uuid),
    ('2efa3f7e-dcb1-4fec-b3d0-8e341f540934'::uuid, 'c3ca731c-c245-488d-b39a-72ab63e29691'::uuid, 'cafa4b46-9c6f-474d-b321-a0837fc402c1'::uuid, '5e9f29a6-7e1d-4347-96bb-5f2798ae758b'::uuid),
    ('1b962f04-9fa6-4ddf-95cb-4e8aa7564700'::uuid, 'a2227b44-3c92-40d3-a81d-b575ba594c07'::uuid, 'f392bd25-0b99-44d3-9bb0-f3bcf11a9254'::uuid, 'b4c594e8-e079-4439-bdcf-938a67da537c'::uuid)
)
select
  pp.period_name                         as nomina,
  m.id                                   as movimiento,
  m.movement_date                        as fecha,
  m.amount                               as monto,
  ba.bank_name || ' · ' || aa.name       as cuenta_actual,
  bt.bank_name || ' · ' || at.name       as cuenta_nueva,
  m.staff_id is not null                 as ligado_a_miguel,
  m.description                          as descripcion_actual,
  case when m.bank_account_id = p.from_account and m.amount = 7000 and m.movement_type = 'salida'
         and m.source_type = 'payroll_period' and m.source_id = p.period_id
       then 'OK' else 'NO COINCIDE: no aplicar' end as validacion
from plan p
join public.bank_movements m on m.id = p.movement_id
join public.payroll_periods pp on pp.id = p.period_id
join public.bank_accounts ba on ba.id = m.bank_account_id
join public.agencies aa on aa.id = ba.agency_id
join public.bank_accounts bt on bt.id = p.to_account
join public.agencies at on at.id = bt.agency_id
order by m.movement_date;

with delta(bank_account_id, change) as (
  values
    ('cafa4b46-9c6f-474d-b321-a0837fc402c1'::uuid,  21000::numeric),
    ('5e9f29a6-7e1d-4347-96bb-5f2798ae758b'::uuid, -21000::numeric),
    ('f392bd25-0b99-44d3-9bb0-f3bcf11a9254'::uuid,   7000::numeric),
    ('b4c594e8-e079-4439-bdcf-938a67da537c'::uuid,  -7000::numeric)
)
select b.bank_name || ' · ' || a.name as cuenta,
       v.balance                      as saldo_hoy,
       v.balance + d.change           as saldo_despues
from delta d
join public.bank_account_balances v on v.bank_account_id = d.bank_account_id
join public.bank_accounts b on b.id = d.bank_account_id
join public.agencies a on a.id = b.agency_id
order by b.bank_name, a.name;

rollback;
