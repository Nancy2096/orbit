-- =====================================================================
-- Comisiones automáticas por pago de clientes (asesoras comerciales)
--
-- NO EJECUTAR hasta que se apruebe.
--
-- Qué hace:
--   Cada vez que se registra, modifica, cancela o borra un pago de una factura,
--   se sincronizan las comisiones de las asesoras configuradas en
--   Cuentas -> Comisiones por servicios (tabla account_service_commissions).
--
-- Reglas:
--   - Base: subtotal sin IVA de los servicios configurados que vienen en la
--     factura, proporcional al pago (pago / total de la factura, máximo 100%).
--   - Una sola comisión por pago, asesora y servicio (índice único).
--   - Moneda: la del pago (o la de la factura si el pago no la tiene). La
--     nómina la convierte a MXN con el tipo de cambio del colaborador.
--   - period_date = fecha de pago. La nómina ya ubica a quincenales en la
--     quincena del pago y a mensuales en la nómina que les paga ese mes.
--   - Estado inicial y servicios inactivos: se cambian en
--     payment_commission_settings sin tocar código (ver al final).
--   - Si el pago se cancela (status distinto de 'completed'), se borra o deja
--     de aplicar: las comisiones no pagadas se cancelan; las ya pagadas no se
--     tocan, se marcan "pendiente de ajuste" en sus notas y quedan en el
--     historial para descontarse en la siguiente nómina.
--   - Todo se registra en el historial de la factura (finance_history) con el
--     pago de origen.
--   - Los pagos con fecha anterior a auto_start_date (1 dic 2026) no se tocan
--     solos; noviembre se genera con payment_commissions_backfill_nov_2026.sql.
--
-- La sección PRUEBA al final simula pagos y deshace todo (savepoint).
-- La sección REVERTIR (comentada) quita la automatización.
-- =====================================================================

begin;

-- 1) Columnas nuevas en commissions --------------------------------------
alter table public.commissions
  add column if not exists account_service_id uuid
    references public.account_services(id) on delete set null,
  add column if not exists source_payment_number text,
  add column if not exists auto_generated boolean not null default false;

create unique index if not exists commissions_payment_staff_service_uniq
  on public.commissions (payment_id, staff_id, account_service_id)
  where payment_id is not null
    and account_service_id is not null
    and status <> 'cancelled';

-- 2) Ajustes (una sola fila) ----------------------------------------------
create table if not exists public.payment_commission_settings (
  id boolean primary key default true check (id),
  initial_status text not null default 'pending'
    check (initial_status in ('pending', 'approved')),
  include_inactive_services boolean not null default true,
  auto_start_date date not null default date '2026-12-01',
  updated_at timestamptz not null default now()
);
insert into public.payment_commission_settings (id) values (true)
  on conflict (id) do nothing;
alter table public.payment_commission_settings enable row level security;

-- 3) Cálculo: qué comisiones le tocan a un pago ---------------------------
create or replace function public.payment_commission_lines(p_payment_id uuid)
returns table (
  staff_id uuid,
  account_service_id uuid,
  service_name text,
  base_amount numeric,
  commission_percentage numeric,
  commission_amount numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with st as (
    select * from payment_commission_settings where id
  ),
  pay as (
    select p.id, p.amount, i.id as invoice_id, i.total_amount,
           coalesce(i.account_id, p.account_id) as account_id
    from payments p
    join invoices i on i.id = p.invoice_id
    where p.id = p_payment_id
      and p.status = 'completed'
      and coalesce(i.total_amount, 0) > 0
      and coalesce(p.amount, 0) > 0
  ),
  items as (
    select ii.service_id, sum(ii.subtotal) as subtotal
    from invoice_items ii
    join pay on pay.invoice_id = ii.invoice_id
    where ii.service_id is not null
    group by ii.service_id
  ),
  -- Si la cuenta tiene el mismo servicio registrado más de una vez, se usa una
  -- sola configuración por asesora y servicio (la del servicio activo y, si
  -- empatan, la más reciente) para no pagar doble.
  cfg as (
    select distinct on (x.staff_id, asv.service_id)
      x.staff_id,
      asv.id as account_service_id,
      asv.service_id,
      x.commission_percentage,
      coalesce(nullif(asv.custom_name, ''), s.name) as service_name
    from account_service_commissions x
    join account_services asv on asv.id = x.account_service_id
    join pay on asv.account_id = pay.account_id
    left join services s on s.id = asv.service_id
    cross join st
    where x.commission_percentage > 0
      and asv.is_commissionable
      and (st.include_inactive_services or asv.is_active)
    order by x.staff_id, asv.service_id, asv.is_active desc, x.updated_at desc
  )
  select
    cfg.staff_id,
    cfg.account_service_id,
    cfg.service_name,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1), 2),
    cfg.commission_percentage,
    round(items.subtotal * least(pay.amount / pay.total_amount, 1)
          * cfg.commission_percentage / 100, 2)
  from cfg
  join items on items.service_id = cfg.service_id
  cross join pay;
