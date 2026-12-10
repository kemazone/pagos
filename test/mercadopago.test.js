// Adaptador de Mercado Pago: cobros, consulta, captura, reintegro, cancelación, errores, firma de webhooks, OAuth y conciliación (fetch simulado)
const path = require('path'), assert = require('assert'), crypto = require('crypto');
const SRC = path.join(__dirname, '..', 'src');
const MP = require(path.join(SRC, 'pasarelas', 'mercadopago'));
const { usarFetch } = require(path.join(SRC, 'pasarelas', 'mercadopago', 'cliente'));
const { clasificar, resumir } = require(path.join(SRC, 'pasarelas', 'mercadopago', 'conciliacion'));
const { estadoPago, estadoOrden } = require(path.join(SRC, 'pasarelas', 'mercadopago', 'estados'));
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; console.log('  ✓', m); };

// fetch simulado: rutas → respuesta; guarda cada pedido
let pedidos = [], rutas = {};
const responder = (status, json) => ({ ok: status < 400, status, text: async () => JSON.stringify(json), json: async () => json });
const falso = async (url, o) => {
  const u = new URL(url), clave = `${o.method} ${u.pathname}`;
  pedidos.push({ url, clave, headers: o.headers, body: o.body ? JSON.parse(o.body) : undefined });
  const r = rutas[clave]; if (!r) throw new Error('ruta no simulada: ' + clave);
  return typeof r === 'function' ? r(u, o) : responder(200, r);
};
usarFetch(falso); MP.oauth.usarFetch(falso);
const cred = { accessToken: 'APP_USR-123-abc', webhookSecret: 'secreto-wh' };
const reset = (r) => { pedidos = []; rutas = r; };
const espera = async (f, codigo, m) => { try { await f(); assert.fail('no falló: ' + m); } catch (e) { ok(e.codigo === codigo, `${m} (${e.codigo})`); return e; } };

