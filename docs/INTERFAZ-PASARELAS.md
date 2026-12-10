# Interfaz común de pasarelas

Diseño de la abstracción que permite operar con Mercado Pago, Mobbex y Getnet (Argentina) a través de un solo contrato. Completa la sección 5 de [`ARQUITECTURA.md`](ARQUITECTURA.md) y la reemplaza donde difieren. No incluye código: define lo que el código tiene que cumplir.

Convención de marcas:
- **[VERIFICADO]** se confirmó en la documentación oficial de la pasarela (fuentes al final, consultadas el 10/12/2026).
- **[SUPUESTO]** decisión o dato sin confirmar; hay que validarlo antes de implementar esa parte.
- **[A CONFIRMAR CON LA PASARELA]** la documentación pública no lo dice; se resuelve con el soporte comercial o en el ambiente de pruebas.

---

## 1. Qué se resuelve y qué no

**Entra:** cobro con link de pago (checkout alojado por la pasarela), cobro en dos pasos (autorizar y capturar), consulta, reintegro total y parcial, cancelación, webhooks entrantes normalizados, webhooks salientes al suscriptor con reintentos, credenciales cifradas por suscriptor, idempotencia, registro de eventos inalterable y conciliación.

**No entra (por ahora):** suscripciones o débitos recurrentes, split o marketplace, terminales físicas (Point, POS), QR interoperable, retiros y liquidaciones. La interfaz deja lugar para agregarlas como capacidades nuevas sin romper lo existente.

**Decisión de alcance PCI:** el orquestador **nunca recibe datos de tarjeta**. Hay dos modos de cobro:
- `checkout` (por defecto): la pasarela aloja el formulario de pago y devuelve un link. Es el único modo obligatorio para las tres.
- `token`: el sistema del suscriptor tokeniza la tarjeta en el navegador con la herramienta de la pasarela (Bricks / Card Form de Mercado Pago, tokenización de Mobbex, tokenización de Getnet) y nos manda solo el token. Es una capacidad opcional por pasarela.

---

## 2. Las tres pasarelas, comparadas

