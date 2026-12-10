# Pendientes de Orbit

## Movimientos bancarios y traspasos entre cuentas

**No aplicar nada antes del pago del 15/12/2026.** Después del pago, seguir este orden.
No saltar pasos: cada uno depende del anterior.

| Paso | Qué hacer | PR / script |
| --- | --- | --- |
| 1 | Fusionar el PR de proteger movimientos bancarios (rama `v0/proteger-movimientos-bancarios`). | PR #190 |
| 2 | Aplicar el cierre de escritura de `bank_movements` desde el navegador y verificar. | `scripts/bank_movements_cerrar_escritura_2_aplicar.sql` |
| 3 | Antes de aplicar traspasos, confirmar que `anon` y `authenticated` **no** pueden ejecutar directamente las funciones de traspasos (sólo `service_role`). | Ver consulta abajo |
| 4 | Aplicar el SQL de traspasos. | `scripts/bank_transfers_2_aplicar.sql` |
| 5 | Probar el diálogo "Traspaso entre cuentas" en Movimientos, en el preview. | PR #192 |
| 6 | Fusionar el PR de traspasos (rama `v0/traspasos-bancarios`). | PR #192 |
| 7 | Aplicar el tipo de ingreso por línea de factura y fusionar su PR (rama `v0/tipo-ingreso-facturas`). | `scripts/invoice_income_type_2_aplicar.sql` |

### Paso 2: cierre de `bank_movements`

- Vista previa (antes de aplicar): `scripts/bank_movements_cerrar_escritura_1_vista_previa.sql`
- Aplicar: `scripts/bank_movements_cerrar_escritura_2_aplicar.sql`
- Revertir: `scripts/bank_movements_cerrar_escritura_3_revertir.sql`
- Pruebas con reversión total (no cambian datos): `scripts/pr190_rollback_tests.cjs`
- Verificar: `anon` y `authenticated` ya no tienen `INSERT`, `UPDATE` ni `DELETE` en
  `bank_movements`, y no quedan las políticas `bank_movements_insert`, `bank_movements_update`
  ni `bank_movements_delete`. Comprobar en la app que registrar, editar y borrar movimientos
  manuales sigue funcionando por el servidor.

### Paso 3: permisos de las funciones de traspasos

Funciones: `bank_transfer_create`, `bank_transfer_void` y `bank_movements_guard_transfer`.
El script de aplicar ya les quita permisos a `public`, `anon` y `authenticated` y sólo se los
da a `service_role`. Después de aplicarlo, esta consulta debe regresar `false` en todas las
columnas de `anon` y `authenticated`:

```sql
select p.proname,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
       has_function_privilege('service_role', p.oid, 'execute')  as service_role
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('bank_transfer_create', 'bank_transfer_void', 'bank_movements_guard_transfer');
```

`bank_transfer_create` y `bank_transfer_void` deben tener `service_role = true`. Un `DROP` +
`CREATE` de estas funciones restablece los permisos por defecto: si se vuelven a crear, repetir
los `revoke` del final del script de aplicar.

### Paso 4: traspasos

- Prueba con reversión total (no cambia datos): `scripts/bank_transfers_1_vista_previa.cjs`
- Aplicar: `scripts/bank_transfers_2_aplicar.sql`
- Revertir: `scripts/bank_transfers_3_revertir.sql`

Mientras el SQL no esté aplicado, las rutas `/api/bank-transfers` fallan; por eso el PR #192
se fusiona hasta el paso 6.

### Paso 7: tipo de ingreso de facturas

Sólo después de terminar los pasos 1 a 6.

- Prueba con reversión total (no cambia datos): `scripts/invoice_income_type_1_vista_previa.cjs`
- Aplicar: `scripts/invoice_income_type_2_aplicar.sql`
- Revertir: `scripts/invoice_income_type_3_revertir.sql`

Qué hace el script:

- Agrega `income_type` (`agency_income` / `client_investment`) a `invoices` como valor por
  defecto y a `invoice_items` como clasificación real de cada línea. Las líneas sin tipo toman
  el de su factura.
- Clasifica las existentes: en las 42 facturas de pagos por cuenta de cliente, la línea del monto
  original queda como `client_investment` y la de comisión como `agency_income`. El resto queda
  como `agency_income`.
- Crea la vista `invoice_income_split` (con `security_invoker`), que usan los reportes para
  excluir sólo las líneas de inversión.

Orden dentro del paso: correr la vista previa, aplicar el SQL y **en seguida** fusionar el PR,
en un momento sin facturación en curso. `invoices.income_type` es obligatorio y no tiene valor
por defecto, así que:

- Con el SQL aplicado y el PR sin fusionar, el código anterior no puede crear facturas (ni desde
  pagos por cuenta de cliente ni desde prefacturas) porque no envía `income_type`.
- Con el PR fusionado y el SQL sin aplicar, el código nuevo falla porque la columna no existe.

Mientras el despliegue de producción termina (1 a 2 minutos), no crear facturas. Los reportes
no se rompen en ningún caso: si la vista no existe, siguen sumando el total como antes.
