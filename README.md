# Orquestador de pagos

API REST donde cada suscriptor carga sus credenciales de una o varias pasarelas de pago y opera con todas de forma unificada (cobrar, consultar, reintegrar, recibir notificaciones).

Toma el stack, la arquitectura, la forma de trabajo y la guía de interfaz del proyecto gestión de bienes (`kemazone/gestion-app`).

## Documentos
- [`CLAUDE.md`](CLAUDE.md): normas del proyecto.
- [`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md): stack, capas, adaptadores de pasarela, multisuscriptor, secretos, CI/CD.
- [`docs/INTERFAZ-PASARELAS.md`](docs/INTERFAZ-PASARELAS.md): contrato común de las pasarelas (Mercado Pago, Mobbex, Getnet), estados, modelo de datos, idempotencia, eventos y webhooks.
- [`docs/GUIA-API.md`](docs/GUIA-API.md): cómo se diseña cada endpoint y lista de revisión.
- [`docs/GUIA-UI.md`](docs/GUIA-UI.md): guía de interfaz del panel del suscriptor.
- [`docs/openapi.yaml`](docs/openapi.yaml): descripción OpenAPI de la API (también en `GET /api/v1/openapi.yaml`).

## Puesta en marcha
1. Node.js 22 (mínimo 18) y SQL Server (o `DB_DIALECT=sqlite` para probar en local, con `npm i sqlite3`).
2. `npm install`
3. Copiar `.env.example` como `.env` y completar al menos `JWT_SECRET`, `CLAVE_CIFRADO` y los datos de la base. Sin `JWT_SECRET` o sin `CLAVE_CIFRADO` el servidor no arranca.
4. Crear el superadministrador de la plataforma, que da de alta los suscriptores desde el panel:
   `npm run crear-superadmin -- --usuario plataforma@empresa --clave "una-clave-larga" [--nombre "Mesa de ayuda"]`
   (Sin panel, `npm run crear-suscriptor -- --nombre "Comercio SA" --usuario admin@comercio --clave "una-clave-larga"` sigue creando un suscriptor con su administrador.)
5. `npm start` (o `npm run dev`). Al iniciar crea las tablas que faltan y aplica las migraciones pendientes (`npm run migrar -- --estado` para ver el estado).
6. `npm test` corre todos los tests con la base simulada; `npm test -- api` corre solo los que tienen «api» en el nombre.

## Panel web
Con el servidor andando, el panel está en `http://localhost:3100/panel/` (la raíz `/` lleva ahí). El superadministrador entra con el usuario creado con `npm run crear-superadmin` y da de alta cada suscriptor con su primer administrador; ese administrador suma al resto de su equipo.

Para cada suscripción:
- **Pasarelas:** estado de cada una por ambiente, conexión con un clic (Mercado Pago y Mobbex) o carga de credenciales a mano, prueba de la conexión, URL de notificaciones para copiar, desconexión, y sucursales, cajas y terminales (QR y Point).
- **API keys:** crear (la clave se muestra una sola vez), listar y revocar.
- **Equipo:** quién entra al panel y con qué rol (administrador u operador); sumar, cambiar el rol, desactivar y reactivar.
- **Mi suscripción:** nombre, CUIT y estado.
- Selector de ambiente (prueba / producción) y de suscripción, si el usuario opera en varias. **Mi cuenta** (el nombre arriba a la derecha): cambiar la clave.

Para la plataforma (solo superadministradores):
- **Suscriptores:** listado con filtro por estado, alta con su primer administrador, edición de nombre y CUIT, y habilitar / deshabilitar.

Las pantallas siguen `docs/GUIA-UI.md`. El panel no usa framework ni paso de compilación: son `public/index.html`, `public/app.js` y `public/styles.css`.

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

# 4. Cargar las credenciales de Mercado Pago (desde el panel, rol ADMIN). Vuelven enmascaradas, con la URL de webhook a configurar.
curl -X PUT 'http://localhost:3100/api/v1/pasarelas/mercadopago/credenciales?ambiente=prueba' -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"accessToken":"TEST-…","secretoWebhook":"…"}'
#    o conectar la cuenta con un clic: POST /pasarelas/mercadopago/oauth?ambiente=prueba -> { url } (abrirla en el navegador)

