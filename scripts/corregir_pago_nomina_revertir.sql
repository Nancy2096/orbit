-- Retira "Corregir pago": borra las funciones y deja la lista de acciones de la bitácora como estaba.
-- No toca movimientos. Si ya se usó el botón, se detiene: primero revierte cada corrección con el botón
-- (o decide conservar el historial) antes de correr esto.
begin;

do $$
begin
  if exists (select 1 from public.payroll_audit_log where action in ('payment_corrected', 'payment_correction_reverted')) then
    raise exception 'Ya hay correcciones de pago en la bitácora; no se retira para no perder historial';
  end if;
end $$;

drop function if exists public.payroll_correct_staff_payment(uuid, uuid, date, uuid, text, text, uuid);
drop function if exists public.payroll_revert_staff_payment(uuid, uuid, text, text, uuid);
drop function if exists public.payroll_check_payment_correction(uuid, text, text);

alter table public.payroll_audit_log drop constraint payroll_audit_log_action_check;
alter table public.payroll_audit_log add constraint payroll_audit_log_action_check check (action = any (array[
  'payment_date_set', 'payment_date_corrected', 'reconciled', 'unreconciled', 'entry_edited',
  'staff_payment_cancelled', 'period_payment_cancelled', 'duplicate_movements_removed',
  'period_payment_date_corrected', 'tax_config_inherited', 'tax_config_changed',
  'staff_payment_date_split', 'staff_payment_date_unsplit', 'payment_date_reverted',
  'breakdown_lines_rebuilt', 'breakdown_lines_rebuild_reverted', 'exchange_rate_set',
  'exchange_rate_changed', 'exchange_rate_backfilled', 'bank_movement_account_corrected',
  'bank_movement_account_reverted'
]::text[]));

commit;
