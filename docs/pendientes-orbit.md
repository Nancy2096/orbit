# Pendientes de Orbit

## Movimientos bancarios y traspasos entre cuentas

### Traspasos: salen antes del 15/12 con el PR #196

Finanzas los necesita para cuadrar Payoneer. El PR #196 (rama `v0/traspasos-desde-main`) sale
de `main` y no depende del #190. Incluye elegir al responsable del gasto de comisión, para cuando
se usa la cuenta `administracion.finanzas@`.

| Paso | Qué hacer | Estado |
| --- | --- | --- |
| A | Aplicar `scripts/bank_transfers_2_aplicar.sql` y comparar la huella de datos antes y después. | Hecho 12/10/2026: sin cambios en los datos existentes (sólo se agregó la columna vacía `expenses.bank_transfer_id` y la categoría "Comisiones bancarias") |
| B | Confirmar que `anon` y `authenticated` no pueden ejecutar las funciones de traspasos ni escribir en `bank_transfers`. | Hecho 12/10/2026 |
| C | Probar el diálogo "Traspaso entre cuentas" en Movimientos, en el preview del #196. | Pendiente |
| D | Fusionar el PR #196 con confirmación. | Hecho 12/10/2026 |

Pruebas con reversión total: `scripts/bank_transfers_1_vista_previa.cjs` y
`scripts/bank_transfers_1b_otros_movimientos.cjs` (gastos, nómina y movimientos manuales no
cambian). Revertir: `scripts/bank_transfers_3_revertir.sql`.

### Tipo de ingreso de facturas: sale antes del 15/12 con el PR #194

Finanzas necesita la clasificación de facturas antes del pago del 15. El PR #194 (rama
`v0/tipo-ingreso-facturas`) ya está actualizado con `main` (incluye el #195 y el #196) y no
depende del #190.

| Paso | Qué hacer | Estado |
| --- | --- | --- |
| A | Correr la vista previa y entregar a finanzas el CSV con la clasificación propuesta por línea. | Hecho 12/10/2026 |
| B | Finanzas revisa el CSV y confirma o corrige las líneas marcadas como dudosas. | Pendiente |
| C | Aplicar `scripts/invoice_income_type_2_aplicar.sql` (con las correcciones de finanzas) y comparar la huella de datos. | Pendiente |
| D | Probar en el preview del #194 sin guardar: Nueva factura, Clonar, Editar, filtro y reportes. | Pendiente |
| E | Fusionar el PR #194 con confirmación. | Pendiente |

- Prueba con reversión total (no cambia datos): `scripts/invoice_income_type_1_vista_previa.cjs`
- Aplicar: `scripts/invoice_income_type_2_aplicar.sql`
- Revertir: `scripts/invoice_income_type_3_revertir.sql`

Qué hace el script:

- Agrega `income_type` (`agency_income` / `client_investment`) a `invoices` como valor por
  defecto y a `invoice_items` como clasificación real de cada línea. Las líneas sin tipo toman
  el de su factura.
- Clasifica las existentes: en las facturas de pagos por cuenta de cliente, la línea del monto
  original queda como `client_investment` y la de comisión como `agency_income`. El resto queda
  como `agency_income`.
- Crea la vista `invoice_income_split` (con `security_invoker`), que usan los reportes para
  excluir sólo las líneas de inversión.

Orden: vista previa, revisión de finanzas, aplicar el SQL y después fusionar el PR.

- `income_type` tiene `agency_income` como valor por defecto (factura y línea). Con el SQL
  aplicado y el PR sin fusionar, la app actual sigue creando facturas; quedan como ingreso de la
  agencia y se pueden reclasificar.
- La pantalla nueva sí pide el tipo de ingreso obligatorio.
- No fusionar el PR antes de aplicar el SQL: el código nuevo falla si la columna no existe.

Los reportes no se rompen en ningún caso: si la vista no existe, siguen sumando el total como antes.

### Proteger movimientos bancarios: después del pago del 15/12/2026

**No aplicar antes del pago del 15/12/2026.** Seguir este orden.

| Paso | Qué hacer | PR / script |
| --- | --- | --- |
| 1 | Fusionar el PR de proteger movimientos bancarios (rama `v0/proteger-movimientos-bancarios`). Si el #196 ya está en `main`, resolver el conflicto en `lib/expense-bank-movement.ts` y conservar `bank_transfer_id`. | PR #190 |
| 2 | Aplicar el cierre de escritura de `bank_movements` desde el navegador y verificar. | `scripts/bank_movements_cerrar_escritura_2_aplicar.sql` |
| 3 | Si se vuelven a crear las funciones de traspasos, confirmar que `anon` y `authenticated` siguen sin poder ejecutarlas. | Ver consulta abajo |
| 4 | Cerrar el PR #192 sin fusionar: el #196 lo reemplaza. | PR #192 |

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

### Paso 4: cerrar el PR #192

Cerrarlo cuando el #190 esté fusionado. Lo de traspasos ya llegó con el #196, así que no hay que
volver a aplicar `scripts/bank_transfers_2_aplicar.sql`.

## Reglas por rol en tablas financieras

Hacerlo en una sola etapa para todas las tablas financieras, no tabla por tabla. Ir después de
cerrar la escritura de `bank_movements` (paso 2 de arriba).

- **`bank_transfers`:** hoy cualquier usuario con sesión (`authenticated`) puede **leer** todos
  los traspasos, porque la política de lectura no filtra nada. Nadie puede escribir desde el
  navegador. No se limita por separado: entra en esta etapa.
- **Tablas a revisar juntas:** `bank_movements`, `bank_transfers`, `bank_accounts`, `expenses`,
  `invoices`, `invoice_items` y las de nómina (`payroll_periods`, `payroll_staff_payments`,
  `payroll_audit_log`).
- **Qué definir:** qué roles pueden leer cada tabla (por ejemplo, finanzas y administración) y
  si las demás personas ven sólo lo suyo o nada. Usar la misma regla de rol que el servidor
  (`requireBankAdmin`) para que la app y la base coincidan.
- **Cómo:** mismo formato que los otros cambios (vista previa con reversión total, aplicar,
  revertir) y comprobar en la app, con un usuario de cada rol, que las pantallas de Finanzas
  siguen cargando.