| Aspecto | Mercado Pago | Mobbex | Getnet Argentina |
|---|---|---|---|
| Autenticación | `Authorization: Bearer <accessToken>` [VERIFICADO] | Encabezados `x-api-key` (de la aplicación) y `x-access-token` (del comercio) [VERIFICADO] | OAuth2 `client_credentials` con Basic `clientId:clientSecret`; token de ~1 h sin refresh; además `x-seller-id` en cada pedido [VERIFICADO en la guía; la ruta exacta del token aparece de dos formas distintas en la documentación, A CONFIRMAR] |
| Conectar la cuenta del comercio | OAuth (ya resuelto en gestión de bienes) o carga manual del Access Token | **Dev Connect**: la aplicación del orquestador pide acceso, el comercio lo aprueba y se obtiene su `access_token` [VERIFICADO] | Credenciales que entrega Getnet después de una homologación; sin flujo de conexión con un clic [VERIFICADO que se entregan tras homologar] |
| Ambiente de pruebas | Credenciales y usuarios de prueba propios | Las mismas credenciales con `test: true` en el pedido [VERIFICADO] | Sandbox `api-sbx.globalgetnet.com`; producción no publicada [VERIFICADO sandbox / A CONFIRMAR producción] |
| Checkout alojado | Checkout Pro (preferencias) | `POST /p/checkout` → `data.url` [VERIFICADO] | Web Checkout (disponible en Argentina) [VERIFICADO que existe; endpoints A CONFIRMAR] |
| Dos pasos | Payments API con `capture: false` y captura posterior; Orders API con estado `action_required / waiting_capture` [VERIFICADO el estado de Orders] | `intent: "payment.2-step"`, captura `POST /p/operations/{id}/capture` con `total`; solo crédito; vence a los **15 días corridos** [VERIFICADO] | `CREDIT_PRE_AUTHORIZATION` y `POST .../payments/capture`, captura ≤ autorizado [VERIFICADO] |
| Reintegro | Total y parcial (`/v1/payments/{id}/refunds`) | Total `GET /p/operations/{id}/refund`; parcial `POST` con `total`. El mismo día un total es **anulación** (601); un parcial el mismo día **da error** [VERIFICADO] | Reintegro y cancelación existen [VERIFICADO que existen; endpoints A CONFIRMAR] |
| Importes | Decimal | Decimal con punto (`XXX.xx`) [VERIFICADO] | **Entero en centavos** (`amount`) [VERIFICADO] |
| Idempotencia propia | Encabezado `X-Idempotency-Key` [SUPUESTO por lo resuelto en gestión de bienes] | No tiene; `reference` única: no admite dos operaciones pagadas con la misma [VERIFICADO] | Campo `idempotency_key` en el cuerpo, obligatorio [VERIFICADO] |
| Consulta | `GET /v1/payments/{id}`, búsqueda por `external_reference` | `GET /p/operations/{uid}` y listado `GET /p/entity/operations?reference=…` [VERIFICADO; la guía también muestra un endpoint `2.0/transactions/status`, A CONFIRMAR cuál está vigente] | `GET /dpm/hub-payment-info/v1/payments/info/{payment_id}` [VERIFICADO en la guía] |
| Webhook: firma | `x-signature: ts=…,v1=…`, HMAC-SHA256 de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` con la clave secreta de la aplicación [VERIFICADO] | **No documenta firma** [VERIFICADO que no figura] | A CONFIRMAR |
| Webhook: contenido | Solo aviso (`type`, `action`, `data.id`); hay que consultar el recurso [VERIFICADO] | Trae el pago completo (`data.payment.status.code`, `reference`) [VERIFICADO] | A CONFIRMAR |
| Webhook: reintentos | Espera 22 s el 200/201; reintenta cada 15 min, luego más espaciado [VERIFICADO] | No documentado | A CONFIRMAR |

### Hallazgos que cambian el diseño

1. **Getnet Argentina sí tiene API directa.** La «API regional» de Global Getnet incluye a Argentina; no hace falta pasar por VTEX ni Tiendanube. Pero esa API está pensada para comercios con certificación PCI (recibe la tarjeta). Sin PCI, el adaptador usa **Web Checkout** (alojado) y, para el modo `token`, la tokenización de Getnet. Los endpoints de Web Checkout, de reintegro y de webhooks no están accesibles públicamente con suficiente detalle: **la implementación de Getnet espera a tener acceso al sandbox y la documentación completa** (pedir al comercial de Getnet).
2. **Mobbex no firma sus webhooks.** Por eso, para todas las pasarelas, **el cuerpo del webhook nunca se toma como verdad**: solo dispara una consulta a la API de la pasarela con las credenciales del suscriptor. Para Mobbex, además, la URL lleva un token secreto (sección 10).
3. **Mobbex no tiene clave de idempotencia**, pero rechaza dos pagos con la misma `reference`. Se usa el id del cobro como `reference` (sección 8).
4. **Getnet trabaja en centavos.** Los importes se convierten dentro del adaptador; el resto del sistema solo ve decimales con moneda.
5. **Mercado Pago empuja la Orders API** (`/v1/orders`) como reemplazo de Payments. El adaptador arranca con lo que ya funciona en gestión de bienes (Checkout Pro + Payments) y la interfaz no depende de cuál use por dentro. [SUPUESTO: la migración a Orders es una entrega posterior.]

---

## 3. El contrato del adaptador

Cada pasarela es un módulo en `src/pasarelas/<id>/index.js` que exporta una función `crear(dependencias)` y devuelve el adaptador. Las dependencias se inyectan para poder testear sin red:

```
dependencias = {
  http,     // cliente HTTP con tiempo máximo, reintento solo en lecturas y log que oculta secretos
  reloj,    // () => Date, para tests
  log,      // logger que ya enmascara tokens
  config    // valores de ambiente propios de la pasarela (p. ej. MOBBEX_API_KEY de Dev Connect)
}
```

El adaptador es un objeto sin estado propio del suscriptor. Las credenciales **ya descifradas** llegan como primer argumento en cada llamada y no se guardan en el adaptador (como excepción, el token OAuth de Getnet se cachea en memoria por credencial hasta su vencimiento).

```
adaptador = {
  id: 'mercadopago' | 'mobbex' | 'getnet',
  nombre: 'Mercado Pago',

  capacidades(),                                   → Capacidades
  validarCredenciales(datos),                      → { valido, errores[] }   // forma, sin red
  probarCredenciales(cred),                        → { ok, cuenta: { idCuenta, nombre }, detalle }

  crearCobro(cred, pedido),                        → ResultadoCobro
  consultarCobro(cred, idExterno),                 → CobroPasarela
  buscarPorReferencia(cred, referencia),           → CobroPasarela[]   // intentos asociados a nuestro cobro
  capturar(cred, idExterno, { importe?, claveIdempotencia }),   → CobroPasarela
  cancelar(cred, idExterno, { claveIdempotencia }),             → CobroPasarela
  reintegrar(cred, idExterno, { importe?, claveIdempotencia }), → ResultadoReintegro

  validarWebhook(cred, pedidoHttp),                → { valido, motivo? }
  normalizarWebhook(pedidoHttp),                   → AvisoWebhook | null
}
```

- `pedidoHttp = { headers, query, body, cuerpoCrudo }` (`cuerpoCrudo` en texto, porque algunas firmas se calculan sobre los bytes recibidos).
- Toda operación que **no** figure en `capacidades()` lanza `ErrorPasarela` con `codigo: 'operacion_no_soportada'` (HTTP 422). El servicio de cobros lo verifica antes de llamar, pero el adaptador también se protege.
- `cancelar` aplica a un cobro `pendiente` o `autorizado`. Para uno `aprobado` se usa `reintegrar`; si la pasarela lo trata como anulación (Mobbex el mismo día), el estado resultante lo dice la consulta, no el adaptador.

### 3.1 Tipos

**Pedido de cobro** (lo arma el servicio de cobros a partir del pedido del suscriptor):

```
pedido = {
  idCobro,               // id nuestro; se usa como referencia externa en la pasarela
  claveIdempotencia,     // derivada (sección 8), nunca la del suscriptor tal cual
  modo: 'checkout' | 'token',
  captura: 'inmediata' | 'diferida',
  importe, moneda,       // decimal y código ISO 4217; hoy solo 'ARS'
  descripcion,
  items?: [{ titulo, cantidad, precioUnitario }],
  pagador?: { email, nombre, documento?: { tipo, numero } },
  token?, cuotas?, medioPago?,   // solo modo 'token'
  urlRetorno?: { exito, fallo, pendiente },
  urlWebhook,            // la URL de entrada del orquestador para esta credencial (sección 10)
  venceEn?,              // fecha límite para pagar
  ambiente: 'prueba' | 'produccion'
}
```

**ResultadoCobro**:

```
{ idExterno?,            // id de la operación, si ya existe (modo token)
  idCheckout?,           // id del checkout o preferencia (modo checkout)
  urlPago?, qr?,         // lo que el comprador usa para pagar
  venceEn?,
  cobro?: CobroPasarela, // si la pasarela ya devolvió un estado (modo token)
  crudo }                // respuesta saneada, para el registro de eventos
