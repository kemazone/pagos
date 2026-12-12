// Adaptador de Getnet (docs/INTERFAZ-PASARELAS.md §3): autenticación OAuth con token cacheado, link de pago (Web Checkout),
// consulta de intentos, reintegro y anulación, errores, webhooks con Basic y suscripción por API, con el HTTP simulado (sin red).
// Al final, el recorrido completo por la API: carga de credenciales, prueba con suscripción de webhooks, cobro y aviso entrante.
const assert = require('assert');
const crypto = require('crypto');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const registro = require('../src/pasarelas/registro');
const crear = require('../src/pasarelas/getnet');
const { estadoGetnet } = require('../src/pasarelas/getnet/estados');
const { descifrar } = require('../src/seguridad/secretos');

// HTTP simulado: rutas «MÉTODO /ruta» → respuesta; guarda cada pedido
let pedidos = [], rutas = {}, registros = [];
const responder = (status, json) => ({ ok: status < 400, status, text: async () => (json === undefined ? '' : JSON.stringify(json)), json: async () => json });
const http = async (url, o) => {
  const u = new URL(url), clave = `${o.method} ${u.pathname}`;
  let body; try { body = o.body ? JSON.parse(o.body) : undefined; } catch { body = o.body; }
  pedidos.push({ url, u, clave, headers: o.headers, body });
  const r = rutas[clave]; if (!r) throw new Error('ruta no simulada: ' + clave);
  return typeof r === 'function' ? r(u, o) : responder(200, r);
};
let AHORA = new Date('2026-12-12T15:00:00Z');
const log = { error: (m) => registros.push(m), warn: (m) => registros.push(m), info() {} };
const GN = crear({ http, reloj: () => AHORA, log });
const SELLER = '54f88e68-7764-4e87-8830-756b1e2c02f8';
// Token como el que entrega Getnet: un JWT con sellerId y nombre del comercio
const jwt = (extra = {}) => ['eyJhbGciOiJSUzI1NiJ9', Buffer.from(JSON.stringify({ sellerId: SELLER, name: 'Comercio SA', country: 'AR', ...extra })).toString('base64url'), 'firma'].join('.');
const TOKEN = jwt();
const cred = { clientId: 'sbx_cliente_123', clientSecret: 'secreto-del-cliente-987', ambiente: 'prueba', usuarioWebhook: 'orq-usuario', claveWebhook: 'clave-de-webhook-1234' };
const AUTH = 'POST /authentication/oauth2/access_token';
const reset = (r) => { pedidos = []; rutas = { [AUTH]: { access_token: TOKEN, token_type: 'Bearer', expires_in: 3599 }, ...r }; registros = []; GN._cliente._tokens.clear(); };
const espera = async (f, codigo, m) => { try { await f(); assert.fail('no falló: ' + m); } catch (e) { assert.ok(e.codigo, e.stack); ok(e.codigo === codigo, `${m} (${e.codigo})`); return e; } };
// Intent de Web Checkout como lo devuelve GET /dpy/web-checkout/v1/payment-intent/{id}
const INTENT = 'pi-0001';
const intent = (o = {}, records = [registro_('pay-ok', 'authorized')]) => ({ payment_intent_id: INTENT, order_id: 'cob_1', status: 'paid', payment: { amount: 150050, currency: 'ARS' }, records, ...o });
function registro_(id, status, extra = {}) {
  return { payment: { amount: 150050, currency: 'ARS', result: { payment_id: id, status, return_message: status === 'authorized' ? 'Aprobada' : 'Fondos insuficientes', transaction_datetime: '2026-12-12T14:00:00Z', payment_method: 'CREDIT', brand: 'visa', card_number: '450799******0010', installments: 3, ...extra } } };
}
const RUTA_INTENT = `GET /dpy/web-checkout/v1/payment-intent/${INTENT}`;
const CANCEL = 'POST /dpm/payments-gwproxy/v2/payments/cancel';

