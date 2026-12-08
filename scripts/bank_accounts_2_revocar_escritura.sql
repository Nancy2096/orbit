-- Proteger cuentas bancarias · Paso 2: quitar escritura directa desde el navegador.
-- Ejecutar DESPUÉS de que el PR esté publicado en Production: antes de eso, la
-- pantalla anterior todavía escribe directo y dejaría de funcionar.
-- La lectura (SELECT) se queda igual.

begin;

revoke insert, update, delete, truncate on public.bank_accounts from authenticated, anon;

commit;

-- Verificación: authenticated debe quedar sin INSERT, UPDATE, DELETE ni TRUNCATE.
select grantee, string_agg(privilege_type, ', ' order by privilege_type) as privilegios
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'bank_accounts'
group by grantee
order by grantee;
