-- Nómina: entrega de préstamos y comisiones de servicios pagadas fuera de nómina.
-- Paso A (estructura). No cambia datos existentes. Aplicar ANTES de publicar el código.

begin;

-- 1) Préstamos: fecha de entrega en nómina (separada de start_date, que es el
--    inicio de los descuentos) y registro de la entrega al marcar pagada.
alter table loans add column if not exists disburse_in_payroll_date date;
alter table loans add column if not exists disbursed_at date;
alter table loans add column if not exists disbursed_payroll_period_id uuid
  references payroll_periods(id) on delete set null;

-- 2) Comisiones de servicios marcadas como pagadas fuera de la nómina.
alter table commissions add column if not exists paid_outside_payroll boolean not null default false;
alter table commissions add column if not exists paid_outside_reason text;
alter table commissions add column if not exists paid_outside_by uuid references users(id) on delete set null;
alter table commissions add column if not exists paid_outside_marked_at timestamptz;

-- 3) Al cancelar la nómina o el pago de un colaborador, también se revierte la
--    entrega del préstamo que se hizo en esa nómina.
CREATE OR REPLACE FUNCTION public._payroll_release_staff_items(p_period uuid, p_staff uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_entry jsonb;
  v_bonus uuid[];
  v_comm uuid[];
  v_inc uuid[];
  v_loans jsonb;
  v_disb uuid[];
  v_fin boolean;
  r record;
begin
  select e into v_entry
  from payroll_periods p, jsonb_array_elements(p.entries_snapshot) e
  where p.id = p_period and (e->>'staff_id')::uuid = p_staff;

  select coalesce(array_agg((b->>'id')::uuid), '{}') into v_bonus
  from jsonb_array_elements(coalesce(v_entry->'bonusItems', '[]')) b
  where coalesce(b->>'source', '') <> 'incentive';
  select coalesce(array_agg((c->>'id')::uuid), '{}') into v_comm
  from jsonb_array_elements(coalesce(v_entry->'commissionItems', '[]')) c;

  update bonuses set status = 'approved', paid_at = null, workflow_stage = 'authorized', updated_at = now()
   where id = any(v_bonus) and status = 'paid';
  update commissions set status = 'approved', paid_at = null, updated_at = now()
   where id = any(v_comm) and status = 'paid' and not paid_outside_payroll;
  with u as (
    update incentives set status = 'approved', paid_at = null, payroll_period_id = null, updated_at = now()
     where payroll_period_id = p_period and staff_id = p_staff and status = 'paid'
    returning id)
  select coalesce(array_agg(id), '{}') into v_inc from u;

  -- Pagos de préstamo registrados por esta nómina: se borran y se regresa el saldo.
  select coalesce(jsonb_agg(to_jsonb(lp)), '[]') into v_loans
  from loan_payments lp join loans l on l.id = lp.loan_id
  where lp.payroll_period_id = p_period and l.staff_id = p_staff;
  for r in select lp.id, lp.loan_id, lp.amount from loan_payments lp join loans l on l.id = lp.loan_id
           where lp.payroll_period_id = p_period and l.staff_id = p_staff loop
    delete from loan_payments where id = r.id;
    update loans set
      payments_made = greatest(0, coalesce(payments_made, 0) - 1),
      amount_paid = greatest(0, coalesce(amount_paid, 0) - r.amount),
      remaining_balance = least(coalesce(total_amount, 0),
                                coalesce(total_amount, 0) - greatest(0, coalesce(amount_paid, 0) - r.amount)),
      status = 'active',
      updated_at = now()
    where id = r.loan_id;
  end loop;

  -- Préstamos entregados en esta nómina: vuelven a quedar pendientes de entrega.
  with d as (
    update loans set disbursed_at = null, disbursed_payroll_period_id = null, updated_at = now()
     where disbursed_payroll_period_id = p_period and staff_id = p_staff
    returning id)
  select coalesce(array_agg(id), '{}') into v_disb from d;

  v_fin := coalesce((v_entry->>'finiquito')::numeric, 0) > 0;
  if v_fin then update staff set finiquito_paid_at = null where id = p_staff; end if;

  return jsonb_build_object('bonuses', to_jsonb(v_bonus), 'commissions', to_jsonb(v_comm),
                            'incentives', to_jsonb(v_inc), 'loan_payments', v_loans,
                            'loan_disbursements', to_jsonb(v_disb),
                            'finiquito_reopened', v_fin);
end $function$;

commit;

-- Comprobación
-- select column_name from information_schema.columns
--  where table_name in ('loans','commissions')
--    and column_name in ('disburse_in_payroll_date','disbursed_at','disbursed_payroll_period_id',
--                        'paid_outside_payroll','paid_outside_reason','paid_outside_by','paid_outside_marked_at');

-- ROLLBACK (solo si se necesita deshacer; primero revertir el código):
-- begin;
-- CREATE OR REPLACE FUNCTION public._payroll_release_staff_items(...)  -- definición anterior:
--   igual a la de arriba SIN el bloque "Préstamos entregados en esta nómina",
--   SIN "and not paid_outside_payroll" y SIN 'loan_disbursements' en el resultado.
-- alter table commissions drop column if exists paid_outside_marked_at,
--   drop column if exists paid_outside_by, drop column if exists paid_outside_reason,
--   drop column if exists paid_outside_payroll;
-- alter table loans drop column if exists disbursed_payroll_period_id,
--   drop column if exists disbursed_at, drop column if exists disburse_in_payroll_date;
-- commit;