correr(async () => {
  console.log('Contrato');
  registro.limpiar(); registro.registrar(GN);
  ok(registro.obtener('getnet') === GN, 'cumple el contrato y se registra');
  const cap = registro.listar()[0].capacidades;
  ok(cap.modos.join() === 'checkout' && !cap.dispositivos.qr && !cap.dispositivos.point && !cap.captura.diferida, 'por ahora solo link de pago: sin token (PCI), QR ni Point (Integrated POS sin publicar), en un paso');
  ok(cap.reintegro.parcial && !cap.reintegro.mismoDiaParcial && !cap.reintegro.multiplesParciales && !cap.webhookFirmado && !cap.conexionConUnClic, 'reintegro parcial desde el día siguiente, webhooks sin firma, sin conexión con un clic');
  ok(registro.listar()[0].campos.map((c) => c.campo).join() === 'clientId,clientSecret,sellerId,usuarioWebhook,claveWebhook', 'el panel pide client ID, secret, seller ID opcional y usuario y clave de notificaciones (sin los datos internos)');
  ok(GN.codigoRespuestaWebhook === 204, 'Getnet espera 204 en los webhooks');

  console.log('Estados (tabla 4.2)');
  const tabla = { PENDING: 'pendiente', pending: 'pendiente', ACCEPTED: 'pendiente', APPROVED: 'aprobado', CAPTURED: 'aprobado', CONFIRMED: 'aprobado', paid: 'aprobado',
    DENIED: 'rechazado', ERROR: 'rechazado', FAILED: 'rechazado', CANCELED: 'cancelado', CANCELLED: 'cancelado', REFUNDED: 'reintegrado', EXPIRED: 'cancelado', REVERSED: 'cancelado', CHARGEBACK_NEEDS_RESPONSE: 'en_disputa' };
  ok(Object.entries(tabla).every(([c, u]) => estadoGetnet(c).estado === u), `traduce los ${Object.keys(tabla).length} estados de la tabla, en mayúsculas o minúsculas`);
  ok(estadoGetnet('authorized').estado === 'aprobado' && estadoGetnet('AUTHORIZED', { unPaso: false }).estado === 'autorizado', 'authorized: aprobado en el link (un paso), autorizado en una preautorización');
  ok(estadoGetnet('CANCELED', { cobrado: true }).estado === 'reintegrado' && estadoGetnet('CANCELED', { cobrado: true }).anulacion, 'anulación del mismo día de un pago cobrado → reintegrado');
  ok(estadoGetnet('REFUNDED', { importe: 100, reintegrado: 30 }).estado === 'reintegro_parcial' && estadoGetnet('expired').motivo === 'vencido', 'reintegro con importe menor → parcial; vencido con motivo');
  const raro = estadoGetnet('NUEVO_ESTADO'); ok(raro.estado === 'pendiente' && raro.desconocido, 'un estado desconocido no rompe: pendiente y marcado');

  console.log('Credenciales y autenticación');
  ok(GN.validarCredenciales(cred).valido, 'client ID, secret y usuario y clave de notificaciones válidos');
  ok(!GN.validarCredenciales({}).valido && GN.validarCredenciales({}).errores.map((e) => e.campo).join() === 'clientId,clientSecret', 'sin client ID ni secret: inválido');
  ok(GN.validarCredenciales({ ...cred, sellerId: 'abc' }).errores[0].campo === 'sellerId' && GN.validarCredenciales({ ...cred, claveWebhook: 'corta' }).errores[0].campo === 'claveWebhook', 'seller ID con formato GUID y clave de notificaciones de al menos 12 caracteres');
  const gen = GN.completarCredenciales({ clientId: 'a', clientSecret: 'b' }, {});
  ok(/^orq-[0-9a-f]{12}$/.test(gen.usuarioWebhook) && gen.claveWebhook.length >= 24, 'si no se definen, genera usuario y clave de notificaciones');
  const conservadas = GN.completarCredenciales({ clientId: 'a' }, { usuarioWebhook: 'u-previo', claveWebhook: 'clave-previa-123456' });
  ok(conservadas.usuarioWebhook === 'u-previo' && conservadas.claveWebhook === 'clave-previa-123456', 'al volver a guardar conserva los ya generados');
  ok(GN.completarCredenciales({ usuarioWebhook: 'propio', claveWebhook: 'clave-propia-123456' }, {}).usuarioWebhook === 'propio', 'respeta los que define el suscriptor (para cargarlos en el Portal)');

  reset({});
  const pr = await GN.probarCredenciales(cred);
  const auth = pedidos[0];
  ok(pr.ok && pr.cuenta.idCuenta === SELLER && pr.cuenta.nombre === 'Comercio SA' && pr.detalle.ambiente === 'sandbox', 'probar pide el token y toma la cuenta (seller y nombre) del token');
  ok(auth.u.host === 'api-sbx.globalgetnet.com' && auth.headers.Authorization === `Basic ${Buffer.from('sbx_cliente_123:secreto-del-cliente-987').toString('base64')}`, 'sandbox con Basic base64(clientId:clientSecret)');
  ok(auth.body === 'grant_type=client_credentials' && auth.headers['Content-Type'] === 'application/x-www-form-urlencoded', 'grant_type=client_credentials como formulario');
  const prOtro = await GN.probarCredenciales({ ...cred, sellerId: '06f256c8-1bbf-42bf-93b4-ce2041bfb87e' });
  ok(/no coincide/.test(prOtro.detalle.advertencia), 'avisa si el seller ID cargado no es el del token');
  reset({ [RUTA_INTENT]: intent() });
  await GN.consultarCobro(cred, `wc:${INTENT}:pay-ok`); await GN.consultarCobro(cred, `wc:${INTENT}:pay-ok`);
  ok(pedidos.filter((p) => p.clave === AUTH).length === 1, 'el token se reutiliza mientras no vence');
  const p1 = pedidos.find((p) => p.clave === RUTA_INTENT);
  ok(p1.headers.Authorization === `Bearer ${TOKEN}` && p1.headers['x-seller-id'] === SELLER, 'cada pedido va con Bearer y x-seller-id');
  AHORA = new Date(AHORA.getTime() + 3590e3); await GN.consultarCobro(cred, `wc:${INTENT}:pay-ok`); AHORA = new Date('2026-12-12T15:00:00Z');
  ok(pedidos.filter((p) => p.clave === AUTH).length === 2, 'a un minuto de vencer pide otro');
  await GN.consultarCobro({ ...cred, ambiente: 'produccion' }, `wc:${INTENT}:pay-ok`);
  ok(pedidos.some((p) => p.u.host === 'api.globalgetnet.com' && p.clave === AUTH), 'producción usa api.globalgetnet.com con su propio token');
  let vez = 0;
  reset({ [RUTA_INTENT]: () => (vez++ === 0 ? responder(401, { message: 'token expired' }) : responder(200, intent())) });
  await GN.consultarCobro(cred, `wc:${INTENT}:pay-ok`);
  ok(pedidos.filter((p) => p.clave === AUTH).length === 2 && vez === 2, 'si Getnet revoca el token antes de tiempo, se renueva una vez y se reintenta');
  reset({ [AUTH]: () => responder(401, { error: 'invalid_client', error_description: 'Client authentication failed' }) });
  const e401 = await espera(() => GN.probarCredenciales(cred), 'credenciales_invalidas', 'credenciales rechazadas → credenciales_invalidas');
  ok(e401.status === 422 && e401.campo === 'clientSecret' && e401.pasarela === 'getnet', 'HTTP 422, con el campo y la pasarela');
  ok(!JSON.stringify(e401).includes(cred.clientSecret) && !registros.join().includes(cred.clientSecret) && !registros.join().includes(TOKEN), 'ni el error ni el log llevan el secret ni el token');
  await espera(() => GN.probarCredenciales({ ambiente: 'prueba' }), 'credenciales_invalidas', 'sin client ID no llama a la pasarela');

  console.log('Cobro con link de pago (Web Checkout)');
  reset({ 'POST /dpy/web-checkout/v1/payment-intent': { payment_intent_id: INTENT, redirect_url: 'https://checkout.globalgetnet.com/pi-0001' } });
  const pagador = { email: 'ana@ejemplo.com', nombre: 'Ana María Pérez', documento: { tipo: 'DNI', numero: '30.123.456' } };
  const base = { idCobro: 'cob_1', claveIdempotencia: 'k-1', modo: 'checkout', captura: 'inmediata', importe: 1500.5, moneda: 'ARS', descripcion: 'Pedido 1', pagador, urlWebhook: 'https://pagos.test/api/v1/webhooks/getnet/tok', ambiente: 'prueba',
    urlRetorno: { exito: 'https://tienda.test/ok', fallo: 'https://tienda.test/error' } };
  const c = await GN.crearCobro(cred, base);
  ok(c.idCheckout === INTENT && c.urlPago.endsWith('pi-0001') && !c.idExterno && c.venceEn === '2026-12-12T17:00:00.000Z', 'crea el intent y devuelve el link (vence a las 2 horas por defecto)');
  const b0 = pedidos[1].body;
  ok(b0.mode === 'instant' && b0.order_id === 'cob_1' && b0.payment.amount === 150050 && b0.payment.currency === 'ARS' && b0.expires_at === '2h', 'order_id = id del cobro, importe en centavos, cobro en un paso');
  ok(b0.customer.email === 'ana@ejemplo.com' && b0.customer.first_name === 'Ana' && b0.customer.last_name === 'María Pérez' && b0.customer.document_number === '30123456' && b0.customer.document_type === 'DNI', 'comprador con nombre, apellido y documento (solo dígitos)');
  ok(b0.configurations.success_url === 'https://tienda.test/ok' && b0.configurations.error_url === 'https://tienda.test/error' && b0.product[0].value === 150050, 'URLs de regreso y un producto con el total');
  await GN.crearCobro(cred, { ...base, items: [{ titulo: 'A', cantidad: 2, precioUnitario: 10.5 }], venceEn: '2026-12-13T15:00:00Z', urlRetorno: undefined });
  const b1 = pedidos[2].body;
  ok(b1.product[0].value === 1050 && b1.product[0].quantity === 2 && b1.expires_at === '24h' && !b1.configurations, 'ítems en centavos, vencimiento en horas, sin URLs de regreso si no se mandan');
  await espera(() => GN.crearCobro(cred, { ...base, modo: 'token', token: 'tok' }), 'operacion_no_soportada', 'tarjeta tokenizada: no (exige PCI)');
  await espera(() => GN.crearCobro(cred, { ...base, modo: 'qr' }), 'operacion_no_soportada', 'QR: no (Integrated POS sin publicar)');
  await espera(() => GN.crearCobro(cred, { ...base, modo: 'point' }), 'operacion_no_soportada', 'Point: no');
  await espera(() => GN.crearCobro(cred, { ...base, captura: 'diferida' }), 'operacion_no_soportada', 'el link no admite captura diferida');
  await espera(() => GN.crearCobro(cred, { ...base, pagador: { email: 'a@b.c', nombre: 'Ana' } }), 'dato_invalido', 'exige el documento del pagador');
  await espera(() => GN.crearCobro(cred, { ...base, venceEn: '2026-12-12T15:10:00Z' }), 'dato_invalido', 'el vencimiento mínimo es una hora');
  await espera(() => GN.crearCobro(cred, { ...base, moneda: 'USD' }), 'operacion_no_soportada', 'solo ARS');
  reset({ 'POST /dpy/web-checkout/v1/payment-intent': () => responder(400, { message: 'Bad Request', details: [{ error_code: 'PAYMENTS-400', description_detail: 'amount must be greater than 0' }] }) });
  const e400 = await espera(() => GN.crearCobro(cred, base), 'importe_invalido', 'error de Getnet sobre el importe → importe_invalido');
  ok(/amount must be greater/.test(e400.mensaje) && e400.detallePasarela.http === 400, 'el mensaje y el detalle traen lo que dijo Getnet');
  reset({ 'POST /dpy/web-checkout/v1/payment-intent': () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; } });
  const eT = await espera(() => GN.crearCobro(cred, base), 'pasarela_tiempo_agotado', 'sin respuesta → tiempo agotado (resultado incierto)');
  ok(eT.reintentable && eT.status === 504, 'reintentable, HTTP 504');
  reset({ 'POST /dpy/web-checkout/v1/payment-intent': () => responder(503, { message: 'Service Unavailable' }) });
  await espera(() => GN.crearCobro(cred, base), 'pasarela_no_disponible', '5xx → pasarela_no_disponible');

  console.log('Consulta de los intentos del link');
  reset({ [RUTA_INTENT]: intent({}, [registro_('pay-mal', 'denied'), registro_('pay-ok', 'authorized')]) });
  ok((await GN.buscarPorReferencia(cred, 'cob_1')).length === 0 && pedidos.length === 0, 'sin el id del link no hay a quién preguntar (Getnet no busca por order_id)');
  const intentos = await GN.buscarPorReferencia(cred, 'cob_1', { idCheckout: INTENT });
  ok(intentos.length === 2 && intentos[0].estado === 'rechazado' && intentos[1].estado === 'aprobado', 'cada intento del comprador es un cobro: rechazado y aprobado');
  const mejor = GN.mejorIntento(intentos);
  ok(mejor.idExterno === `wc:${INTENT}:pay-ok` && mejor.importe === 1500.5 && mejor.importeCapturado === 1500.5 && mejor.referencia === 'cob_1', 'el mejor intento es el aprobado, con id «wc:<intent>:<pago>» e importe en pesos');
  ok(mejor.medioPago.tipo === 'credito' && mejor.medioPago.marca === 'VISA' && mejor.medioPago.ultimos4 === '0010' && mejor.medioPago.cuotas === 3, 'medio de pago: crédito, marca, últimos 4 y cuotas');
  ok(intentos[0].detalleOriginal === 'Fondos insuficientes' && intentos[0].estadoOriginal === 'denied', 'conserva el estado y el motivo originales');
  ok((await GN.buscarPorReferencia(cred, 'otro', { idCheckout: INTENT })).length === 0, 'un link de otra referencia no se mezcla');
  reset({ [RUTA_INTENT]: intent({ status: 'expired' }, []) });
  const venc = await GN.buscarPorReferencia(cred, 'cob_1', { idCheckout: INTENT });
  ok(venc.length === 1 && venc[0].estado === 'cancelado' && venc[0].motivo === 'vencido' && venc[0].idExterno === null, 'link vencido sin pagos → cancelado por vencimiento');
  reset({ [RUTA_INTENT]: intent({ status: 'pending' }, []) });
  ok((await GN.buscarPorReferencia(cred, 'cob_1', { idCheckout: INTENT })).length === 0, 'link pendiente sin intentos: nada que aplicar');
  reset({ [RUTA_INTENT]: intent({ status: 'refunded' }) });
  ok((await GN.consultarCobro(cred, `wc:${INTENT}:pay-ok`)).estado === 'reintegrado', 'si el intent quedó reintegrado, el pago aprobado también');
  await espera(() => GN.consultarCobro(cred, `wc:${INTENT}:otro`), 'cobro_no_encontrado', 'un pago que no está en el link → cobro_no_encontrado');
  reset({ 'GET /dpm/hub-payment-info/v1/payments/info/pay-api': { payment_id: 'pay-api', order_id: 'cob_9', status: 'APPROVED', amount: 5000, currency: 'ARS', payment: { payment_method: 'DEBIT', card: { brand: 'MASTERCARD', number: '5555' } } } });
  const api = await GN.consultarCobro(cred, 'pay-api');
  ok(api.estado === 'aprobado' && api.importe === 50 && api.medioPago.tipo === 'debito' && api.referencia === 'cob_9', 'un pago de la API regional se consulta por payments/info');
  await espera(() => GN.consultarCobro(cred, '../otra'), 'dato_invalido', 'id inválido: no se arma una URL con él');

  console.log('Reintegro y anulación');
  const id = `wc:${INTENT}:pay-ok`;
  reset({ [RUTA_INTENT]: intent(), [CANCEL]: () => { rutas[RUTA_INTENT] = intent({ status: 'cancelled' }); return responder(200, { payment_id: 'pay-ok', status: 'CANCELED', amount: 150050, canceled_at: '2026-12-12T15:00:01Z' }); } });
  let ri = await GN.reintegrar(cred, id, { claveIdempotencia: 'k-r1' });
  const bc = pedidos.find((p) => p.clave === CANCEL).body;
  ok(bc.payment_id === 'pay-ok' && bc.idempotency_key === 'k-r1' && bc.payment_method === 'CREDIT' && !('amount' in bc), 'total del mismo día: cancel con payment_id, idempotency_key y medio, sin importe (anulación)');
  ok(ri.cobro.estado === 'reintegrado' && ri.importe === 1500.5 && ri.cobro.importeReintegrado === 1500.5, 'el cobro queda reintegrado (la anulación de un pago cobrado)');
  reset({ [RUTA_INTENT]: intent() });
  await espera(() => GN.reintegrar(cred, id, { importe: 500, claveIdempotencia: 'k-r2' }), 'estado_no_permite_operacion', 'parcial el mismo día: no (antes del cierre solo anula el total)');
  AHORA = new Date('2026-12-13T15:00:00Z');
  reset({ [RUTA_INTENT]: intent(), [CANCEL]: { payment_id: 'pay-ok', status: 'CANCELED', amount: 50000 } });
  ri = await GN.reintegrar(cred, id, { importe: 500, claveIdempotencia: 'k-r3' });
  ok(pedidos.find((p) => p.clave === CANCEL).body.amount === 50000 && ri.cobro.estado === 'reintegro_parcial' && ri.cobro.importeReintegrado === 500, 'parcial desde el día siguiente: importe en centavos; si la consulta no lo refleja, se toma la respuesta');
  await espera(() => GN.reintegrar(cred, id, { importe: 2000 }), 'importe_invalido', 'no más de lo cobrado');
  reset({ [RUTA_INTENT]: intent(), [CANCEL]: { payment_id: 'pay-ok', status: 'DENIED', reason_code: '57', reason_message: 'Transacción no permitida' } });
  const eD = await espera(() => GN.reintegrar(cred, id, {}), 'estado_no_permite_operacion', 'Getnet responde DENIED → error con el motivo');
  ok(/Transacción no permitida/.test(eD.mensaje), 'el mensaje trae el motivo de Getnet');
  reset({ [RUTA_INTENT]: intent(), [CANCEL]: () => responder(403, { message: 'Forbidden', details: [{ error_code: 'POLICY-403', description: 'refunds not enabled' }] }) });
  const e403 = await espera(() => GN.reintegrar(cred, id, {}), 'operacion_no_soportada', 'cuenta sin devoluciones por API (403) → operación no soportada');
  ok(/Portal/.test(e403.mensaje), 'el mensaje dice que se puede hacer desde el Portal');
  reset({ [RUTA_INTENT]: intent({}, [registro_('pay-mal', 'denied')]) });
  await espera(() => GN.reintegrar(cred, `wc:${INTENT}:pay-mal`, {}), 'estado_no_permite_operacion', 'no se reintegra un pago rechazado');
  reset({ [RUTA_INTENT]: intent() });
  await espera(() => GN.cancelar(cred, id), 'estado_no_permite_operacion', 'cancelar un aprobado: usar el reintegro');
  await espera(() => GN.capturar(cred, id, {}), 'operacion_no_soportada', 'capturar: no (el link cobra en un paso)');
  AHORA = new Date('2026-12-12T15:00:00Z');

  console.log('Webhooks');
  const basic = (u, c2) => `Basic ${Buffer.from(`${u}:${c2}`).toString('base64')}`;
  ok(GN.validarWebhook(cred, { headers: { authorization: basic('orq-usuario', 'clave-de-webhook-1234') } }).valido, 'Basic con el usuario y la clave de la credencial: válido');
  ok(!GN.validarWebhook(cred, { headers: { authorization: basic('orq-usuario', 'otra-clave-123456') } }).valido && !GN.validarWebhook(cred, { headers: {} }).valido, 'otra clave o sin autenticación: inválido');
  ok(!GN.validarWebhook({ ...cred, claveWebhook: null }, { headers: { authorization: basic('orq-usuario', 'null') } }).valido, 'sin clave guardada nunca es válido');
  let av = GN.normalizarWebhook({ body: { payment_intent_id: INTENT, order_id: 'cob_1', payment_id: 'pay-ok', status: 'APPROVED', event: 'APPROVED_TRANSACTIONS' } });
  ok(av.tipoRecurso === 'pago' && av.idExterno === `wc:${INTENT}:pay-ok` && av.referencia === 'cob_1' && av.pistaEstado === 'APPROVED', 'aviso de Web Checkout: id del intento, referencia y pista de estado');
  av = GN.normalizarWebhook({ body: { event: 'REFUNDED_TRANSACTIONS', data: { payment_id: 'pay-api', order_id: 'cob_9', status: 'CANCELED' } } });
  ok(av.tipoRecurso === 'reintegro' && av.idExterno === 'pay-api' && av.referencia === 'cob_9', 'aviso de la API regional (anidado en data): reintegro con el payment_id');
  ok(GN.normalizarWebhook({ body: { evento: 'otra cosa' } }) === null, 'un aviso sin ids no interesa');

  reset({ 'POST /webhooks/v1/subscriptions': (u, o) => responder(201, { subscription_id: `sub-${JSON.parse(o.body).event}`, ...JSON.parse(o.body) }) });
  const sinHttps = await GN.configurarWebhooks(cred, { urlWebhook: 'http://localhost/api/v1/webhooks/getnet/tok' });
  ok(!sinHttps.configurado && /https/.test(sinHttps.mensaje) && pedidos.length === 0, 'sin URL pública https no se suscribe');
  const w1 = await GN.configurarWebhooks(cred, { urlWebhook: 'https://pagos.test/api/v1/webhooks/getnet/tok' });
  const subs = pedidos.filter((p) => p.clave === 'POST /webhooks/v1/subscriptions');
  ok(w1.configurado && subs.length === 5 && w1.datos.suscripcionesWebhook.ids.length === 5, 'suscribe los 5 eventos de transacciones y guarda sus ids');
  ok(subs[0].body.callback_url.endsWith('/getnet/tok') && subs[0].body.authentication_type === 'user_credentials' && subs[0].body.authentication_data.user === 'orq-usuario' && subs[0].body.seller_id === SELLER, 'con la URL de la credencial, Basic con nuestro usuario y clave, y el seller');
  pedidos = [];
  const w2 = await GN.configurarWebhooks({ ...cred, suscripcionesWebhook: w1.datos.suscripcionesWebhook }, { urlWebhook: 'https://pagos.test/api/v1/webhooks/getnet/tok' });
  ok(w2.configurado && !w2.datos && pedidos.filter((p) => p.clave.startsWith('POST /webhooks')).length === 0, 'si nada cambió no vuelve a suscribir');
  rutas['DELETE /webhooks/v1/subscriptions/sub-APPROVED_TRANSACTIONS'] = responder(204);
  for (const e of ['REJECTED', 'REFUNDED', 'CANCELLED', 'CAPTURED']) rutas[`DELETE /webhooks/v1/subscriptions/sub-${e}_TRANSACTIONS`] = () => responder(404, { message: 'Not Found' });
  const w3 = await GN.configurarWebhooks({ ...cred, claveWebhook: 'clave-nueva-1234567', suscripcionesWebhook: w1.datos.suscripcionesWebhook }, { urlWebhook: 'https://pagos.test/api/v1/webhooks/getnet/tok' });
  ok(w3.configurado && pedidos.filter((p) => p.clave.startsWith('DELETE')).length === 5 && registros.some((m) => /no se pudo borrar/.test(m)), 'si cambió la clave, suscribe de nuevo y borra las anteriores (un fallo al borrar solo se registra)');

  console.log('Por la API: credenciales, prueba con webhooks, cobro y aviso entrante');
  process.env.URL_PUBLICA = 'https://pagos.test';
  const { crearApp } = require('../src/app');
  require('../src/cobros'); // registra el procesamiento de los avisos entrantes
  const apikeys = require('../src/seguridad/apikeys');
  const { alRecibir } = require('../src/routes/webhooks');
  const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  const { pedir, cerrar } = await servidor(crearApp());
  const ana = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).json.token;
  const g = apikeys.generar('prueba'); await tenant.run(s1.id, () => E.ApiKey.create({ nombre: 'k', ambiente: 'prueba', prefijo: g.prefijo, hash: g.hash }));
  const put = await pedir('PUT', '/pasarelas/getnet/credenciales?ambiente=prueba', { token: ana, cuerpo: { clientId: 'sbx_cliente_123', clientSecret: 'secreto-del-cliente-987' } });
  ok([200, 201].includes(put.status) && /^orq-/.test(put.json.campos.usuarioWebhook) && put.json.campos.claveWebhook && put.json.campos.claveWebhook.length < 20 && put.json.campos.clientSecret !== 'secreto-del-cliente-987', 'guarda: genera usuario y clave de notificaciones; los secretos salen enmascarados');
  const fila = await tenant.sistema(() => E.CredencialPasarela.findOne({ where: { pasarela: 'getnet' } }));
  const guardadas = JSON.parse(descifrar(fila.datosCifrados));
  ok(!fila.datosCifrados.includes('secreto-del-cliente') && guardadas.claveWebhook.length >= 24, 'guardadas cifradas, con la clave generada');
  esError(await pedir('PUT', '/pasarelas/getnet/credenciales?ambiente=prueba', { token: ana, cuerpo: { clientId: 'x', clientSecret: 'y' } }), 400, 'credenciales_incompletas', 'formato inválido: 400');
  const put2 = await pedir('PUT', '/pasarelas/getnet/credenciales?ambiente=prueba', { token: ana, cuerpo: { clientId: 'sbx_cliente_123', sellerId: SELLER } });
  ok(put2.status === 200 && JSON.parse(descifrar(fila.datosCifrados)).usuarioWebhook === guardadas.usuarioWebhook, 'cambiar otro dato conserva el usuario y la clave de notificaciones');

  reset({ 'POST /webhooks/v1/subscriptions': (u, o) => responder(201, { subscription_id: `sub-${JSON.parse(o.body).event}` }) });
  let prueba = await pedir('POST', '/pasarelas/getnet/prueba?ambiente=prueba', { token: ana });
  ok(prueba.status === 200 && prueba.json.cuenta.idCuenta === SELLER && prueba.json.detalle.webhooks.configurado, 'probar: cuenta del token y notificaciones suscriptas');
  ok(JSON.parse(descifrar(fila.datosCifrados)).suscripcionesWebhook.ids.length === 5 && !('suscripcionesWebhook' in prueba.json.credencial.campos), 'las suscripciones quedan guardadas (cifradas, sin mostrarse)');
  reset({ 'POST /webhooks/v1/subscriptions': () => responder(500, { message: 'Internal Server Error' }) });
  await pedir('PUT', '/pasarelas/getnet/credenciales?ambiente=prueba', { token: ana, cuerpo: { clientId: 'sbx_cliente_123', usuarioWebhook: 'usuario-nuevo' } });
  prueba = await pedir('POST', '/pasarelas/getnet/prueba?ambiente=prueba', { token: ana });
  ok(prueba.status === 200 && prueba.json.ok && !prueba.json.detalle.webhooks.configurado && /notificaciones/.test(prueba.json.detalle.webhooks.mensaje), 'si la suscripción falla, la prueba igual pasa y el detalle lo explica');

  // cobro por la API y aviso entrante
  reset({ 'POST /dpy/web-checkout/v1/payment-intent': { payment_intent_id: INTENT, redirect_url: 'https://checkout.globalgetnet.com/pi-0001' } });
  const alta = await pedir('POST', '/cobros', { token: g.clave, encabezados: { 'idempotency-key': crypto.randomUUID() }, cuerpo: { pasarela: 'getnet', importe: 1500.5, pagador } });
  ok(alta.status === 201 && alta.json.urlPago.endsWith('pi-0001') && alta.json.estado === 'pendiente', 'POST /cobros con Getnet devuelve el link de pago');
  const idCobro = alta.json.id;
  esError(await pedir('POST', '/cobros', { token: g.clave, encabezados: { 'idempotency-key': crypto.randomUUID() }, cuerpo: { pasarela: 'getnet', importe: 10, modo: 'qr', pagador } }), 422, 'operacion_no_soportada', 'QR con Getnet: 422 antes de llamar a la pasarela');
  const datosCred = JSON.parse(descifrar(fila.datosCifrados));
  const ruta = new URL(put.json.urlWebhook).pathname.replace('/api/v1', '');
  const recibidos = []; alRecibir((x) => recibidos.push(x));
  rutas[RUTA_INTENT] = intent({ order_id: idCobro });
  const cuerpoAviso = { payment_intent_id: INTENT, order_id: idCobro, payment_id: 'pay-ok', status: 'APPROVED' };
  esError(await pedir('POST', ruta, { cuerpo: cuerpoAviso, encabezados: { authorization: basic(datosCred.usuarioWebhook, 'otra-clave-123456') } }), 401, 'firma_invalida', 'aviso con otra clave: 401 y no se procesa');
  const rw = await pedir('POST', ruta, { cuerpo: cuerpoAviso, encabezados: { authorization: basic(datosCred.usuarioWebhook, datosCred.claveWebhook) } });
  ok(rw.status === 204 && rw.texto === '', 'aviso autenticado: 204 sin cuerpo, como espera Getnet');
  await new Promise((r) => setTimeout(r, 50));
  ok(recibidos.length === 1 && recibidos[0].aviso.referencia === idCobro && recibidos[0].pasarela === 'getnet', 'llega al servicio de cobros');
  const visto = await pedir('GET', `/cobros/${idCobro}`, { token: g.clave });
  ok(visto.json.estado === 'aprobado' && visto.json.idExterno === `wc:${INTENT}:pay-ok` && pedidos.some((p) => p.clave === RUTA_INTENT), 'el servicio consulta el link en Getnet y el cobro queda aprobado');
  const otra = await pedir('POST', ruta, { cuerpo: { otra: 'cosa' }, encabezados: { authorization: basic(datosCred.usuarioWebhook, datosCred.claveWebhook) } });
  ok(otra.status === 204, 'un aviso que no interesa también se responde 204');
  await cerrar();
});
