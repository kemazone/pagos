# Arquitectura

Servicio donde cada **suscriptor** carga sus credenciales de una o varias pasarelas de pago y opera con todas a través de una sola API. Se toma como base la arquitectura de gestión de bienes (`kemazone/gestion-app`, rama `feature/produccion`); este documento dice qué se reutiliza tal cual y qué cambia por ser una API de pagos.

## 1. Stack (igual que gestión de bienes)

| Pieza | Elección | Notas |
|---|---|---|
| Lenguaje | Node.js 22 (mínimo 18) | Mismo runtime del servidor de gestión de bienes. |
| HTTP | Express 4 | |
| Datos | Sequelize 6, SQL Server por defecto | `DB_DIALECT=sqlite\|mysql\|postgres` como alternativa. |
| Autenticación | JWT (`jsonwebtoken`) + `bcryptjs` | Para el panel. Las integraciones usan API keys (ver 4). |
| Configuración | `dotenv` + `.env.example` documentado línea por línea | |
| Frontend del panel | HTML + JS + CSS sin framework (`public/`), PWA | Igual que gestión de bienes; se rige por `docs/GUIA-UI.md`. |
| Tests | Runner propio (`test/ejecutar.js`), un `*.test.js` por proceso, base simulada en memoria | `npm test`, `npm test -- <nombre>`. |
| Log | Copia de la consola a `logs/app-AAAA-MM-DD.log` | Mismas variables `LOG_*`. Nunca se registran secretos ni datos personales completos. |

## 2. Estructura de carpetas

```
src/
  server.js            arranque: base, migraciones pendientes, rutas
  config/              db.js, ambiente
  tenant.js            aislamiento por suscriptor (hooks de Sequelize)
  seguridad/           secretos.js (AES-256-GCM), apikeys.js
  middleware/          auth (JWT del panel / API key), permisos, idempotencia
  entities/ models/    definición de tablas
  repositories/        acceso a datos genérico
  routes/              /api/v1/... (index.js arma el router de la versión)
  app.js               arma la app Express (la usan server.js y los tests)
  pasarelas/           un adaptador por pasarela + interfaz común
    interfaz.js
    mercadopago/       primero: se toma de gestion-app/src/mercadopago
  cobros/              servicio de cobros (orquesta adaptadores, estados, eventos)
  webhooks/            entrada (de las pasarelas) y salida (al suscriptor)
  migraciones/         NNN_descripcion.js, idempotentes y aditivas
public/                panel del suscriptor
test/
docs/
```

## 3. Multisuscriptor (de «multiempresa»)

Se reutiliza `src/tenant.js` de gestión de bienes, con **suscriptor** en lugar de empresa:
- Toda lectura, conteo, modificación o borrado se limita al suscriptor del pedido; toda alta se sella con él; no se puede cambiar el suscriptor de un registro; las claves foráneas apuntan a registros del mismo suscriptor.
- Sin contexto de suscriptor, la operación **falla** (no devuelve todo). Webhooks entrantes, migraciones y tareas programadas usan `tenant.sistema()` y resuelven el suscriptor explícitamente.
- Superadministrador de la plataforma (`Usuario.esSuperAdmin`, se crea con `npm run crear-superadmin`): da de alta, edita, habilita o deshabilita suscriptores desde el panel (`/plataforma/suscriptores`, que corre como sistema y filtra explícitamente); ve quiénes los administran, no sus datos de negocio. Si no trabaja en ninguna suscripción, su sesión no tiene suscriptor (*sesión de la plataforma*) y solo sirve para la plataforma.

## 4. Autenticación

| Quién | Cómo |
|---|---|
| Personas en el panel | Usuario y clave → JWT con el suscriptor activo (igual que gestión de bienes). Roles y permisos por pantalla y por entidad. El panel web (`/panel/`) recibe el JWT en una **cookie HttpOnly, SameSite=Strict** (`pagos_sesion`, solo para `/api/v1`), que solo se acepta con el encabezado `Pagos-Panel: 1` (defensa contra CSRF); el JavaScript del panel nunca ve el token. Límite de intentos fallidos de ingreso por usuario y por dirección. |
| Plataforma (superadministradores) | Mismo ingreso del panel. Las rutas `/plataforma` exigen un usuario superadministrador, sea cual sea el suscriptor de la sesión; sin suscripciones, la sesión no tiene suscriptor y el resto de la API responde `403 sesion_de_plataforma`. |
| Sistemas del suscriptor (integraciones) | **API key** por suscriptor y ambiente (prueba / producción), en el encabezado `Authorization: Bearer <clave>`. Formato `op_prueba_…` / `op_produccion_…`. Se guarda solo el hash; se muestra completa una única vez al crearla; se revoca sin borrarla (rotar = crear otra y revocar la vieja). Solo un usuario ADMIN la administra desde el panel. |

## 5. Pasarelas: un adaptador por pasarela

Cada pasarela implementa la misma interfaz. **El contrato completo, los estados, el modelo de datos, la idempotencia y los webhooks están en [`INTERFAZ-PASARELAS.md`](INTERFAZ-PASARELAS.md)**, que manda donde este resumen difiera. Lo específico de cada una queda dentro de su carpeta:

- `probarCredenciales(credenciales)`
- `crearCobro(pedido)` → cobro normalizado (incluye link de pago o QR cuando corresponde)
- `consultarCobro(idExterno)`
- `capturar(idExterno, importe?)` (cobros en dos pasos)
- `reintegrar(idExterno, importe?)` (total o parcial)
- `cancelar(idExterno)`
- `validarWebhook(pedidoHttp)` y `normalizarWebhook(cuerpo)` → evento normalizado
- `capacidades()` → qué soporta (reintegro parcial, QR, Point, suscripciones…), para que la API responda con claridad cuando algo no aplica.

**Estados unificados del cobro:** `pendiente`, `autorizado`, `aprobado`, `rechazado`, `cancelado`, `reintegrado`, `reintegro_parcial`, `en_disputa`, `contracargo`. Cada adaptador traduce los estados propios de su pasarela a estos y conserva el original en el evento.

**Pasarelas soportadas (decisión del 10/12), en este orden:**

| # | Pasarela | Carpeta | Punto de partida |
|---|---|---|---|
| 1 | Mercado Pago | `src/pasarelas/mercadopago/` | Lo ya resuelto en gestión de bienes (`src/mercadopago`: cliente, OAuth para conectar la cuenta con un clic, cobros, webhooks con token por empresa y validación de `x-signature`, conciliación). |
| 2 | Mobbex | `src/pasarelas/mobbex/` | Integración nueva. Revisar su documentación de checkout, operaciones y webhooks antes de diseñar el adaptador. |
| 3 | Getnet | `src/pasarelas/getnet/` | Integración nueva (0.5.0): OAuth `client_credentials` de la API regional, link de pago con Web Checkout, reintegros y webhooks con Basic. Falta validarla en sandbox y sumar QR y Point (Integrated POS). |

La interfaz común se diseña con Mercado Pago, pero teniendo a la vista las tres: lo que solo una soporta se declara en `capacidades()`, no se fuerza en la interfaz.

## 6. Credenciales y secretos

- Se reutiliza `src/seguridad/secretos.js` (AES-256-GCM).
- **Cambio respecto de gestión de bienes:** `CLAVE_CIFRADO` es **obligatoria**; si falta, el servidor no arranca (no se usa `JWT_SECRET` como reemplazo).
- Las credenciales se guardan por suscriptor, pasarela y ambiente. La API las devuelve enmascaradas (`APP_USR-…a1b2`).
- **Nunca** se guardan datos de tarjeta: se usan los tokens o checkouts de cada pasarela, para quedar fuera del alcance de PCI DSS en lo posible.

## 7. Cobros, idempotencia y registro de eventos

- Toda operación que crea o cambia un cobro acepta `Idempotency-Key`. La misma clave con el mismo cuerpo devuelve la misma respuesta; con otro cuerpo, error 409.
- **Registro de eventos** (misma idea que el «libro de movimientos» de producción en gestión de bienes): cada cambio de estado de un cobro es un evento inalterable (origen: API, webhook, conciliación; estado anterior y nuevo; datos crudos de la pasarela). El estado actual se deriva de ahí; no se edita a mano.
- Conciliación periódica contra cada pasarela para corregir webhooks perdidos (como la conciliación con Mercado Pago de gestión de bienes).

## 8. Webhooks

- **Entrada:** una URL por suscriptor y pasarela con token propio (`/api/v1/webhooks/<pasarela>/<token>`); se valida la firma de la pasarela antes de procesar. Se responde rápido y se procesa sin bloquear.
- **Salida:** el suscriptor registra su URL; se le envía el evento normalizado, firmado con HMAC (clave propia del suscriptor), con reintentos espaciados y registro de cada intento.

## 9. Migraciones y versiones

Igual que gestión de bienes: al iniciar se crean las tablas faltantes y se aplican las migraciones pendientes (`schema_migraciones`); `npm run migrar -- --estado`; `MIGRAR_AL_INICIAR=0` lo desactiva. Versionado en `package.json`, tag `v<versión>` al pasar por QA.

## 10. CI/CD (a confirmar)

Se propone el mismo circuito de gestión de bienes (`docs/CI-CD.md` de ese repo): tests en cada push y PR; push a `main` con tests OK → QA y tag de versión; «Deploy a producción» manual por versión con tag, con respaldo de la base antes y vuelta atrás automática si falla.
**Despliegues (decisión del 10/12):** dos instalaciones.
- **KEMASRV**: el servidor actual de gestión de bienes (Windows, runner self-hosted, servicio con NSSM, `D:\DEPLOY`). Se reutilizan los scripts de despliegue de ese repo.
- **Servidor nuevo** (en preparación): también Windows. Se prepara igual que KEMASRV (`preparar-servidor.ps1` de gestión de bienes: NSSM, carpetas, permisos y su propio runner self-hosted, con una etiqueta distinta para elegirlo). El flujo de «Deploy a producción» elige el destino, igual que hoy elige entre ambientes en gestión de bienes.
- Cada instalación tiene su propio `.env`, su propia base y su propia `CLAVE_CIFRADO`.

## 11. Preguntas abiertas
- _Resuelto el 11/12:_ panel web en el mismo repo (`public/`, servido en `/panel/`), primero con ingreso, pasarelas y API keys. El alta de suscriptores la hace solo la plataforma; «suscripción» por ahora es alta y configuración, sin planes ni cobro del servicio.
- ¿Misma base SQL Server que gestión de bienes, o una propia? (Se recomienda una propia.)
- ¿Gestión de bienes pasará a cobrar a través de este orquestador?