```

**CobroPasarela** (la foto normalizada que devuelve cualquier consulta u operación):

```
{ idExterno, referencia,
  estado,                       // estado unificado (sección 4)
  estadoOriginal, detalleOriginal,   // p. ej. 'rejected' / 'cc_rejected_insufficient_amount'; '400' / 'Rechazado'
  importe, moneda,
  importeCapturado?, importeReintegrado,
  medioPago?: { tipo: 'credito'|'debito'|'efectivo'|'transferencia'|'billetera'|'otro', marca?, ultimos4?, cuotas? },
  fechaCreacion, fechaAprobacion?, fechaActualizacion,
  vencimientoAutorizacion?,     // para cobros 'autorizado'
  crudo }
```

**ResultadoReintegro**:

```
{ idReintegro,           // id del reintegro en la pasarela (o de la operación, si la pasarela no lo separa)
  importe,               // lo que se devolvió en esta operación
  cobro: CobroPasarela,  // el cobro después del reintegro
  crudo }
```

**AvisoWebhook** (lo único que se extrae del cuerpo del webhook):

```
{ tipoRecurso: 'pago' | 'checkout' | 'reintegro' | 'contracargo' | 'otro',
  idExterno?, referencia?,      // al menos uno de los dos
  idEventoPasarela?,            // para descartar duplicados
  pistaEstado? }                // solo informativo; el estado sale de la consulta
