-- Corrección: nómina "2nda Quincena Octubre 2026" (A4R), pago por Lead Bank DolarApp ****5285.
-- Finanzas confirma que el 30/10/2026 a Heidy Bernal se le pagaron USD 490.78:
-- sueldo 358.97 + comisiones de clientes 131.81 (a 19.50), que no estaban en la nómina.
--   Abrek            PAG-2026-00057 / FAC-2026-00105   2% de 5,000 MXN   = 100.00 MXN
--   Karrom           PAG-2026-00115 / FAC-2026-00136   2% de 26,000 MXN  = 520.00 MXN
--   Garnier & Garnier PAG-2026-00053 / FAC-2026-00101  3% de 1,667 USD   =  50.01 USD
--   Garnier & Garnier PAG-2026-00114 / FAC-2026-00117  3% de 1,667 USD   =  50.01 USD
-- Registra las 4 comisiones como pagadas el 30/10, las agrega al desglose guardado de Heidy,
-- ajusta los totales del periodo y corrige el movimiento de DolarApp (fecha 30/10, monto y desglose).
-- Los USD 192.31 se quedan a nombre de Ibeth, con nota de que se depositaron en la cuenta de Heidy.
-- La comisión de 300 MXN de Yiseth NO se toca (sigue pendiente de confirmar).
-- Reversión: nomina_oct2_heidy_comisiones_revertir.sql
begin;

create schema if not exists fix_backup;

do $$
declare
  v_period public.payroll_periods%rowtype;
  v_mov public.bank_movements%rowtype;
  v_heidy jsonb;
  v_n int;
begin
  if to_regclass('fix_backup.payroll_oct2_heidy_period_20261211') is not null then
    raise exception 'Esta corrección ya se aplicó (existe el respaldo fix_backup.payroll_oct2_heidy_period_20261211)';
  end if;

  select * into v_period from public.payroll_periods where id = 'a2227b44-3c92-40d3-a81d-b575ba594c07';
  if v_period.id is null or v_period.status <> 'paid' or v_period.total_net <> 164341.00
     or v_period.total_gross <> 164841.00 or v_period.exchange_rate <> 19.5 then
    raise exception 'La nómina 2nda Quincena Octubre 2026 ya no está como se revisó (pagada, neto 164,341.00, tipo de cambio 19.50); no se cambió nada';
  end if;

  select e into v_heidy
    from jsonb_array_elements(v_period.entries_snapshot) e
   where e->>'staff_id' = '0196feab-ea27-4577-97e9-65777425fb2f';
  if v_heidy is null or (v_heidy->>'net_pay')::numeric <> 7000 or (v_heidy->>'commissions')::numeric <> 0
     or (v_heidy->>'deductions')::numeric <> 0 or jsonb_array_length(v_heidy->'commissionItems') <> 0 then
    raise exception 'El desglose de Heidy Bernal ya no es el revisado (neto 7,000, sin comisiones); no se cambió nada';
  end if;

  select * into v_mov from public.bank_movements where id = 'f193016e-dbb3-42f5-b285-68c61539ba15';
  if v_mov.id is null or v_mov.amount <> 751.28 or v_mov.movement_date <> date '2026-11-05'
     or v_mov.bank_account_id <> 'b163b899-93cd-499d-b073-d6d904a183b5'
     or v_mov.source_id <> v_period.id or jsonb_array_length(v_mov.breakdown->'items') <> 3 then
    raise exception 'El movimiento de DolarApp de esta nómina ya no está como se revisó (751.28 USD, 05/11/2026); no se cambió nada';
  end if;

  select count(*) into v_n from public.commissions
   where staff_id = '0196feab-ea27-4577-97e9-65777425fb2f'
     and payment_id in ('02f81d48-5604-43e9-86af-6520b49738ce','b69f36b2-e83a-4cb5-9277-9123bc412e6e',
                        '680686fa-32ca-44ab-897e-b1945abb3024','a1e04dcb-298e-4196-8594-8a64d13b0e19');
  if v_n <> 0 then
    raise exception 'Heidy ya tiene comisiones ligadas a estos pagos (%); no se cambió nada', v_n;
  end if;

  select count(*) into v_n from public.payments p join public.invoices i on i.id = p.invoice_id
   where (p.id, p.payment_number, i.invoice_number, p.amount) in (
           ('02f81d48-5604-43e9-86af-6520b49738ce'::uuid, 'PAG-2026-00057', 'FAC-2026-00105', 5800.00),
           ('b69f36b2-e83a-4cb5-9277-9123bc412e6e'::uuid, 'PAG-2026-00115', 'FAC-2026-00136', 30160.00),
           ('680686fa-32ca-44ab-897e-b1945abb3024'::uuid, 'PAG-2026-00053', 'FAC-2026-00101', 1684.40),
           ('a1e04dcb-298e-4196-8594-8a64d13b0e19'::uuid, 'PAG-2026-00114', 'FAC-2026-00117', 1667.00))
     and p.status = 'completed' and not p.is_historical
     and i.agency_id = 'aba32668-2ef8-4233-b89c-2f02f84659c2';
  if v_n <> 4 then
    raise exception 'Los pagos PAG-2026-00053/57/114/115 ya no están como se revisaron; no se cambió nada';
  end if;