# 5. Probarlas contra Mercado Pago
curl -X POST http://localhost:3100/api/v1/pasarelas/mercadopago/prueba -H "authorization: Bearer op_prueba_…"
```

```bash
# 6. Registrar la URL de tu sistema que recibe los eventos (el secreto se muestra una sola vez)
curl -X POST http://localhost:3100/api/v1/webhooks/destinos -H "authorization: Bearer op_prueba_…" -H 'content-type: application/json' \
  -d '{"url":"https://tienda.example/pagos/webhook","eventos":["*"]}'

# 7. Cobrar: link de pago (modo checkout). Idempotency-Key es obligatoria; si reintentás, usá la misma.
curl -X POST http://localhost:3100/api/v1/cobros -H "authorization: Bearer op_prueba_…" -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"pasarela":"mercadopago","importe":1500.50,"descripcion":"Pedido 1043","referencia":"PED-1043"}'
#    -> { "id": "3f0c…", "estado": "pendiente", "urlPago": "https://www.mercadopago.com.ar/checkout/…", "version": 1, … }
#    Otros modos: "modo":"token" con el token de tarjeta de Mercado Pago, "modo":"qr" con "qr":{"caja":"…"}, "modo":"point" con "point":{"terminal":"…"}

# 8. Cuando el comprador paga, la pasarela avisa al orquestador, este consulta el estado y te envía el evento:
#    POST https://tienda.example/pagos/webhook   Pagos-Evento-Id: 84   Pagos-Firma: t=1765461821,v1=5d2c…
#    { "id": "84", "tipo": "cobro.aprobado", "creadoEn": "…", "cobro": { "id": "3f0c…", "estado": "aprobado", "version": 2, … } }