```

`normalizarWebhook` devuelve `null` para avisos que no interesan (p. ej. `mp-connect`); se guardan igual en el log de entrada.

### 3.2 Capacidades

```
capacidades() → {
  modos: ['checkout', 'token'],
  captura: { diferida: bool, parcial: bool, venceEnDias: number|null },
  reintegro: { total: bool, parcial: bool, multiplesParciales: bool, mismoDiaParcial: bool },
  cancelacion: bool,
  monedas: ['ARS'],
  requierePagador: ['email', 'nombre', 'documento'],   // campos obligatorios para esa pasarela
  webhookFirmado: bool,
  conexionConUnClic: bool
}
```

Valores iniciales:

| Capacidad | Mercado Pago | Mobbex | Getnet |
|---|---|---|---|
| modos | checkout, token | checkout, token [SUPUESTO token] | checkout [A CONFIRMAR], token [A CONFIRMAR] |
| captura diferida / parcial | sí / sí [SUPUESTO parcial] | sí (solo crédito) / sí | sí / sí |
| vence en días | 7 [SUPUESTO] | 15 | A CONFIRMAR |
| reintegro parcial | sí, varios | sí; **no el mismo día** | A CONFIRMAR |
| requierePagador | — | email, nombre, documento | A CONFIRMAR |
| webhookFirmado | sí | no | A CONFIRMAR |
| conexionConUnClic | sí (OAuth) | sí (Dev Connect) | no |

La API pública expone estas capacidades (`GET /api/v1/pasarelas`) para que el integrador sepa de antemano qué puede pedir.

---

## 4. Estados unificados

Se agregan dos estados a la lista de ARQUITECTURA §5: `autorizado` (falta capturar) y `contracargo` (disputa perdida, distinto de `en_disputa`).

| Estado | Significa | ¿Final? |
|---|---|---|
| `pendiente` | Creado; el comprador todavía no pagó o la pasarela lo está procesando o revisando. | No |
| `autorizado` | Fondos reservados, falta capturar. | No |
| `aprobado` | Cobrado. | No (puede reintegrarse o disputarse) |
| `rechazado` | La pasarela o el emisor lo rechazó. | Sí |
| `cancelado` | Anulado antes de cobrarse, o vencido sin pagar (el motivo queda en el evento). | Sí |
| `reintegro_parcial` | Se devolvió parte del importe. | No |
| `reintegrado` | Se devolvió el total (incluye anulación del mismo día). | Sí |
| `en_disputa` | El comprador inició un reclamo o contracargo y está abierto. | No |
| `contracargo` | La disputa se resolvió en contra del comercio. | Sí |

### 4.1 Transiciones esperadas

```
pendiente  → autorizado | aprobado | rechazado | cancelado
autorizado → aprobado | cancelado
aprobado   → reintegro_parcial | reintegrado | en_disputa
reintegro_parcial → reintegro_parcial | reintegrado | en_disputa
en_disputa → aprobado | reintegrado | contracargo
```

**La pasarela es la fuente de verdad.** Si la consulta devuelve un estado al que no se llega desde el actual (p. ej. de `rechazado` a `aprobado` porque el comprador reintentó en el mismo checkout), se aplica igual, el evento queda marcado `transicionAtipica: true` y se escribe una advertencia en el log. Nunca se descarta lo que dice la pasarela.

**Varios intentos en un mismo checkout:** en Mercado Pago y Mobbex el comprador puede fallar y reintentar con el mismo link. El cobro toma el estado del **mejor intento** (aprobado > autorizado > pendiente > rechazado) y su `idExterno` pasa a ser el de ese intento. Cada intento queda en el registro de eventos con su propio `idExterno`.

### 4.2 Traducción por pasarela

**Mercado Pago** (`status` del pago) [VERIFICADO los valores; la tabla es decisión de diseño]:

| Original | Unificado |
|---|---|
| `pending`, `in_process` | `pendiente` |
| `authorized` | `autorizado` |
| `approved` con `transaction_amount_refunded = 0` | `aprobado` |
| `approved` con reintegro parcial | `reintegro_parcial` |
| `rejected` | `rechazado` |
| `cancelled` | `cancelado` |
| `refunded` | `reintegrado` |
| `in_mediation` | `en_disputa` |
| `charged_back` | `contracargo` |

Si se migra a Orders API: `created`/`processing` → `pendiente`, `action_required + waiting_capture` → `autorizado`, `processed + accredited` → `aprobado`, `processed + partially_refunded` → `reintegro_parcial`, `failed` → `rechazado`, `canceled` → `cancelado`, `refunded` → `reintegrado` [VERIFICADO los valores de Orders].

**Mobbex** (`status.code`) [VERIFICADO los códigos]:

| Código | Original | Unificado |
|---|---|---|
| 0, 1, 2, 100, 210, 800 | sin estado, pendiente, en espera, en revisión, retenido, lista | `pendiente` |
| 3 | autorizado | `autorizado` |
| 4, 200, 201, 299, 300, 301, 302, 303 | entregado, pagado, aceptado, en acreditación, acreditado, liquidado, conciliado, liberado | `aprobado` (o `reintegro_parcial` si hay importe reintegrado) |
| 400, 403, 410–419, 500, 604, 610 | rechazado, fallido, denegaciones, error, transacción denegada, cancelado por operación inválida | `rechazado` |
| 401, 402 | expirado, abandonado | `cancelado` (motivo `vencido`) |
| 600 | cancelación en proceso | se mantiene el estado anterior; se registra el evento |
| 601 | cancelado (anulación del mismo día) | `cancelado` si no estaba cobrado; `reintegrado` si estaba `aprobado` |
| 602 | devuelto | `reintegrado` |
| 605 | devuelto parcialmente | `reintegro_parcial` |
| 603 | desconocido | se mantiene y se reconsulta más tarde |

[A CONFIRMAR] Mobbex dice que tras un reintegro parcial el webhook vuelve con 200; el importe reintegrado se toma de los `childs` de la operación o del código 605 en la consulta. Validar en pruebas.

**Getnet** [A CONFIRMAR: la documentación pública solo muestra `AUTHORIZED` y `CAPTURED`]:

| Original | Unificado |
|---|---|
| `PENDING` | `pendiente` |
| `AUTHORIZED` | `autorizado` |
| `APPROVED`, `CAPTURED` | `aprobado` |
| `DENIED`, `ERROR`, `FAILED` | `rechazado` |
| `CANCELED`, `CANCELLED` | `cancelado` o `reintegrado` según estuviera cobrado |
| `REFUNDED` | `reintegrado` |

Un código desconocido no rompe: se traduce a `pendiente`, se guarda el original y el evento queda con `estadoDesconocido: true` para revisarlo.

---

## 5. Errores normalizados

Los adaptadores lanzan siempre `ErrorPasarela` (`src/pasarelas/errores.js`):

```
ErrorPasarela { codigo, status, mensaje, reintentable, campo?, pasarela, detallePasarela }
```

| `codigo` | HTTP | `reintentable` | Cuándo |
|---|---|---|---|
| `credenciales_invalidas` | 422 | no | La pasarela rechazó el token o las claves. Se marca la credencial como inválida y se avisa al suscriptor. |
| `operacion_no_soportada` | 422 | no | No está en `capacidades()`. |
| `estado_no_permite_operacion` | 409 | no | Capturar algo aprobado, reintegrar algo rechazado, reintegro parcial el mismo día en Mobbex… |
| `importe_invalido` | 400 | no | Captura mayor que lo autorizado, reintegro mayor que lo disponible. |
| `dato_invalido` | 400 | no | Falta un dato que esa pasarela exige (`campo` dice cuál). |
| `cobro_no_encontrado` | 404 | no | La pasarela no conoce el id. |
| `pasarela_no_disponible` | 502 | sí | 5xx o error de red. |
| `pasarela_tiempo_agotado` | 504 | sí | Sin respuesta en el tiempo máximo. **El resultado es incierto** (sección 8.2). |
| `limite_pasarela` | 429 | sí | La pasarela nos limitó. |

`ErrorPasarela` extiende `ErrorApi` de `src/middleware/errores.js` (esqueleto, PR 5), así el manejador de errores lo responde con el formato único sin traducción extra. `mensaje` dice qué hacer, en español (GUIA-API §3). `detallePasarela` lleva la respuesta original **saneada** (sin tokens).

---

## 6. Registro de adaptadores

`src/pasarelas/registro.js`:

- `registrar(adaptador)`: al arrancar, `server.js` registra los tres. Verifica que el objeto tenga todos los métodos del contrato y que `id` sea único; si no, el servidor no arranca.
- `obtener(id)`: devuelve el adaptador o lanza `pasarela_desconocida` (400).
- `listar()`: id, nombre y capacidades, para `GET /api/v1/pasarelas`.
- Una pasarela se puede apagar por ambiente con `PASARELAS_HABILITADAS=mercadopago,mobbex` (Getnet queda fuera hasta tener sandbox).

**Test de contrato compartido:** `test/pasarelas/contrato.js` es una batería que corre contra cada adaptador con un `http` simulado y respuestas grabadas de la pasarela: crea, consulta, captura, reintegra, valida y normaliza webhooks, traduce cada estado de la tabla 4.2 y convierte cada error de la sección 5. Agregar una pasarela es pasar esa batería.

---

## 7. Modelo de datos

Todas las tablas tienen `suscriptorId` y pasan por `src/tenant.js`. Importes en `DECIMAL(18,2)`. Fechas en UTC en la base; la API las devuelve con zona.

**`credenciales_pasarela`**: una por suscriptor, pasarela y ambiente.
- `id`, `suscriptorId`, `pasarela`, `ambiente` (`prueba`/`produccion`)
- `datosCifrados` (AES-256-GCM, `src/seguridad/secretos.js`), `pista` (texto enmascarado para mostrar, p. ej. `APP_USR-…a1b2`)
- `origen` (`manual`/`oauth`/`dev_connect`), `idCuentaPasarela`, `nombreCuentaPasarela`
- `tokenWebhook` (aleatorio de 32 bytes): se guarda su hash, para encontrar la credencial cuando llega un aviso, y también cifrado, porque hay que mandarlo en cada pedido (`notification_url` de Mercado Pago, `webhook` de Mobbex). Ver sección 10 y `secretoWebhook` cifrado cuando la pasarela firma (Mercado Pago)
- `estado` (`activa`/`invalida`/`revocada`), `ultimaPruebaEn`, `ultimoError`
- Único: (`suscriptorId`, `pasarela`, `ambiente`)

Contenido de `datosCifrados` por pasarela:

| Pasarela | Campos |
|---|---|
| Mercado Pago | `accessToken`, `publicKey?`, `refreshToken?` y `venceEn?` (si vino por OAuth), `secretoWebhook` |
| Mobbex | `accessToken`; `apiKey` solo si el suscriptor usa su propia aplicación. Con Dev Connect la `x-api-key` es la del orquestador (`MOBBEX_API_KEY` en `.env`) |
| Getnet | `clientId`, `clientSecret`, `sellerId` |

**`cobros`**: la proyección del estado actual.
- `id` (UUID; también es la referencia externa), `suscriptorId`, `credencialId`, `pasarela`, `ambiente`
- `referenciaSuscriptor` (única por suscriptor), `descripcion`, `importe`, `moneda`, `modo`, `captura`
- `idCheckout`, `idExterno` (del mejor intento), `urlPago`, `venceEn`
- `estado`, `estadoOriginal`, `importeCapturado`, `importeReintegrado`
- `medioPago` (JSON sin datos de tarjeta salvo marca y últimos 4), `pagador` (JSON: email, nombre, documento)
- `incierto` (bool, sección 8.2), `version` (entero; sube con cada evento), `ultimaConsultaEn`
- `metadatos` (JSON libre del suscriptor, máx. 4 KB)

**`operaciones`**: capturas, reintegros y cancelaciones pedidas por el suscriptor.
- `id`, `suscriptorId`, `cobroId`, `tipo` (`captura`/`reintegro`/`cancelacion`), `importe`, `estado` (`pendiente`/`confirmada`/`fallida`/`incierta`), `idExterno`, `claveIdempotencia`, `error` (JSON)

**`eventos_cobro`**: el registro inalterable (sección 9).

**`claves_idempotencia`**: sección 8.

**`webhooks_entrantes`**: todo lo que llega de las pasarelas, antes de procesar.
- `id`, `suscriptorId` (resuelto por el token), `credencialId`, `pasarela`, `recibidoEn`, `encabezados` (filtrados), `cuerpo`, `hashCuerpo`, `firmaValida`, `estado` (`recibido`/`procesado`/`descartado`/`error`), `intentos`, `proximoIntentoEn`, `error`
- Único: (`pasarela`, `hashCuerpo`) para descartar repeticiones idénticas

**`destinos_webhook`**: las URL del suscriptor.
- `id`, `suscriptorId`, `ambiente`, `url` (solo `https`), `secretoCifrado`, `eventos` (lista o `*`), `activo`

**`entregas_webhook`**: cada evento a enviar y cada intento.
- `id`, `suscriptorId`, `destinoId`, `eventoId`, `estado` (`pendiente`/`entregada`/`fallida`), `intentos`, `proximoIntentoEn`, `ultimoCodigoHttp`, `ultimoError`, `entregadaEn`

---

## 8. Idempotencia

### 8.1 Del suscriptor hacia nosotros

`Idempotency-Key` es obligatoria en `POST /cobros`, `/cobros/{id}/captura`, `/reintegros` y `/cancelacion` (GUIA-API §4).

Lo aplica el middleware `idempotencia({ obligatoria: true })` del esqueleto (PR 5). Tabla `claves_idempotencia`: `suscriptorId`, `clave`, `metodo`, `ruta`, `hashCuerpo` (SHA-256 del JSON normalizado), `estado` (`en_proceso`/`completa`), `codigoHttp`, `respuesta`, `creadaEn`, `venceEn` (24 h). Único: (`suscriptorId`, `clave`).

1. Se intenta **insertar** la clave en `en_proceso`. La restricción única hace de candado, sin carreras.
2. Si ya existía: con otro `hashCuerpo` o en otra ruta → 409 `idempotencia_conflicto`. En `en_proceso` → 409 `operacion_en_curso` (con `Retry-After`). En `completa` → se devuelve la respuesta guardada, tal cual, con el encabezado `Idempotent-Replayed: true`.
3. Al terminar se guarda la respuesta y pasa a `completa`. Los errores 4xx también se guardan (repetir da el mismo error). Los 5xx de nuestro lado **no**: la clave se libera para que el reintento se procese.
4. Una tarea diaria borra las vencidas.

### 8.2 De nosotros hacia la pasarela

La clave del suscriptor no viaja tal cual. Se deriva una por operación: `UUID v5(suscriptorId + ':' + clave + ':' + tipoOperacion)`, así un mismo suscriptor no choca con otro en la cuenta de la pasarela y un reintento usa siempre la misma.

| Pasarela | Cómo se usa |
|---|---|
| Mercado Pago | Encabezado `X-Idempotency-Key` en pagos, capturas y reintegros. `external_reference = cobros.id`. |
| Mobbex | No tiene clave. `reference = cobros.id`; Mobbex no deja dos operaciones pagadas con la misma. Para reintegros y capturas, antes de reintentar se consulta la operación. |
| Getnet | Campo `idempotency_key` del cuerpo; `order_id = cobros.id`. |

**Tiempo agotado o 5xx en una operación que mueve dinero:** no se sabe si la pasarela la hizo. El cobro u operación queda `incierto` y **no se reintenta a ciegas**: se consulta con `buscarPorReferencia` / `consultarCobro` (inmediatamente y luego en la conciliación) hasta saberlo. El suscriptor recibe 504 `pasarela_tiempo_agotado` con el `id` del cobro, para consultarlo; si repite el pedido con la misma clave, recibe el estado real cuando ya se sepa.

---

## 9. Registro de eventos

Tabla `eventos_cobro` (solo inserción):

- `id`, `suscriptorId`, `cobroId`, `secuencia` (1, 2, 3… por cobro; único con `cobroId`)
- `tipo` (`cobro.creado`, `cobro.autorizado`, `cobro.aprobado`, `cobro.rechazado`, `cobro.cancelado`, `cobro.reintegro_parcial`, `cobro.reintegrado`, `cobro.en_disputa`, `cobro.contracargo`, `operacion.solicitada`, `operacion.fallida`)
- `origen` (`api`, `webhook`, `conciliacion`, `sistema`), `actor` (API key o usuario del panel; `null` si es la pasarela)
- `estadoAnterior`, `estadoNuevo`, `estadoOriginal`, `detalleOriginal`
- `importe` (del reintegro o captura, si aplica), `idExterno` (del intento al que se refiere)
- `datosPasarela` (JSON saneado), `webhookEntranteId?`, `transicionAtipica`, `estadoDesconocido`
- `creadoEn`

Reglas:
- **El estado solo cambia a través de un evento.** `servicioCobros.aplicar(cobro, cobroPasarela, origen)` compara con el estado actual; si cambió algo (estado, importe reintegrado o intento), inserta el evento y actualiza `cobros` **en la misma transacción**, con control de `version` (si otra transacción ganó, se relee y se recalcula). Si no cambió nada, no inserta: así un webhook repetido no genera ruido.
- Los modelos bloquean `update` y `destroy` sobre `eventos_cobro` con hooks. [SUPUESTO] En SQL Server se agrega además un trigger que rechaza `UPDATE` y `DELETE`, en una migración aditiva.
- El estado de `cobros` se puede reconstruir recorriendo los eventos; un test lo verifica.
- **Saneamiento** antes de guardar `datosPasarela` y `cuerpo` de webhooks: se quitan tokens, encabezados de autorización y cualquier secuencia de 13 a 19 dígitos que parezca un número de tarjeta.

---

## 10. Webhooks entrantes

URL: `/api/v1/webhooks/<pasarela>/<tokenWebhook>`. El token identifica la credencial (y con ella suscriptor, pasarela y ambiente). Es lo que se configura en la pasarela: en Mercado Pago como `notification_url` de cada preferencia o pago, en Mobbex como `webhook` de cada checkout, en Getnet [A CONFIRMAR] donde lo permita.

Recepción (rápida, sin llamar a la pasarela):
1. `tenant.sistema()`: se busca la credencial por el hash del token. Si no existe, 404 sin detalle.
2. Se guarda en `webhooks_entrantes` (si el hash del cuerpo ya existe, se responde 200 y no se hace nada más).
3. `validarWebhook(cred, pedidoHttp)`: Mercado Pago verifica `x-signature` con el `secretoWebhook`; si falla, se guarda `firmaValida: false`, se responde 401 y no se procesa. Mobbex no tiene firma: la protección es el token secreto de la URL y la consulta posterior.
4. Se responde 200 (Mercado Pago espera la respuesta como máximo 22 segundos).

Procesamiento (tarea en segundo plano, ver 12):
5. `normalizarWebhook` → `AvisoWebhook`. Si es `null`, `descartado`.
6. Se busca el cobro por `idExterno` o `referencia` (= `cobros.id`) **dentro del suscriptor de la credencial**. Si la referencia es de otro suscriptor, se descarta y se registra como sospechoso.
7. `consultarCobro` (o `buscarPorReferencia` si solo hay referencia) con las credenciales del suscriptor → `servicioCobros.aplicar(..., 'webhook')`.
8. Si la pasarela falla, se reintenta con espera creciente (1, 5, 15, 60 min); después queda para la conciliación.

---

## 11. Webhooks salientes al suscriptor

Cada evento de `eventos_cobro` que cambia el estado genera una `entrega_webhook` por cada destino activo que lo escuche.

Pedido:
```
POST <url del suscriptor>
Content-Type: application/json
Pagos-Evento-Id: <id del evento>
Pagos-Firma: t=<segundos unix>,v1=<hex HMAC-SHA256(secreto, t + "." + cuerpo)>