end $$;

create table fix_backup.payroll_oct2_heidy_period_20261211 as
  select id, entries_snapshot, total_gross, total_deductions, total_net, updated_at, now() as backed_up_at
    from public.payroll_periods where id = 'a2227b44-3c92-40d3-a81d-b575ba594c07';

create table fix_backup.payroll_oct2_heidy_movement_20261211 as
  select m.*, now() as backed_up_at
    from public.bank_movements m where m.id = 'f193016e-dbb3-42f5-b285-68c61539ba15';

create table fix_backup.payroll_oct2_heidy_commission_ids_20261211 (commission_id uuid primary key);
insert into fix_backup.payroll_oct2_heidy_commission_ids_20261211 values
  ('0d068230-5701-4624-913f-51934be9535b'), ('88abecd8-bd15-40fb-98fb-703aec4355ff'),
  ('58847a1b-7c6b-4513-9aa5-b30b50307287'), ('40568d33-0e34-4a7f-adcf-9cad81402d19');

revoke all on table fix_backup.payroll_oct2_heidy_period_20261211 from public, anon, authenticated;
revoke all on table fix_backup.payroll_oct2_heidy_movement_20261211 from public, anon, authenticated;
revoke all on table fix_backup.payroll_oct2_heidy_commission_ids_20261211 from public, anon, authenticated;

insert into public.commissions (
  id, agency_id, staff_id, account_id, client_id, payment_id, account_service_id, source_payment_number,
  commission_type, description, base_amount, commission_percentage, commission_amount, currency_id,
  status, period_date, approved_at, paid_at, auto_generated, notes, created_at, updated_at)
values
  ('0d068230-5701-4624-913f-51934be9535b', 'aba32668-2ef8-4233-b89c-2f02f84659c2', '0196feab-ea27-4577-97e9-65777425fb2f',
   'd37ff911-0c7b-473f-b3eb-37fab6d8103f', 'af8fc463-92c7-4895-9df6-e0b0a1f652bf', '02f81d48-5604-43e9-86af-6520b49738ce',
   'f2a1c594-9a38-49c8-9883-a192a27b4a8e', 'PAG-2026-00057', 'sale',
   'Comisión 2% Generación de leads · PAG-2026-00057 · FAC-2026-00105', 5000.00, 2.00, 100.00,
   '206e16f8-8c03-445f-a1b7-8049375abca8', 'paid', date '2026-10-13',
   timestamptz '2026-10-30 12:00:00-06', timestamptz '2026-10-30 12:00:00-06', false,
   'Pagada en la nómina 2nda Quincena Octubre 2026 por Lead Bank DolarApp el 30/10/2026; registrada después según la hoja de finanzas.',
   timestamptz '2026-10-30 12:00:00-06', now()),
  ('88abecd8-bd15-40fb-98fb-703aec4355ff', 'aba32668-2ef8-4233-b89c-2f02f84659c2', '0196feab-ea27-4577-97e9-65777425fb2f',
   'c746170d-e325-4ace-b25e-07fb3c5d409a', 'c402a2af-4d7d-453b-a4ad-6acaf67e14bf', 'b69f36b2-e83a-4cb5-9277-9123bc412e6e',
   null, 'PAG-2026-00115', 'sale',
   'Comisión 2% Karrom · PAG-2026-00115 · FAC-2026-00136', 26000.00, 2.00, 520.00,
   '206e16f8-8c03-445f-a1b7-8049375abca8', 'paid', date '2026-10-28',
   timestamptz '2026-10-30 12:00:00-06', timestamptz '2026-10-30 12:00:00-06', false,
   'Pagada en la nómina 2nda Quincena Octubre 2026 por Lead Bank DolarApp el 30/10/2026, por 520 MXN tal como se pagó. Calculada como 2% sobre 26,000 (subtotal sin IVA de FAC-2026-00136).',
   timestamptz '2026-10-30 12:00:00-06', now()),
  ('58847a1b-7c6b-4513-9aa5-b30b50307287', 'aba32668-2ef8-4233-b89c-2f02f84659c2', '0196feab-ea27-4577-97e9-65777425fb2f',
   '2b914427-e534-443d-a2ce-8c8a8f39c522', 'e7d9238b-4e73-4867-8063-ac4788063aab', '680686fa-32ca-44ab-897e-b1945abb3024',
   null, 'PAG-2026-00053', 'sale',
   'Comisión 3% Garnier & Garnier · PAG-2026-00053 · FAC-2026-00101', 1667.00, 3.00, 50.01,
   '3f830714-fa0a-45a8-a828-5f1d7e761a8f', 'paid', date '2026-10-23',
   timestamptz '2026-10-30 12:00:00-06', timestamptz '2026-10-30 12:00:00-06', false,
   'Pagada en la nómina 2nda Quincena Octubre 2026 por Lead Bank DolarApp el 30/10/2026. 3% sobre 1,667 USD (FAC-2026-00101 sin Intermediación Financiera de 17.40).',
   timestamptz '2026-10-30 12:00:00-06', now()),
  ('40568d33-0e34-4a7f-adcf-9cad81402d19', 'aba32668-2ef8-4233-b89c-2f02f84659c2', '0196feab-ea27-4577-97e9-65777425fb2f',
   '2b914427-e534-443d-a2ce-8c8a8f39c522', 'e7d9238b-4e73-4867-8063-ac4788063aab', 'a1e04dcb-298e-4196-8594-8a64d13b0e19',
   null, 'PAG-2026-00114', 'sale',
   'Comisión 3% Garnier & Garnier · PAG-2026-00114 · FAC-2026-00117', 1667.00, 3.00, 50.01,
   '3f830714-fa0a-45a8-a828-5f1d7e761a8f', 'paid', date '2026-10-23',
   timestamptz '2026-10-30 12:00:00-06', timestamptz '2026-10-30 12:00:00-06', false,
   'Pagada en la nómina 2nda Quincena Octubre 2026 por Lead Bank DolarApp el 30/10/2026. 3% sobre 1,667 USD (FAC-2026-00117).',
   timestamptz '2026-10-30 12:00:00-06', now());