# 9. Consultar, ver el historial, devolver
curl http://localhost:3100/api/v1/cobros/3f0c… -H "authorization: Bearer op_prueba_…"
curl http://localhost:3100/api/v1/cobros/3f0c…/eventos -H "authorization: Bearer op_prueba_…"
curl -X POST http://localhost:3100/api/v1/cobros/3f0c…/reintegros -H "authorization: Bearer op_prueba_…" -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"importe":300}'
```

### Verificar los webhooks que te enviamos
Cada evento llega firmado con el secreto del destino. Verificá la firma sobre el cuerpo **tal como llegó**, descartá los de más de 5 minutos, los repetidos (`Pagos-Evento-Id`) y los más viejos que el último que procesaste (`cobro.version`): el orden de llegada no está garantizado. Respondé 2xx en menos de 10 segundos; si no, se reintenta a 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h y 24 h.

```js
const crypto = require('crypto');
function verificar(cuerpoCrudo, encabezado, secreto, toleranciaSeg = 300) {
  const partes = Object.fromEntries(encabezado.split(',').map((p) => p.split('=')));
  const t = Number(partes.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranciaSeg) return false;
  const esperada = crypto.createHmac('sha256', secreto).update(`${t}.${cuerpoCrudo}`).digest('hex');
  return encabezado.split(',').filter((p) => p.startsWith('v1=')).some((p) => {
    const v = Buffer.from(p.slice(3), 'hex'), e = Buffer.from(esperada, 'hex');
    return v.length === e.length && crypto.timingSafeEqual(v, e);
  });
}
```

### Si la pasarela no responde
Si la pasarela no contesta a tiempo, no sabemos si cobró. El cobro queda `"incierto": true` y recibís `504 pasarela_tiempo_agotado` con su id en `error.cobro`. **No generes una clave nueva**: repetí el pedido con la misma `Idempotency-Key` y el orquestador averigua qué pasó (busca por referencia y, si la pasarela no tiene nada, reintenta con la misma clave hacia la pasarela, que no duplica). También podés esperar: la conciliación lo resuelve sola y te llega el evento.

## Versiones

### 0.5.0: adaptador de Getnet
Tercera pasarela, con el mismo contrato (`docs/INTERFAZ-PASARELAS.md`, §3.3 para lo propio de Getnet). Se escribió con la documentación pública y tests con la pasarela simulada, mientras se tramitan las credenciales de sandbox: **todavía no se probó contra Getnet**. En producción conviene dejarla fuera con `PASARELAS_HABILITADAS=mercadopago,mobbex` hasta validarla.
- **Credenciales:** client ID y client secret del Portal de Getnet (el secret, cifrado), seller ID opcional (si falta se toma del token). El token OAuth (`client_credentials`, ~1 hora) se pide con Basic y se reutiliza en memoria hasta un minuto antes de vencer; si Getnet lo revoca antes, se renueva una vez. La prueba de conexión devuelve la cuenta que trae el token.
- **Link de pago (Web Checkout):** `POST /cobros` con `pasarela: getnet` crea el *payment intent* y devuelve el link. Importes en centavos dentro del adaptador, vencimiento en horas (2 por defecto), comprador con email, nombre y documento. Cada intento del comprador queda como pago `wc:<intent>:<pago>` y el cobro toma el mejor.
- **Reintegros:** total (el mismo día Getnet lo anula) y uno parcial desde el día siguiente, con la clave de idempotencia derivada. Si la cuenta no tiene devoluciones por API (403), el error lo dice para hacerlo desde el Portal.
- **No disponibles por ahora:** tarjeta tokenizada (la tokenización de Getnet recibe la tarjeta en el servidor y exige PCI), captura diferida (el link cobra en un paso), y QR y Point (Getnet los ofrece con Integrated POS, cuya configuración en la nube no está publicada). Se rechazan con 422 y el motivo.
- **Webhooks:** Getnet no firma; se autentica con Basic. Cada credencial tiene su usuario y clave de notificaciones: el suscriptor puede definirlos (para cargarlos en el Portal) o se generan al guardar. Al probar las credenciales se suscriben por API los eventos de transacciones (una vez por URL y clave); si falla, la prueba igual pasa y el detalle lo explica. La entrada responde **204**, como espera Getnet.
- Cambios generales que lo permiten, compatibles con las otras pasarelas: el adaptador puede completar las credenciales al guardar (`completarCredenciales`) y suscribir webhooks al probar (`configurarWebhooks`); `buscarPorReferencia` recibe también el id del checkout; la entrada de webhooks responde con el código que pida la pasarela.
- Variables nuevas (opcionales) en `.env.example`: `GETNET_API_BASE_PRUEBA`, `GETNET_API_BASE_PRODUCCION` y `GETNET_TIEMPO_MS`.
- A confirmar en sandbox (lista completa en `docs/INTERFAZ-PASARELAS.md` §15): la ruta y los campos obligatorios del Web Checkout, qué endpoint reintegra sus pagos, la forma de los avisos y si la suscripción por API los cubre, y cómo informa un reintegro parcial.

### 0.4.2: servicio de cobros y webhooks
El núcleo para cobrar por la API (docs/INTERFAZ-PASARELAS.md §7 a §12). Funciona con cualquier pasarela registrada: hoy Mercado Pago; Mobbex y Getnet entran sin tocar este servicio.
- **`POST /cobros`** con link de pago, tarjeta tokenizada, QR y Point, con `Idempotency-Key` obligatoria. **`GET /cobros`** (filtros por estado, pasarela, referencia y fechas; cursor), **`GET /cobros/{id}`** (`?actualizar=1` consulta a la pasarela) y **`GET /cobros/{id}/eventos`**.
- **Operaciones:** `POST /cobros/{id}/captura`, `/reintegros` (total o parcial, controla lo disponible) y `/cancelacion`, cada una con su Idempotency-Key. Se validan el estado y las capacidades de la pasarela antes de llamarla.
- **Registro de eventos inalterable** (`eventos_cobro`): el estado de un cobro solo cambia con un evento, en la misma transacción y con control de versión. Una transición que no se esperaba se aplica igual (la pasarela manda) y queda marcada. Los datos de la pasarela se guardan saneados (sin tokens ni números de tarjeta).
- **Idempotencia hacia la pasarela:** la clave que viaja se deriva de la del suscriptor (UUID v5), y el id del cobro también: un reintento después de un 504 encuentra el mismo cobro en lugar de crear otro (ver «Si la pasarela no responde»).
- **Webhooks entrantes guardados** (`webhooks_entrantes`): se responde enseguida, un aviso idéntico no se procesa dos veces, el estado se confirma consultando a la pasarela (en un link de pago, el mejor intento) y si la consulta falla se reintenta a 1, 5, 15 y 60 minutos.
- **Webhooks salientes** (`destinos_webhook`, `entregas_webhook`): `POST/GET/DELETE /webhooks/destinos`, `GET /webhooks/entregas` y `POST /webhooks/entregas/{id}/reenvio`. Firma HMAC-SHA256 con tiempo, reintentos durante poco más de 2 días. La entrega se encola en la misma transacción que el evento. Solo URL https públicas.
- **Tareas en segundo plano** en el mismo proceso (`src/tareas.js`): avisos y entregas pendientes cada 5 segundos, conciliación cada 15 minutos (pendientes, autorizados e inciertos; aprobados de los últimos 30 días una vez por día). Un cobro incierto sin rastro en la pasarela después de 24 horas se da por cancelado. `TAREAS=0` las apaga.
- Tablas nuevas, creadas por `sync()` al arrancar (no hay cambios sobre tablas existentes, así que no hace falta migración).
- El formato único de error suma `cobro` (`{ id, estado, incierto }`) cuando la pasarela no respondió.
- `docs/openapi.yaml` vuelve a ser YAML válido (había descripciones con «: » sin comillas).
### 0.4.1: plataforma (alta de suscriptores), equipo, mi suscripción y cambio de clave
El alta de suscriptores pasa de la consola al panel, como decidió Kema el 11/12: solo la hace la plataforma, sin autoregistro ni planes.
- **Superadministrador:** `npm run crear-superadmin` crea (o marca) el usuario de la plataforma. Si no trabaja en ninguna suscripción, al entrar recibe la *sesión de la plataforma* (`suscriptor: null`), que solo sirve para la plataforma, `/yo` y las sesiones; cualquier otra ruta responde `403 sesion_de_plataforma`. Si además trabaja en alguna suscripción, entra a ella y ve la sección Plataforma en el menú; `POST /sesiones/cambio` con `{ plataforma: true }` pasa a la sesión de la plataforma.
- **`/plataforma/suscriptores`** (solo superadministradores, desde el panel): listar (con administradores y cantidad de personas, nunca datos de negocio), ver, dar de alta con el primer administrador, cambiar nombre o CUIT, habilitar y deshabilitar. Deshabilitar corta en el acto las API keys y las sesiones del suscriptor, sin borrar nada. Si el usuario del administrador ya existe, se lo suma y entra con su clave de siempre. Si un dato está mal, no se crea nada.
- **`/usuarios`** (equipo): un ADMIN suma personas (nuevas, con clave inicial, o existentes de otra suscripción), cambia su rol y las desactiva o reactiva. Nadie puede cambiarse el rol ni desactivarse a sí mismo, así siempre queda un administrador. El nombre y la clave son de la persona (el usuario es global), así que desde un suscriptor no se cambian.
- **`/suscriptor`** (mi suscripción): ver los datos; un ADMIN cambia nombre y CUIT.
- **`POST /sesiones/clave`:** cambiar la clave propia, pidiendo la actual; los errores cuentan en el límite de intentos de ingreso. Las sesiones ya abiertas siguen valiendo hasta que vencen.
- **CUIT validado** con su dígito verificador y guardado como `30-12345678-9`; no se repite entre suscriptores. Las claves iniciales piden al menos 10 caracteres; el panel ofrece generar una y muestra los datos de acceso para pasarlos.
- `docs/openapi.yaml`: las rutas nuevas, y cuatro descripciones con «:» entre comillas, que hacían que el YAML no fuera válido para otras herramientas.
- Pendiente: que la plataforma pueda restablecer la clave de un administrador que la perdió, y una búsqueda por nombre cuando haya muchos suscriptores.

### 0.4.0: adaptador de Mobbex
Segunda pasarela, con el mismo contrato que Mercado Pago (`docs/INTERFAZ-PASARELAS.md`). Aparece sola en `GET /pasarelas` y en el panel.
- **Conexión con un clic (Dev Connect):** «Conectar con Mobbex» en el panel pide la conexión a Mobbex, el comercio la aprueba en su cuenta y se guardan su access token (cifrado), su CUIT y su nombre. Hace falta registrar la aplicación del orquestador en Mobbex y configurar `MOBBEX_API_KEY` y `MOBBEX_CONNECT_REDIRECT_URI`. Sin eso, o si el suscriptor usa su propia aplicación, se carga el access token (y la API key propia) a mano.
- **Medios:** link de pago (checkout alojado, también embebible), QR dinámico interoperable (vence a los 10 minutos) y cobro en terminal (POS en modo esclavo; el id de la terminal se carga a mano porque Mobbex no permite listarlas). No hay tarjeta tokenizada: la tokenización de Mobbex recibe la tarjeta en nuestro servidor y exige PCI.
- **Dos pasos** (solo crédito): autorizar con el checkout o la terminal y capturar total o parcial dentro de los 15 días corridos.
- **Reintegros:** total (el mismo día es una anulación, 601) y parcial desde el día siguiente; el adaptador rechaza antes de llamar los parciales del mismo día y los pagos que Mobbex no reintegra por API (QR interoperable, efectivo, Debin, Pix, Binance).
- **Sin clave de idempotencia en Mobbex:** la `reference` de cada operación es el id del cobro, y Mobbex no admite dos operaciones pagadas con la misma.
- **Webhooks sin firma:** la URL lleva el token secreto de la credencial y el aviso solo dispara la consulta de la operación. La entrada de webhooks acepta también cuerpos de formulario.
- `POST /pasarelas/{pasarela}/oauth` sirve para las dos pasarelas (la URL de Mobbex se pide por API, por eso ahora es asíncrona). Un token cargado a mano borra los datos de la conexión anterior.
- A confirmar en el ambiente de prueba de Mobbex: la forma de la respuesta del QR dinámico, que Mobbex conserve el `state` en la dirección de regreso de Dev Connect y cómo informa el importe de un reintegro parcial.

### 0.3.0: panel web (ingreso, pasarelas y API keys)
Primera parte del panel del suscriptor, para configurar sin usar curl. El alta de suscriptores seguía siendo por consola (`npm run crear-suscriptor`); su pantalla llegó en la 0.4.1.
- **Panel en `/panel/`** (mismo servidor y despliegue que la API), con cabeceras de seguridad: CSP sin código en línea, no se puede incrustar en otro sitio, `nosniff`, sin `Referer`.
- **Sesión en cookie HttpOnly** para el panel: con `Pagos-Panel: 1`, `POST /sesiones` deja el JWT en la cookie `pagos_sesion` (SameSite=Strict, Secure detrás de HTTPS) en lugar de devolverlo; la cookie solo vale con ese encabezado. Así un script inyectado no puede leer la sesión y otro sitio no puede usarla. Las integraciones siguen igual, con `Authorization: Bearer`.
- **`POST /sesiones/cambio`** (pasar a otro suscriptor sin volver a escribir la clave) y **`DELETE /sesiones`** (cerrar sesión).
- **Límite de intentos de ingreso:** 5 fallas en 15 minutos bloquean ese usuario desde esa dirección, y 20 bloquean la dirección (`429 demasiados_intentos` con `Retry-After`). Configurable con `INGRESO_INTENTOS_USUARIO` e `INGRESO_INTENTOS_IP`.
- **`GET /pasarelas` informa `campos`**: qué se carga a mano para cada pasarela, con etiqueta, obligatoriedad, si es secreto y una ayuda. El panel arma el formulario con eso, así Mobbex y Getnet no van a necesitar cambios en el panel.
- `GET /yo` con sesión del panel suma el usuario y la lista de suscriptores (para el selector).

### 0.2.1: diseño de la interfaz común de pasarelas
Documento `docs/INTERFAZ-PASARELAS.md`, que fija el contrato de los adaptadores antes de escribirlos y es el que siguen las versiones 0.1.0 y 0.2.0.
- Contrato del adaptador, capacidades, errores normalizados y registro de adaptadores.
- Estados unificados (se agregan `autorizado` y `contracargo`) con la tabla de traducción de cada pasarela.
- Cuatro modos de cobro: link, tarjeta con token, QR y Point, con lo que admite cada pasarela según su documentación (revisada el 10 y el 11/12).
- Modelo de datos, idempotencia de punta a punta, registro de eventos inalterable, webhooks de entrada y de salida con reintentos, y conciliación.

### 0.2.0: credenciales cifradas por suscriptor y adaptador de Mercado Pago
Primera pasarela, sobre el contrato de `docs/INTERFAZ-PASARELAS.md`. Todavía no hay endpoints de cobros: este adaptador es lo que va a usar el servicio de cobros.
- **Credenciales por suscriptor, pasarela y ambiente** (`src/credenciales`, tabla `credenciales_pasarela`): se guardan solo cifradas (AES-256-GCM con `CLAVE_CIFRADO`), se devuelven siempre enmascaradas (`APP_USR-…a1b2`) y nunca se aceptan datos de tarjeta. Endpoints `GET /pasarelas`, `GET|PUT|DELETE /pasarelas/{pasarela}/credenciales` y `POST /pasarelas/{pasarela}/prueba`. Cargar o revocar: solo un ADMIN desde el panel. Si la pasarela rechaza las credenciales quedan `invalida`, con el motivo, hasta que se vuelvan a cargar.
- **Conexión con un clic (OAuth de Mercado Pago)**, como en gestión de bienes: `POST /pasarelas/mercadopago/oauth` devuelve la URL de autorización y `/oauth/regreso` guarda los tokens del suscriptor que la inició (state firmado, vence a los 15 minutos). El token se renueva solo cuando faltan menos de 10 días.
- **Webhooks entrantes** en `/api/v1/webhooks/{pasarela}/{token}`: el token (uno por credencial, se guarda su hash) identifica suscriptor y ambiente; se valida la firma `x-signature` de Mercado Pago (con tolerancia de 10 minutos para frenar reenvíos) y se responde enseguida. El aviso normalizado queda listo para el servicio de cobros, que siempre confirmará el estado consultando a la pasarela.
- **Adaptador de Mercado Pago** (`src/pasarelas/mercadopago`, tomado de `src/mercadopago` de gestión de bienes) con los cuatro modos de cobro desde el inicio: link de pago (Checkout Pro), tarjeta con token (Bricks, con captura en dos pasos), QR (dinámico, estático o híbrido, en una caja) y Point (orden a la terminal). Además: consulta y búsqueda por referencia (varios intentos: manda el mejor), reintegro total y parcial, cancelación (en una terminal Point queda pedida hasta que Mercado Pago la confirma), traducción de los estados de pagos y órdenes a los estados unificados, errores normalizados con mensajes que dicen qué hacer, y conciliación de pagos contra cobros.
- **Sucursales, cajas y terminales** de la cuenta del suscriptor (de gestión de bienes), para preparar QR y Point: `GET|POST /pasarelas/{pasarela}/sucursales`, `GET|POST …/cajas`, `GET …/terminales` y `PUT …/terminales/{id}` (modo PDV o autónomo).
- **Base común de pasarelas**: `ErrorPasarela` y saneamiento de datos sensibles (`src/pasarelas/errores.js`) y registro de adaptadores que verifica el contrato al arrancar (`src/pasarelas/registro.js`, `PASARELAS_HABILITADAS`).
- Variables nuevas en `.env.example`: `URL_PUBLICA`, `URL_PANEL`, `PASARELAS_HABILITADAS` y las de la aplicación de Mercado Pago para OAuth.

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
