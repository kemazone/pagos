# Orquestador de pagos

API REST donde cada suscriptor carga sus credenciales de una o varias pasarelas de pago y opera con todas de forma unificada (cobrar, consultar, reintegrar, recibir notificaciones).

Toma el stack, la arquitectura, la forma de trabajo y la guía de interfaz del proyecto gestión de bienes (`kemazone/gestion-app`).

## Documentos
- [`CLAUDE.md`](CLAUDE.md): normas del proyecto.
- [`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md): stack, capas, adaptadores de pasarela, multisuscriptor, secretos, CI/CD.
- [`docs/GUIA-API.md`](docs/GUIA-API.md): cómo se diseña cada endpoint y lista de revisión.
- [`docs/GUIA-UI.md`](docs/GUIA-UI.md): guía de interfaz del panel del suscriptor.
- [`docs/openapi.yaml`](docs/openapi.yaml): descripción OpenAPI de la API (también en `GET /api/v1/openapi.yaml`).

## Puesta en marcha
1. Node.js 22 (mínimo 18) y SQL Server (o `DB_DIALECT=sqlite` para probar en local, con `npm i sqlite3`).
2. `npm install`
3. Copiar `.env.example` como `.env` y completar al menos `JWT_SECRET`, `CLAVE_CIFRADO` y los datos de la base. Sin `JWT_SECRET` o sin `CLAVE_CIFRADO` el servidor no arranca.
4. Crear el primer suscriptor con su administrador:
   `npm run crear-suscriptor -- --nombre "Comercio SA" --usuario admin@comercio --clave "una-clave-larga"`
5. `npm start` (o `npm run dev`). Al iniciar crea las tablas que faltan y aplica las migraciones pendientes (`npm run migrar -- --estado` para ver el estado).
6. `npm test` corre todos los tests con la base simulada; `npm test -- api` corre solo los que tienen «api» en el nombre.

## Primeros pasos con la API
Todas las rutas van bajo `/api/v1`. La credencial va siempre en `Authorization: Bearer <credencial>`.

```bash
# 1. Iniciar sesión en el panel (usuario y clave) -> token
curl -X POST http://localhost:3100/api/v1/sesiones -H 'content-type: application/json' \
  -d '{"usuario":"admin@comercio","clave":"una-clave-larga"}'

# 2. Crear una API key de prueba para la integración (la clave completa se muestra una sola vez)
curl -X POST http://localhost:3100/api/v1/api-keys -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"nombre":"Tienda web","ambiente":"prueba"}'

# 3. Usarla
curl http://localhost:3100/api/v1/yo -H "authorization: Bearer op_prueba_…"
```

Los pasos siguientes del ejemplo de punta a punta (cargar credenciales de una pasarela → cobrar → recibir el webhook) se agregan con esas funciones.

## Versiones

### 0.1.0: esqueleto de la API
Base sobre la que se construyen las pasarelas, sin lógica de ninguna pasarela todavía.
- **App Express con versión en la ruta** (`/api/v1`) y descripción **OpenAPI** publicada en `GET /api/v1/openapi.yaml`. Un test verifica que cada operación documentada exista y tenga ejemplo, para que documentación y código no se separen.
- **Formato único de error** (`{ error: { codigo, mensaje, campo?, … } }`, `src/middleware/errores.js`), también para JSON mal formado, rutas inexistentes y errores inesperados (que no exponen detalles internos).
- **Aislamiento por suscriptor** (`src/tenant.js`, tomado de gestión de bienes sin el catálogo global): toda tabla de datos se define con `tdef()` y queda filtrada y sellada con `SuscriptorId`; sin contexto de suscriptor la consulta falla.
- **Autenticación**: sesión del panel con usuario y clave (JWT con el suscriptor activo; si el usuario opera en varios, elige) y **API keys** por suscriptor y ambiente (`op_prueba_…`, `op_produccion_…`) para las integraciones. Se guarda solo el hash, la clave se muestra una vez, se revoca sin borrar. Solo un ADMIN del panel las administra.
- **Idempotency-Key** genérica (`src/middleware/idempotencia.js`), lista para los endpoints que muevan dinero; **límite de pedidos** por credencial con encabezados `RateLimit-*`; **paginación por cursor**.
- **Secretos**: `src/seguridad/secretos.js` de gestión de bienes con `CLAVE_CIFRADO` obligatoria (el servidor no arranca sin ella).
- Migraciones (runner idempotente, sin migraciones todavía), log a archivo y runner de tests tomados de gestión de bienes. CI corre los tests en cada push y PR; el despliegue a KEMASRV y al servidor nuevo queda para cuando estén definidos.

### 0.0.1: definiciones iniciales
Normas, arquitectura y guías adaptadas de gestión de bienes.
