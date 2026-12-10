# Normas del proyecto

Proyecto hermano de gestión de bienes (`kemazone/gestion-app`): mismo stack, misma forma de trabajo y misma guía de interfaz, adaptados a una API de pagos. Todo (código, comentarios, mensajes, documentación) en español.

## Antes de tocar algo
- **Arquitectura:** `docs/ARQUITECTURA.md` (capas, adaptadores de pasarela, multisuscriptor, secretos).
- **API:** antes de crear o cambiar un endpoint, leer `docs/GUIA-API.md` y cumplir su lista de revisión.
- **Interfaz (UX/UI):** antes de crear o modificar una pantalla del panel, leer `docs/GUIA-UI.md` y cumplir su lista de revisión (sección 10). Al cerrar una pantalla nueva, revisarla en ancho de escritorio y en panel angosto antes de entregarla.

## Reglas que no se negocian
- **Aislamiento por suscriptor:** toda consulta corre en el contexto de un suscriptor (`src/tenant.js`). Sin contexto, la operación falla; las tareas del sistema lo declaran con `tenant.sistema()`.
- **Secretos cifrados:** las credenciales de las pasarelas se guardan solo cifradas (`src/seguridad/secretos.js`), nunca se devuelven completas por la API ni se escriben en el log.
- **Nunca se guardan datos de tarjeta** (número, CVV, banda). Se trabaja con los tokens o los checkouts de cada pasarela.
- **Los cobros son idempotentes** (`Idempotency-Key`) y todo cambio de estado queda en el registro de eventos; los estados no se editan a mano.
- **Migraciones idempotentes y solo aditivas** en `src/migraciones/` (el código anterior tiene que seguir funcionando con la base nueva).
- **Cada cambio con su test** (`npm test`, base simulada, sin servidor de base de datos).

## Forma de trabajo
- Ramas `feature/…`, `fix/…`, `hotfix/…`; nada se despliega desde una rama de feature.
- Cada entrega sube `version` en `package.json` y agrega su sección al README (qué cambia y por qué, con la versión).