$$;

-- 4) Historial (en el historial de la factura) ----------------------------
create or replace function public.log_payment_commission(
  p_invoice_id uuid, p_action text, p_description text, p_details jsonb
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into finance_history (entity_type, entity_id, action, description, details, user_id)
  select 'invoice', p_invoice_id, p_action, p_description, p_details, finance_history_actor()
  where p_invoice_id is not null;
$$;

-- 5) Sincronización de un pago --------------------------------------------
-- p_skip_staff: asesoras que no se tocan (lo usa el script de noviembre para
-- omitir a quien ya tenga comisión capturada a mano).
create or replace function public.sync_payment_commissions(
  p_payment_id uuid, p_skip_staff uuid[] default '{}'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  st payment_commission_settings%rowtype;
  pay record;
  l record;
  c record;
  v_id uuid;
  v_count integer := 0;
  v_label text;
  v_skip uuid[] := coalesce(p_skip_staff, '{}');
  v_rows integer;
begin
  select * into st from payment_commission_settings where id;

  select p.id, p.agency_id, p.payment_number, p.payment_date, p.invoice_id,
         coalesce(p.client_id, i.client_id) as client_id,
         coalesce(i.account_id, p.account_id) as account_id,
         coalesce(p.currency_id, i.currency_id) as currency_id,
         i.invoice_number
    into pay
    from payments p
    left join invoices i on i.id = p.invoice_id
   where p.id = p_payment_id;
  if not found then
    return 0;
  end if;

  -- Crear o recalcular las que aplican.
  for l in
    select * from payment_commission_lines(p_payment_id) x
    where not (x.staff_id = any (v_skip))
  loop
    v_label := format('Comisión %s%% %s · %s · %s',
      trim_scale(l.commission_percentage), l.service_name,
      coalesce(pay.payment_number, 'pago'), coalesce(pay.invoice_number, 'factura'));

    select * into c
      from commissions
     where payment_id = p_payment_id
       and staff_id = l.staff_id
       and account_service_id = l.account_service_id
       and status <> 'cancelled'
     limit 1;

    if not found then
      insert into commissions (
        agency_id, staff_id, account_id, client_id, payment_id, account_service_id,
        commission_type, description, base_amount, commission_percentage,
        commission_amount, currency_id, status, approved_at, period_date,
        auto_generated, source_payment_number, notes
      ) values (
        pay.agency_id, l.staff_id, pay.account_id, pay.client_id, pay.id, l.account_service_id,
        'sale', v_label, l.base_amount, l.commission_percentage,
        l.commission_amount, pay.currency_id, st.initial_status,
        case when st.initial_status = 'approved' then now() end, pay.payment_date,
        true, pay.payment_number,
        'Generada automáticamente por el pago ' || coalesce(pay.payment_number, '')
      )
      returning id into v_id;
      v_count := v_count + 1;
      perform log_payment_commission(pay.invoice_id, 'commission_generated',
        'Comisión generada: ' || v_label || ' por $' || to_char(l.commission_amount, 'FM999,999,990.00'),
        jsonb_build_object('commission_id', v_id, 'payment_id', pay.id,
          'payment_number', pay.payment_number, 'staff_id', l.staff_id,
          'account_service_id', l.account_service_id, 'base_amount', l.base_amount,
          'percentage', l.commission_percentage, 'amount', l.commission_amount,
          'status', st.initial_status));

    elsif c.status in ('pending', 'approved') then
      if c.commission_amount is distinct from l.commission_amount
         or c.base_amount is distinct from l.base_amount
         or c.commission_percentage is distinct from l.commission_percentage
         or c.period_date is distinct from pay.payment_date
         or c.currency_id is distinct from pay.currency_id then
        update commissions
           set base_amount = l.base_amount,
               commission_percentage = l.commission_percentage,
               commission_amount = l.commission_amount,
               period_date = pay.payment_date,
               currency_id = pay.currency_id,
               description = v_label,
               updated_at = now()
         where id = c.id;
        perform log_payment_commission(pay.invoice_id, 'commission_recalculated',
          'Comisión recalculada por cambio en el pago: ' || v_label,
          jsonb_build_object('commission_id', c.id, 'payment_id', pay.id,
            'before', c.commission_amount, 'after', l.commission_amount,
            'period_date', pay.payment_date));
      end if;

    elsif c.status = 'paid' and c.commission_amount is distinct from l.commission_amount then
      update commissions
         set notes = coalesce(notes || E'\n', '') || to_char(now(), 'YYYY-MM-DD')
               || ': el pago cambió después de pagarse la comisión; pendiente de ajuste por '
               || to_char(l.commission_amount - c.commission_amount, 'FM999,999,990.00'),
             updated_at = now()
       where id = c.id and coalesce(notes, '') not like '%pendiente de ajuste%';
      get diagnostics v_rows = row_count;
      if v_rows > 0 then
        perform log_payment_commission(pay.invoice_id, 'commission_needs_adjustment',
          'Comisión ya pagada con monto distinto al pago actual: ' || v_label,
          jsonb_build_object('commission_id', c.id, 'payment_id', pay.id,
            'paid', c.commission_amount, 'should_be', l.commission_amount,
            'difference', l.commission_amount - c.commission_amount));
      end if;
    end if;
  end loop;

  -- Cancelar las que ya no aplican (pago cancelado, servicio o % quitado).
  for c in
    select cm.* from commissions cm
     where cm.payment_id = p_payment_id
       and cm.auto_generated
       and cm.status <> 'cancelled'
       and not (cm.staff_id = any (v_skip))
       and not exists (
         select 1 from payment_commission_lines(p_payment_id) x
          where x.staff_id = cm.staff_id
            and x.account_service_id = cm.account_service_id)
  loop
    if c.status = 'paid' then
      update commissions
         set notes = coalesce(notes || E'\n', '') || to_char(now(), 'YYYY-MM-DD')
               || ': el pago de origen se canceló o dejó de aplicar después de pagarse; pendiente de ajuste por -'
               || to_char(c.commission_amount, 'FM999,999,990.00'),
             updated_at = now()
       where id = c.id and coalesce(notes, '') not like '%pendiente de ajuste%';
      get diagnostics v_rows = row_count;
      if v_rows > 0 then
        perform log_payment_commission(pay.invoice_id, 'commission_needs_adjustment',
          'Comisión ya pagada cuyo pago se canceló: ' || coalesce(c.description, ''),
          jsonb_build_object('commission_id', c.id, 'payment_id', pay.id,
            'paid', c.commission_amount, 'difference', -c.commission_amount));
      end if;
    else
      update commissions
         set status = 'cancelled',
             rejection_reason = 'Pago ' || coalesce(pay.payment_number, '') || ' cancelado o ya no aplica',
             updated_at = now()
       where id = c.id;
      perform log_payment_commission(pay.invoice_id, 'commission_cancelled',
        'Comisión cancelada: ' || coalesce(c.description, ''),
        jsonb_build_object('commission_id', c.id, 'payment_id', pay.id,
          'amount', c.commission_amount, 'previous_status', c.status));
    end if;
  end loop;

  return v_count;
end;
$$;

-- 6) Triggers en payments ---------------------------------------------------
create or replace function public.trg_payment_commissions()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  st payment_commission_settings%rowtype;
  c record;
