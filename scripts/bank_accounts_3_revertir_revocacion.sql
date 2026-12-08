-- Proteger cuentas bancarias · Reversión del paso 2.
-- Devuelve a authenticated la escritura directa sobre bank_accounts.
-- Usar solo si algo se rompe después de revocar. El paso 1 no necesita
-- revertirse: la columna, el historial y las funciones no afectan a nada más.

begin;

grant insert, update, delete on public.bank_accounts to authenticated;

commit;