(async () => {
  console.log('Estados');
  ok(estadoPago({ status: 'approved', transaction_amount: 100 }) === 'aprobado', 'approved → aprobado');
  ok(estadoPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 30 }) === 'reintegro_parcial', 'aprobado con parte devuelta → reintegro_parcial');
  ok(estadoPago({ status: 'refunded', transaction_amount: 100, transaction_amount_refunded: 100 }) === 'reintegrado', 'refunded → reintegrado');
  ok(estadoPago({ status: 'in_process' }) === 'pendiente' && estadoPago({ status: 'in_mediation' }) === 'en_disputa' && estadoPago({ status: 'charged_back' }) === 'contracargo' && estadoPago({ status: 'authorized' }) === 'autorizado', 'in_process, in_mediation, charged_back y authorized');
  ok(estadoOrden({ status: 'processed' }) === 'aprobado' && estadoOrden({ status: 'expired' }) === 'cancelado' && estadoOrden({ status: 'at_terminal' }) === 'pendiente', 'estados de órdenes');
  ok(estadoOrden({ status: 'processed', status_detail: 'partially_refunded' }) === 'reintegro_parcial', 'orden con reintegro parcial');

  console.log('Credenciales');
  reset({ 'GET /users/me': { id: 77, nickname: 'TESTUSER123', site_id: 'MLA' } });
  const pr = await MP.probarCredenciales(cred);
  ok(pr.cuentaExterna === '77' && pr.pareceDePrueba && pr.pais === 'MLA', 'probarCredenciales devuelve la cuenta y detecta usuario de prueba');
  ok(pedidos[0].headers.Authorization === 'Bearer APP_USR-123-abc' && !pedidos[0].headers['X-Idempotency-Key'], 'GET con el token y sin clave de idempotencia');
  reset({ 'GET /users/me': () => responder(401, { message: 'invalid access token' }) });
  const e401 = await espera(() => MP.probarCredenciales(cred), 'credenciales_invalidas', 'token rechazado → credenciales_invalidas');
  ok(e401.status === 401 && e401.campo === 'accessToken' && !JSON.stringify(e401.detallePasarela).includes('APP_USR'), 'el error dice qué campo y no incluye el token');
  await espera(() => MP.probarCredenciales({}), 'credenciales_invalidas', 'sin token no llama a la pasarela');

  console.log('Cobro con link (Checkout Pro)');
  reset({ 'POST /checkout/preferences': { id: 'PREF1', init_point: 'https://mp/checkout?pref=PREF1' } });
  const base = { referencia: 'cob_1', importe: 1500.5, moneda: 'ARS', descripcion: 'Pedido 1', idempotencyKey: 'k-1', urlNotificacion: 'https://api/x' };
  let c = await MP.crearCobro(cred, base);
  ok(c.idExterno === 'preferencia:PREF1' && c.estado === 'pendiente' && c.linkPago.includes('PREF1') && c.importe === 1500.5, 'crea la preferencia y devuelve el link de pago');
  ok(pedidos[0].headers['X-Idempotency-Key'] === 'k-1' && pedidos[0].body.external_reference === 'cob_1' && pedidos[0].body.items[0].unit_price === 1500.5, 'manda la clave de idempotencia, la referencia y el importe');
  await espera(() => MP.crearCobro(cred, { ...base, importe: 0 }), 'dato_invalido', 'importe cero');
  await espera(() => MP.crearCobro(cred, { ...base, idempotencyKey: null }), 'dato_invalido', 'sin clave de idempotencia');
  await espera(() => MP.crearCobro(cred, { ...base, metodo: 'cripto' }), 'operacion_no_soportada', 'método inexistente → 422');

  console.log('Consulta de un link');
  const pago = (o = {}) => ({ id: 900, status: 'approved', status_detail: 'accredited', transaction_amount: 1500.5, currency_id: 'ARS', payment_type_id: 'account_money', date_approved: '2026-12-10T12:00:00.000-03:00', external_reference: 'cob_1', ...o });
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [{ unit_price: 1500.5, quantity: 1, currency_id: 'ARS' }] }, 'GET /v1/payments/search': { results: [pago({ id: 899, status: 'rejected' }), pago()] } });
  c = await MP.consultarCobro(cred, 'preferencia:PREF1');
  ok(c.estado === 'aprobado' && c.idPago === 'pago:900' && c.idExterno === 'preferencia:PREF1' && c.estadoOriginal === 'approved', 'de varios pagos toma el aprobado y conserva el estado original');
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [{ unit_price: 10, quantity: 1 }] }, 'GET /v1/payments/search': { results: [] } });
  ok((await MP.consultarCobro(cred, 'preferencia:PREF1')).estado === 'pendiente', 'sin pagos sigue pendiente');
  await espera(() => MP.consultarCobro(cred, '123'), 'dato_invalido', 'identificador sin tipo');
  reset({ 'GET /v1/payments/5': () => responder(404, { message: 'not found' }) });
  await espera(() => MP.consultarCobro(cred, 'pago:5'), 'cobro_no_encontrado', 'pago inexistente → cobro_no_encontrado');

  console.log('QR y Point');
  reset({ 'POST /v1/orders': (u, o) => responder(201, { id: 'ORD1', status: 'created', total_amount: '200.00', external_reference: 'cob_2', type_response: { qr_data: '000201…' }, transactions: { payments: [{ id: 'PAY1', amount: '200.00' }] } }) });
  c = await MP.crearCobro(cred, { ...base, referencia: 'cob_2', importe: 200, metodo: 'qr', qr: { cajaExterna: 'CAJA1' } });
  ok(c.idExterno === 'orden:ORD1' && c.qr === '000201…' && c.estado === 'pendiente', 'orden QR dinámica con los datos del QR');
  ok(pedidos[0].body.config.qr.external_pos_id === 'CAJA1' && pedidos[0].body.config.qr.mode === 'dynamic', 'en la caja indicada, modo dinámico');
  await espera(() => MP.crearCobro(cred, { ...base, metodo: 'qr' }), 'dato_invalido', 'QR sin caja');
  await espera(() => MP.crearCobro(cred, { ...base, metodo: 'point' }), 'dato_invalido', 'Point sin terminal');

  console.log('Tarjeta con token y captura en dos pasos');
  reset({ 'POST /v1/payments': pago({ id: 950, status: 'authorized', captured: false }) });
  c = await MP.crearCobro(cred, { ...base, metodo: 'token', captura: false, tarjeta: { token: 'tok_abc', cuotas: 3 }, pagador: { email: 'a@b.com' } });
  ok(c.estado === 'autorizado' && c.idExterno === 'pago:950' && pedidos[0].body.capture === false && pedidos[0].body.installments === 3, 'autoriza sin capturar');
  ok(!JSON.stringify(pedidos[0].body).match(/card_number|security_code/), 'no viaja ningún dato de tarjeta, solo el token');
  await espera(() => MP.crearCobro(cred, { ...base, metodo: 'token', pagador: { email: 'a@b.com' } }), 'dato_invalido', 'tarjeta sin token');
  reset({ 'PUT /v1/payments/950': pago({ id: 950, status: 'approved', transaction_amount: 1000 }) });
  c = await MP.capturar(cred, 'pago:950', 1000);
  ok(c.estado === 'aprobado' && pedidos[0].body.capture === true && pedidos[0].body.transaction_amount === 1000, 'captura parcial');
  await espera(() => MP.capturar(cred, 'orden:ORD1'), 'operacion_no_soportada', 'una orden QR no se captura');

  console.log('Reintegros');
  reset({ 'POST /v1/payments/900/refunds': { id: 1, amount: 500 }, 'GET /v1/payments/900': pago({ transaction_amount_refunded: 500 }) });
  c = await MP.reintegrar(cred, 'pago:900', 500);
  ok(c.estado === 'reintegro_parcial' && c.importeReintegrado === 500 && pedidos[0].body.amount === 500, 'reintegro parcial de un pago');
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [] }, 'GET /v1/payments/search': { results: [pago()] }, 'POST /v1/payments/900/refunds': { id: 2 } });
  await MP.reintegrar(cred, 'preferencia:PREF1');
  ok(pedidos.some((p) => p.clave === 'POST /v1/payments/900/refunds'), 'el reintegro de un link va contra su pago');
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [] }, 'GET /v1/payments/search': { results: [] } });
  await espera(() => MP.reintegrar(cred, 'preferencia:PREF1'), 'estado_no_permite_operacion', 'link sin pago: nada que reintegrar');
  reset({ 'POST /v1/payments/900/refunds': () => responder(400, { message: 'amount exceeds' }) });
  const e400 = await espera(() => MP.reintegrar(cred, 'pago:900', 99999), 'dato_invalido', 'la pasarela rechaza el importe');
  ok(e400.detallePasarela.message === 'amount exceeds', 'conserva el detalle de la pasarela');
  reset({ 'GET /v1/orders/ORD1': { id: 'ORD1', status: 'processed', transactions: { payments: [{ id: 'PAY1' }] } }, 'POST /v1/orders/ORD1/refund': { id: 'ORD1' } });
  await MP.reintegrar(cred, 'orden:ORD1', 50);
  ok(pedidos.find((p) => p.clave === 'POST /v1/orders/ORD1/refund').body.transactions[0].id === 'PAY1', 'reintegro parcial de una orden indica el pago');

  console.log('Cancelación');
  reset({ 'GET /v1/orders/ORD2': { id: 'ORD2', status: 'at_terminal' }, 'POST /v1/orders/ORD2/cancel': { id: 'ORD2', status: 'canceled' } });
  rutas['GET /v1/orders/ORD2'] = (() => { let i = 0; return () => responder(200, { id: 'ORD2', status: i++ ? 'canceled' : 'at_terminal' }); })();
  c = await MP.cancelar(cred, 'orden:ORD2');
  ok(c.estado === 'cancelado' && pedidos.find((p) => p.clave.endsWith('/cancel')).headers['x-allow-cancelable-status'] === 'at_terminal', 'orden en la terminal Point: se cancela con el encabezado especial');
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [] }, 'GET /v1/payments/search': { results: [pago()] } });
  await espera(() => MP.cancelar(cred, 'preferencia:PREF1'), 'estado_no_permite_operacion', 'un link ya pagado no se cancela: se reintegra');
  reset({ 'GET /checkout/preferences/PREF1': { id: 'PREF1', external_reference: 'cob_1', items: [] }, 'GET /v1/payments/search': { results: [] }, 'PUT /checkout/preferences/PREF1': { id: 'PREF1' } });
  c = await MP.cancelar(cred, 'preferencia:PREF1');
  ok(c.estado === 'cancelado' && pedidos.find((p) => p.clave === 'PUT /checkout/preferences/PREF1').body.expires === true, 'un link sin pagar se vence');

  console.log('Pasarela caída');
  reset({ 'GET /v1/payments/1': () => responder(503, {}) });
  const e5 = await espera(() => MP.consultarCobro(cred, 'pago:1'), 'pasarela_no_disponible', 'HTTP 503 → pasarela_no_disponible');
  ok(e5.reintentable && e5.status === 502, 'marcado como reintentable, HTTP 502');
  reset({ 'GET /v1/payments/1': () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } });
  const et = await espera(() => MP.consultarCobro(cred, 'pago:1'), 'pasarela_tiempo_agotado', 'sin respuesta → pasarela_tiempo_agotado');
  ok(et.status === 504, 'HTTP 504');

  console.log('Webhooks');
  const ts = Math.floor(Date.now() / 1000), firmar = (id, req, t = ts, s = 'secreto-wh') => `ts=${t},v1=${crypto.createHmac('sha256', s).update(`id:${id};request-id:${req};ts:${t};`).digest('hex')}`;
  const wh = (sig, id = '900') => ({ headers: { 'X-Signature': sig, 'x-request-id': 'r1' }, query: { 'data.id': id, type: 'payment' }, body: { type: 'payment', action: 'payment.updated', id: 555, data: { id } } });
  ok(MP.validarWebhook(cred, wh(firmar('900', 'r1'))), 'firma válida');
  ok(!MP.validarWebhook(cred, wh(firmar('900', 'r1', ts, 'otra'))), 'firma con otra clave: inválida');
  ok(!MP.validarWebhook(cred, wh(firmar('901', 'r1'))), 'firma de otro recurso: inválida');
  ok(!MP.validarWebhook(cred, wh(firmar('900', 'r1', ts - 3600))), 'firma vieja (reenvío): inválida');
  ok(!MP.validarWebhook({ accessToken: 'x' }, wh(firmar('900', 'r1'))), 'sin clave secreta cargada: inválida');
  ok(MP.validarWebhook(cred, wh(firmar('ord01abc', 'r1'), 'ORD01ABC')), 'id alfanumérico firmado en minúsculas');
  const ev = MP.normalizarWebhook(wh('x').body);
  ok(ev.tipoRecurso === 'pago' && ev.idExterno === 'pago:900' && ev.idEventoPasarela === '555' && !('estado' in ev), 'normaliza a una referencia, sin estado');
  ok(MP.normalizarWebhook({ type: 'order', data: { id: 'ORD1' } }).idExterno === 'orden:ORD1', 'notificación de orden');
  ok(MP.normalizarWebhook({ topic: 'merchant_order' }, { topic: 'merchant_order', id: '1' }) === null, 'merchant_order se ignora');

  console.log('OAuth');
  Object.assign(process.env, { MP_CLIENT_ID: 'cid', MP_CLIENT_SECRET: 'csec', MP_OAUTH_REDIRECT_URI: 'https://pagos.test/api/v1/pasarelas/mercadopago/oauth/callback' });
  const url = new URL(MP.oauth.urlAutorizacion('estado-firmado'));
  ok(url.searchParams.get('client_id') === 'cid' && url.searchParams.get('state') === 'estado-firmado' && url.searchParams.get('redirect_uri').startsWith('https://'), 'arma la URL de autorización');
  reset({ 'POST /oauth/token': { access_token: 'APP_USR-nuevo', refresh_token: 'TG-r', public_key: 'APP_USR-pk', user_id: 42, expires_in: 15552000, live_mode: true } });
  const k = await MP.oauth.canjearCodigo('COD');
  ok(k.accessToken === 'APP_USR-nuevo' && k.refreshToken === 'TG-r' && k.origen === 'oauth' && k.cuentaExterna === '42' && k.ambiente === 'produccion', 'canjea el código por credenciales');
  ok(pedidos[0].body.grant_type === 'authorization_code' && pedidos[0].body.client_secret === 'csec', 'usa las credenciales de la aplicación de la plataforma');
  ok(MP.oauth.necesitaRenovar({ origen: 'oauth', refreshToken: 'x', venceEn: new Date(Date.now() + 5 * 864e5) }) && !MP.oauth.necesitaRenovar({ origen: 'oauth', refreshToken: 'x', venceEn: new Date(Date.now() + 60 * 864e5) }), 'renueva cuando faltan menos de 10 días');
  reset({ 'POST /oauth/token': () => responder(400, { message: 'invalid_grant', access_token_leak: 'no' }) });
  await espera(() => MP.oauth.renovar('TG-viejo'), 'credenciales_invalidas', 'refresh rechazado');
  delete process.env.MP_CLIENT_SECRET;
  ok(!MP.oauth.disponible(), 'sin Client Secret la conexión con un clic no está disponible');
  await espera(async () => MP.oauth.urlAutorizacion('s'), 'operacion_no_soportada', 'y lo dice con un error claro');

  console.log('Conciliación');
  const pg = (id, o = {}) => ({ idExterno: `pago:${id}`, referencia: `cob_${id}`, estado: 'aprobado', importe: 100, crudo: {}, ...o });
  const cb = (id, o = {}) => ({ id, idExterno: `preferencia:P${id}`, referencia: `cob_${id}`, estado: 'aprobado', importe: 100, ...o });
  const it = clasificar({ pagos: [pg(1), pg(2, { importe: 90 }), pg(3, { estado: 'reintegrado' }), pg(4), pg(5, { referencia: 'POTS3_x' })], cobros: [cb(1), cb(2), cb(3), cb(6)] });
  const t = (ref) => it.find((x) => x.referencia === ref);
  ok(t('cob_1').tipo === 'ok', 'coincide por referencia');
  ok(t('cob_2').tipo === 'diferencia' && /importe/.test(t('cob_2').motivo), 'importe distinto: diferencia');
  ok(t('cob_3').tipo === 'diferencia' && t('cob_3').estadoCorrecto === 'reintegrado', 'reintegrado en MP y aprobado en el sistema: diferencia con el estado correcto');
  ok(t('cob_4').tipo === 'solo_pasarela' && !t('POTS3_x'), 'pago sin cobro: solo en la pasarela; las reservas de la cuenta se ignoran');
  ok(t('cob_6').tipo === 'solo_sistema', 'cobro aprobado que MP no informa: solo en el sistema');
  const rs = resumir(it); ok(rs.conciliados === 1 && rs.diferencias === 2 && rs.soloPasarela === 1 && rs.soloSistema === 1, 'resumen');

  console.log('Capacidades');
  const cap = MP.capacidades(); ok(cap.captura && cap.reintegroParcial && cap.qr && !cap.suscripciones, 'declara lo que soporta');
  ok(MP.camposCredenciales().filter((f) => f.secreto).map((f) => f.campo).join() === 'accessToken,webhookSecret,refreshToken', 'marca qué campos son secretos');
  console.log('\n' + n + ' verificaciones OK');
})().catch((e) => { console.error('✗', e); process.exit(1); });