begin
  if TG_OP = 'DELETE' then
    -- La FK commissions.payment_id no permitiría borrar el pago: se desliga
    -- conservando el folio de origen en source_payment_number.
    for c in select * from commissions where payment_id = OLD.id loop
      if c.auto_generated and c.status in ('pending', 'approved') then
        update commissions
           set status = 'cancelled', payment_id = null,
               source_payment_number = coalesce(source_payment_number, OLD.payment_number),
               rejection_reason = 'Pago ' || coalesce(OLD.payment_number, '') || ' eliminado',
               updated_at = now()
         where id = c.id;
        perform log_payment_commission(OLD.invoice_id, 'commission_cancelled',
          'Comisión cancelada por pago eliminado: ' || coalesce(c.description, ''),
          jsonb_build_object('commission_id', c.id, 'payment_id', OLD.id,
            'payment_number', OLD.payment_number, 'amount', c.commission_amount));
      else
        update commissions
           set payment_id = null,
               source_payment_number = coalesce(source_payment_number, OLD.payment_number),
               notes = case when c.status = 'paid'
                 then coalesce(notes || E'\n', '') || to_char(now(), 'YYYY-MM-DD')
                      || ': el pago de origen ' || coalesce(OLD.payment_number, '')
                      || ' se eliminó después de pagarse; pendiente de ajuste por -'
                      || to_char(c.commission_amount, 'FM999,999,990.00')
                 else notes end,
               updated_at = now()
         where id = c.id;
        if c.status = 'paid' then
          perform log_payment_commission(OLD.invoice_id, 'commission_needs_adjustment',
            'Comisión ya pagada cuyo pago se eliminó: ' || coalesce(c.description, ''),
            jsonb_build_object('commission_id', c.id, 'payment_id', OLD.id,
              'payment_number', OLD.payment_number, 'paid', c.commission_amount,
              'difference', -c.commission_amount));
        end if;
      end if;
    end loop;
    return OLD;
  end if;

  select * into st from payment_commission_settings where id;
  if NEW.payment_date < st.auto_start_date
     and not exists (select 1 from commissions where payment_id = NEW.id and auto_generated) then
    return NEW;
  end if;

  perform sync_payment_commissions(NEW.id);
  return NEW;