-- Desglose guardado: la nómina pagada se muestra tal cual este snapshot.
-- Las USD se convierten a 19.50 (100.02 USD = 1,950.39 MXN, repartido 975.20 + 975.19).
update public.payroll_periods p
   set entries_snapshot = (
         select jsonb_agg(
                  case when t.e->>'staff_id' = '0196feab-ea27-4577-97e9-65777425fb2f' then
                    t.e || jsonb_build_object(
                      'commissions', 2570.39,
                      'gross_pay', 9570.39,
                      'net_pay', 9570.39,
                      'commissionItems', jsonb_build_array(
                        jsonb_build_object('id', '0d068230-5701-4624-913f-51934be9535b', 'commission_type', 'sale',
                          'description', 'Comisión 2% Generación de leads · PAG-2026-00057 · FAC-2026-00105',
                          'base_amount', 5000, 'commission_percentage', 2, 'commission_amount', 100.00,
                          'period_date', '2026-10-13', 'created_at', '2026-10-30T18:00:00+00:00', 'status', 'paid',
                          'payment_id', '02f81d48-5604-43e9-86af-6520b49738ce', 'client_name', 'Josue Prieto Tinoco',
                          'invoice_number', 'FAC-2026-00105', 'payment_number', 'PAG-2026-00057',
                          'service_name', 'Generación de leads (30% de la inversión o mínimo $12,500 mensual)',
                          'original_amount', 100.00, 'currency_code', 'MXN', 'exchange_rate', null),
                        jsonb_build_object('id', '88abecd8-bd15-40fb-98fb-703aec4355ff', 'commission_type', 'sale',
                          'description', 'Comisión 2% Karrom · PAG-2026-00115 · FAC-2026-00136',
                          'base_amount', 26000, 'commission_percentage', 2, 'commission_amount', 520.00,
                          'period_date', '2026-10-28', 'created_at', '2026-10-30T18:00:00+00:00', 'status', 'paid',
                          'payment_id', 'b69f36b2-e83a-4cb5-9277-9123bc412e6e', 'client_name', 'Karrom Inmobiliario',
                          'invoice_number', 'FAC-2026-00136', 'payment_number', 'PAG-2026-00115',
                          'service_name', null,
                          'original_amount', 520.00, 'currency_code', 'MXN', 'exchange_rate', null),
                        jsonb_build_object('id', '58847a1b-7c6b-4513-9aa5-b30b50307287', 'commission_type', 'sale',
                          'description', 'Comisión 3% Garnier & Garnier · PAG-2026-00053 · FAC-2026-00101',
                          'base_amount', 1667, 'commission_percentage', 3, 'commission_amount', 975.20,
                          'period_date', '2026-10-23', 'created_at', '2026-10-30T18:00:00+00:00', 'status', 'paid',
                          'payment_id', '680686fa-32ca-44ab-897e-b1945abb3024', 'client_name', 'Azul Paraiso',
                          'invoice_number', 'FAC-2026-00101', 'payment_number', 'PAG-2026-00053',
                          'service_name', null,
                          'original_amount', 50.01, 'currency_code', 'USD', 'exchange_rate', 19.5),
                        jsonb_build_object('id', '40568d33-0e34-4a7f-adcf-9cad81402d19', 'commission_type', 'sale',
                          'description', 'Comisión 3% Garnier & Garnier · PAG-2026-00114 · FAC-2026-00117',
                          'base_amount', 1667, 'commission_percentage', 3, 'commission_amount', 975.19,
                          'period_date', '2026-10-23', 'created_at', '2026-10-30T18:00:00+00:00', 'status', 'paid',
                          'payment_id', 'a1e04dcb-298e-4196-8594-8a64d13b0e19', 'client_name', 'Azul Paraiso',
                          'invoice_number', 'FAC-2026-00117', 'payment_number', 'PAG-2026-00114',
                          'service_name', null,
                          'original_amount', 50.01, 'currency_code', 'USD', 'exchange_rate', 19.5)))
                  else t.e end
                  order by t.ord)
           from jsonb_array_elements(p.entries_snapshot) with ordinality t(e, ord)),
       total_gross = total_gross + 2570.39,
       total_net = total_net + 2570.39,
       updated_at = now()
 where p.id = 'a2227b44-3c92-40d3-a81d-b575ba594c07';