{ "id": "<id del evento>", "tipo": "cobro.aprobado", "creadoEn": "…",
  "cobro": { …el recurso completo, igual que GET /api/v1/cobros/{id}…, "version": 3 } }
```

- Se considera entregado con cualquier 2xx en 10 segundos.
- **Reintentos:** 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h y 24 h (8 intentos, poco más de 2 días). Después queda `fallida`, visible en el panel y reenviable a mano o por API (`POST /api/v1/webhooks/entregas/{id}/reenvio`).
- Un destino con 3 días seguidos de fallas se desactiva y se avisa por correo al suscriptor [SUPUESTO].
- **El orden no se garantiza.** El suscriptor usa `cobro.version` para descartar un evento más viejo que el último que procesó, y `Pagos-Evento-Id` para descartar repetidos. Esto se documenta en el README con un ejemplo de verificación de firma.
- La firma incluye el tiempo para que el suscriptor rechace repeticiones viejas (se recomienda tolerancia de 5 minutos).
- El secreto se muestra completo una sola vez al crear el destino; se puede rotar, y durante 24 h se firma con los dos (`v1=` repetido) [SUPUESTO].

---

## 12. Tareas en segundo plano

Sin broker externo: las colas son las propias tablas (`webhooks_entrantes`, `entregas_webhook`, cobros `incierto`) y un proceso en el mismo servidor las recorre cada pocos segundos tomando filas con `proximoIntentoEn <= ahora` y bloqueándolas (`UPDLOCK, READPAST` en SQL Server). Alcanza para el volumen esperado y no suma piezas en los servidores Windows. [SUPUESTO: volumen bajo a medio; si crece, se cambia por una cola real sin tocar los adaptadores.]

**Conciliación** (cada 15 minutos, por credencial activa):
- Cobros `pendiente`, `autorizado` o `incierto` con `ultimaConsultaEn` de hace más de 10 minutos → `consultarCobro` / `buscarPorReferencia`.
- Cobros `aprobado` o `reintegro_parcial` de los últimos 30 días, una vez por día → para detectar reintegros hechos desde el panel de la pasarela, disputas y contracargos.
- Cobros `autorizado` a 2 días de `vencimientoAutorizacion` → evento `cobro.autorizacion_por_vencer` al suscriptor.
- Todo cambio entra con `origen: 'conciliacion'`.

---

## 13. Cómo se ve en la API (borrador)

La definición final va a `docs/openapi.yaml` cuando se implemente; esto fija la forma.

| Método y ruta | Qué hace |
|---|---|
| `GET /api/v1/pasarelas` | Pasarelas habilitadas y sus capacidades. |
| `PUT /api/v1/pasarelas/{pasarela}/credenciales?ambiente=` | Carga o reemplaza credenciales; responde enmascaradas y la URL de webhook a configurar. |
| `POST /api/v1/pasarelas/{pasarela}/prueba?ambiente=` | `probarCredenciales`. |
| `POST /api/v1/cobros` | Crea el cobro. Devuelve `id`, `estado`, `urlPago`. |
| `GET /api/v1/cobros/{id}` · `GET /api/v1/cobros?estado=&pasarela=&desde=&hasta=&cursor=` | Consulta y listado. `?actualizar=1` fuerza una consulta a la pasarela. |
| `GET /api/v1/cobros/{id}/eventos` | Historial completo. |
| `POST /api/v1/cobros/{id}/captura` | `{ importe? }` |
| `POST /api/v1/cobros/{id}/reintegros` | `{ importe? }` |
| `POST /api/v1/cobros/{id}/cancelacion` | — |
| `POST/GET/DELETE /api/v1/webhooks/destinos` | Destinos del suscriptor. |
| `GET /api/v1/webhooks/entregas` · `POST …/{id}/reenvio` | Entregas e historial de intentos. |

---

## 14. Orden de implementación sugerido

1. `errores.js`, `registro.js`, test de contrato con un adaptador falso.
2. Modelo de datos y migraciones, `servicioCobros.aplicar` con el registro de eventos, idempotencia.
3. Adaptador de Mercado Pago (desde gestión de bienes) y webhooks entrantes.
4. Webhooks salientes y conciliación.
5. Adaptador de Mobbex (Dev Connect + checkout + dos pasos).
6. Adaptador de Getnet, cuando haya sandbox y documentación completa.

## 15. Preguntas abiertas

1. **Getnet:** pedir al comercial acceso al sandbox de la API regional y la documentación de Web Checkout, reintegros, estados y webhooks para Argentina. ¿El orquestador puede operar con credenciales de cada comercio sin homologar cada uno por separado?
2. **Mobbex:** ¿el orquestador se registra como aplicación propia para usar Dev Connect (una sola `x-api-key`), o cada suscriptor carga la suya? Se recomienda Dev Connect.
3. **Mercado Pago:** ¿se arranca con Payments (como gestión de bienes) o directamente con Orders API? Se recomienda Payments primero y migrar dentro del adaptador.
4. ¿Monedas distintas de ARS en el corto plazo? Hoy el diseño las admite pero solo se habilita ARS.
5. ¿El modo `token` se necesita desde el inicio o alcanza con link de pago?

## 16. Fuentes (consultadas el 10/12/2026)

- Mercado Pago, notificaciones webhooks y `x-signature`: https://www.mercadopago.com.ar/developers/en/docs/your-integrations/notifications/webhooks
- Mercado Pago, estados de Orders: https://www.mercadopago.com.ar/developers/en/docs/checkout-pro-orders/payment-management/status/order-status
- Mobbex, primeros pasos y credenciales: https://mobbex.dev/
- Mobbex, checkout: https://mobbex.dev/checkout
- Mobbex, operatoria en 2 pasos: https://mobbex.dev/operatoria-en-2-pasos
- Mobbex, devoluciones: https://mobbex.dev/devoluciones
- Mobbex, consulta de operaciones: https://mobbex.dev/consulta-de-operaciones-y-childs
- Mobbex, códigos de estado: https://mobbex.dev/codigos-de-estado
- Mobbex, webhooks: https://mobbex.dev/webhooks
- Mobbex, Dev Connect: https://mobbex.dev/dev-connect
- Getnet, API regional (países, operaciones): https://docs.globalgetnet.com/es/products/online-payments/regional-api
- Getnet, autenticación de la API regional: https://docs.globalgetnet.com/es/products/online-payments/regional-api?doc=first-step-authentication
- Getnet, pago preautorizado y captura: https://docs.globalgetnet.com/en/products/online-payments/regional-api?doc=create-pre-authorized-payment
- Getnet, Web Checkout: https://docs.globalgetnet.com/en/products/online-payments/web-checkout