end;
$$;

drop trigger if exists trg_payment_commissions on public.payments;
create trigger trg_payment_commissions
  after insert or update of amount, payment_date, status, invoice_id, currency_id
  on public.payments
  for each row execute function public.trg_payment_commissions();

drop trigger if exists trg_payment_commissions_delete on public.payments;
create trigger trg_payment_commissions_delete
  before delete on public.payments
  for each row execute function public.trg_payment_commissions();

-- Solo los triggers (como dueño) usan estas funciones; nadie las llama desde la app.
revoke all on function public.payment_commission_lines(uuid) from public, anon, authenticated;
revoke all on function public.sync_payment_commissions(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.log_payment_commission(uuid, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.trg_payment_commissions() from public, anon, authenticated;

-- 7) PRUEBA: simula y deshace -----------------------------------------------
savepoint prueba;

-- Generación con los dos pagos de noviembre que tienen configuración.
select p.payment_number, sync_payment_commissions(p.id) as generadas
  from payments p
 where p.payment_number in ('PAG-2026-00088', 'PAG-2026-00078');

select c.source_payment_number, s.first_name || ' ' || s.last_name as asesora,
       c.description, c.base_amount, c.commission_percentage,
       c.commission_amount, cur.code as moneda, c.status, c.period_date
  from commissions c
  join staff s on s.id = c.staff_id
  left join currencies cur on cur.id = c.currency_id
 where c.auto_generated
 order by 1, 2, 3;
-- Esperado: Heidy SEO 15.84 + Redes 13.35 USD (Garnier) y
--           Paulina SEO + Redes = 345.00 MXN (TOK), todas 'pending'.

-- Volver a sincronizar no duplica (debe regresar 0).
select sync_payment_commissions(id) as duplicadas
  from payments where payment_number = 'PAG-2026-00088';

-- Cancelar el pago cancela sus comisiones no pagadas.
update payments set status = 'refunded' where payment_number = 'PAG-2026-00088';
select description, status, rejection_reason
  from commissions where source_payment_number = 'PAG-2026-00088';

rollback to savepoint prueba;

commit;

-- =====================================================================
-- CAMBIAR AJUSTES (sin tocar código)
--   Nacer aprobadas:          update payment_commission_settings set initial_status = 'approved', updated_at = now();
--   Excluir inactivos:        update payment_commission_settings set include_inactive_services = false, updated_at = now();
-- =====================================================================

-- =====================================================================
-- REVERTIR la automatización (las comisiones ya creadas se conservan):
-- begin;
--   drop trigger if exists trg_payment_commissions on public.payments;
--   drop trigger if exists trg_payment_commissions_delete on public.payments;
--   drop function if exists public.trg_payment_commissions();
--   drop function if exists public.sync_payment_commissions(uuid, uuid[]);
--   drop function if exists public.log_payment_commission(uuid, text, text, jsonb);
--   drop function if exists public.payment_commission_lines(uuid);
--   drop table if exists public.payment_commission_settings;
-- commit;
-- Solo si no quedó ninguna comisión automática (select count(*) from commissions where auto_generated):
--   drop index if exists public.commissions_payment_staff_service_uniq;
--   alter table public.commissions drop column auto_generated,
--     drop column source_payment_number, drop column account_service_id;
-- =====================================================================
