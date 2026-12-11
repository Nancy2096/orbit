-- Marca como previos a Orbit los abonos de No Manches Wuey LLC anteriores al saldo inicial
-- de Lead Bank DolarApp (MKTnDigital, saldo inicial al 31/07/2026):
--   15fcf33e...  PAG-2026-00014  17/03/2026  533.00 USD  FAC-2026-00151
--   8e08a92d...  PAG-2026-00015  29/05/2026  420.00 USD  FAC-2026-00151
--   6f4fa6e8...  PAG-2026-00016  29/05/2026  113.00 USD  FAC-2026-00152 (anticipo)
-- Los folios se repiten entre agencias (A4R tiene otros PAG-2026-00014/00016), por eso se usan los IDs.
-- Efecto: DolarApp MKTnDigital baja 1,066.00 USD; las facturas siguen pagadas; sin comisiones.
-- Requiere scripts/pago_previo_orbit_corte_aplicar.sql. Reversión: scripts/pago_previo_orbit_nmw_revertir.sql

begin;

do $$
begin
  if to_regclass('fix_backup.payments_pre_orbit_nmw_20261210') is not null then
    raise exception 'Esta corrección ya se aplicó (existe el respaldo fix_backup.payments_pre_orbit_nmw_20261210)';
  end if;
end $$;

create temporary table nmw_ids (id uuid primary key) on commit drop;
insert into nmw_ids values
  ('15fcf33e-2c9d-47d0-88e9-f507bbc5c6cb'),
  ('8e08a92d-3eb7-4fb8-95bb-d4cce0590843'),
  ('6f4fa6e8-bf40-4f2b-aec9-a405fb886ab5');

do $$
declare v_count int;
begin
  select count(*) into v_count
    from public.payments p
    join nmw_ids n on n.id = p.id
    join public.bank_accounts b on b.id = p.bank_account_id
    join public.invoices i on i.id = p.invoice_id
    join public.clients c on c.id = i.client_id
   where not p.is_historical
     and p.status = 'completed'
     and b.bank_name = 'Lead Bank DolarApp'
     and c.company_name = 'No Manches Wuey LLC'
     and p.payment_date <= coalesce(b.initial_balance_date, date '2026-07-31');
  if v_count <> 3 then
    raise exception 'Se esperaban 3 abonos de No Manches Wuey con banco en Lead Bank DolarApp y se encontraron %; no se cambió nada', v_count;
  end if;
end $$;

create table fix_backup.payments_pre_orbit_nmw_20261210 as
  select p.*, now() as backed_up_at
    from public.payments p
   where p.id in (select id from nmw_ids);

create table fix_backup.bank_balance_pre_orbit_nmw_20261210 as
  select b.id as bank_account_id, b.bank_name, b.agency_id, b.initial_balance, b.initial_balance_date,
         (select coalesce(sum(p.amount), 0) from public.payments p
           where p.bank_account_id = b.id and p.status = 'completed') as payments_total,
         now() as backed_up_at
    from public.bank_accounts b
   where b.id in (select bank_account_id from fix_backup.payments_pre_orbit_nmw_20261210);

revoke all on table fix_backup.payments_pre_orbit_nmw_20261210 from public, anon, authenticated;
revoke all on table fix_backup.bank_balance_pre_orbit_nmw_20261210 from public, anon, authenticated;

select public.payment_pre_orbit_apply(
         p.id, true,
         'Pago anterior al saldo inicial de la cuenta (31/07/2026); ya está dentro del saldo inicial. Decisión de Tony: los bancos en Orbit empiezan en agosto 2026.',
         null, 'Corrección aprobada (v0)')
  from public.payments p
 where p.id in (select id from nmw_ids)
 order by p.payment_number;

commit;