-- Movimiento de DolarApp: fecha real 30/10, Heidy 490.78 (358.97 + 131.81), nota en Ibeth.
update public.bank_movements m
   set amount = 883.09,
       movement_date = date '2026-10-30',
       breakdown = jsonb_set(m.breakdown, '{items}', (
         select jsonb_agg(
                  case t.e->>'staff_id'
                    when '0196feab-ea27-4577-97e9-65777425fb2f' then
                      t.e || jsonb_build_object('amount', 490.78, 'net_pay', 9570.39)
                    when 'a3bf8c40-dc5e-4704-9df7-19e6c5b09826' then
                      t.e || jsonb_build_object('note', 'Depositado en la cuenta de Heidy Bernal')
                    else t.e end
                  order by t.ord)
           from jsonb_array_elements(m.breakdown->'items') with ordinality t(e, ord)))
 where m.id = 'f193016e-dbb3-42f5-b285-68c61539ba15';

insert into public.payroll_history (payroll_period_id, action, description, details, user_id)
values ('a2227b44-3c92-40d3-a81d-b575ba594c07', 'commissions_registered',
  'Comisiones de clientes de Heidy Bernal pagadas el 30/10/2026 por Lead Bank DolarApp y no registradas: Abrek 100 MXN (2% de 5,000, PAG-2026-00057), Karrom 520 MXN (calculada como 2% sobre 26,000, PAG-2026-00115), Garnier & Garnier 100.02 USD (3% de 3,334, PAG-2026-00053 y PAG-2026-00114). Neto de Heidy 7,000 → 9,570.39 MXN (USD 358.97 → 490.78). Movimiento de DolarApp 751.28 → 883.09 USD con fecha 30/10/2026. Los USD 192.31 son de Ibeth, depositados en la cuenta de Heidy.',
  jsonb_build_object('fix', 'payroll_oct2_heidy_20261211', 'source', 'Corrección aprobada (v0), hoja de finanzas',
    'commission_ids', jsonb_build_array('0d068230-5701-4624-913f-51934be9535b', '88abecd8-bd15-40fb-98fb-703aec4355ff',
                                        '58847a1b-7c6b-4513-9aa5-b30b50307287', '40568d33-0e34-4a7f-adcf-9cad81402d19'),
    'bank_movement_id', 'f193016e-dbb3-42f5-b285-68c61539ba15',
    'movement_amount_before', 751.28, 'movement_amount_after', 883.09,
    'movement_date_before', '2026-11-05', 'movement_date_after', '2026-10-30',
    'total_net_before', 164341.00, 'total_net_after', 166911.39),
  null);

commit;
