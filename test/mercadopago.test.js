// Adaptador de Mercado Pago (docs/INTERFAZ-PASARELAS.md §3): cobros, consulta, captura, reintegro, cancelación, errores,
// firma de webhooks, OAuth y conciliación, con el HTTP simulado (sin red)
const path = require('path'), assert = require('assert'), crypto = require('crypto');
const SRC = path.join(__dirname, '..', 'src');
const crear = require(path.join(SRC, 'pasarelas', 'mercadopago'));
const registro = require(path.join(SRC, 'pasarelas', 'registro'));
const { clasificar, resumir } = require(path.join(SRC, 'pasarelas', 'mercadopago', 'conciliacion'));
const { estadoPago } = require(path.join(SRC, 'pasarelas', 'mercadopago', 'estados'));
const { sanear } = require(path.join(SRC, 'pasarelas', 'errores'));
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; console.log('  ✓', m); };

// HTTP simulado: rutas «MÉTODO /ruta» → respuesta; guarda cada pedido
let pedidos = [], rutas = {}, registros = [];
const responder = (status, json) => ({ ok: status < 400, status, text: async () => JSON.stringify(json), json: async () => json });
const http = async (url, o) => {
  const u = new URL(url), clave = `${o.method} ${u.pathname}`;
  pedidos.push({ url, clave, headers: o.headers, body: o.body ? JSON.parse(o.body) : undefined });
  const r = rutas[clave]; if (!r) throw new Error('ruta no simulada: ' + clave);
  return typeof r === 'function' ? r(u, o) : responder(200, r);
};
const AHORA = new Date('2026-12-10T15:00:00Z');
const log = { error: (m) => registros.push(m), warn: (m) => registros.push(m), info() {} };
const MP = crear({ http, reloj: () => AHORA, log, config: { clientId: 'cid', clientSecret: 'csec', redirectUri: 'https://pagos.test/api/v1/pasarelas/mercadopago/oauth/regreso' } });
const cred = { accessToken: 'APP_USR-1234567890-abcdef', secretoWebhook: 'secreto-wh' };
const reset = (r) => { pedidos = []; rutas = r; registros = []; };
const espera = async (f, codigo, m) => { try { await f(); assert.fail('no falló: ' + m); } catch (e) { assert.ok(e.codigo, e.stack); ok(e.codigo === codigo, `${m} (${e.codigo})`); return e; } };
const pago = (o = {}) => ({ id: 900, status: 'approved', status_detail: 'accredited', transaction_amount: 1500.5, currency_id: 'ARS', payment_type_id: 'credit_card', payment_method_id: 'visa', installments: 3,
  card: { last_four_digits: '4242' }, date_created: '2026-12-10T11:58:00.000-03:00', date_approved: '2026-12-10T12:00:00.000-03:00', external_reference: 'cob_1', ...o });

(async () => {
  console.log('Contrato');
  registro.limpiar(); registro.registrar(MP);
  ok(registro.obtener('mercadopago') === MP, 'cumple el contrato y se registra');
  ok(registro.listar()[0].capacidades.modos.join() === 'checkout,token,qr,point' && registro.listar()[0].capacidades.dispositivos.gestion, 'publica sus capacidades');
  assert.throws(() => registro.registrar(MP), /ya está registrada/); ok(true, 'no admite dos veces el mismo id');
  assert.throws(() => registro.registrar({ id: 'x', capacidades() {} }), /no cumple el contrato/); ok(true, 'rechaza un adaptador incompleto');
  try { registro.obtener('pagofacil'); } catch (e) { ok(e.codigo === 'pasarela_desconocida' && e.status === 400, 'pasarela desconocida: 400'); }

  console.log('Estados (tabla 4.2)');
  const tabla = { pending: 'pendiente', in_process: 'pendiente', authorized: 'autorizado', approved: 'aprobado', rejected: 'rechazado', cancelled: 'cancelado', refunded: 'reintegrado', in_mediation: 'en_disputa', charged_back: 'contracargo' };
  ok(Object.entries(tabla).every(([o, u]) => estadoPago({ status: o, transaction_amount: 100, transaction_amount_refunded: o === 'refunded' ? 100 : 0 }).estado === u), 'traduce los 9 estados de Mercado Pago');
  ok(estadoPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 30 }).estado === 'reintegro_parcial', 'aprobado con parte devuelta → reintegro_parcial');
  const raro = estadoPago({ status: 'nuevo_estado' }); ok(raro.estado === 'pendiente' && raro.desconocido, 'un estado desconocido no rompe: pendiente y marcado');

  console.log('Credenciales');
  ok(MP.validarCredenciales({ accessToken: 'APP_USR-1234567890-abc' }).valido, 'valida la forma sin red');
  const vc = MP.validarCredenciales({ accessToken: 'abc' }); ok(!vc.valido && vc.errores[0].campo === 'accessToken' && /APP_USR/.test(vc.errores[0].mensaje), 'formato inválido: dice qué esperar');
  ok(!MP.validarCredenciales({}).valido, 'sin Access Token: inválido');
  reset({ 'GET /users/me': { id: 77, nickname: 'TESTUSER123', site_id: 'MLA' } });
  const pr = await MP.probarCredenciales(cred);
  ok(pr.ok && pr.cuenta.idCuenta === '77' && pr.cuenta.nombre === 'TESTUSER123' && pr.detalle.pareceDePrueba, 'probarCredenciales devuelve la cuenta y detecta usuario de prueba');
  ok(pedidos[0].headers.Authorization === 'Bearer APP_USR-1234567890-abcdef' && !pedidos[0].headers['X-Idempotency-Key'], 'GET con el token y sin clave de idempotencia');
  reset({ 'GET /users/me': () => responder(401, { message: 'invalid access token' }) });
  const e401 = await espera(() => MP.probarCredenciales(cred), 'credenciales_invalidas', 'token rechazado → credenciales_invalidas');
  ok(e401.status === 422 && e401.campo === 'accessToken' && e401.pasarela === 'mercadopago', 'HTTP 422, con el campo y la pasarela');
  ok(!JSON.stringify(e401).includes('APP_USR') && !registros.join().includes('APP_USR'), 'ni el error ni el log llevan el token');
  await espera(() => MP.probarCredenciales({}), 'credenciales_invalidas', 'sin token no llama a la pasarela');

  console.log('Cobro con checkout (Checkout Pro)');
  reset({ 'POST /checkout/preferences': { id: '123-PREF1', init_point: 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=123-PREF1' } });
  const base = { idCobro: 'cob_1', claveIdempotencia: 'k-1', modo: 'checkout', captura: 'inmediata', importe: 1500.5, moneda: 'ARS', descripcion: 'Pedido 1', urlWebhook: 'https://pagos.test/api/v1/webhooks/mercadopago/tok', ambiente: 'prueba' };
  let c = await MP.crearCobro(cred, base);
  ok(c.idCheckout === '123-PREF1' && c.urlPago.includes('123-PREF1') && !c.idExterno, 'crea la preferencia y devuelve el link de pago');
  const b0 = pedidos[0].body;
  ok(pedidos[0].headers['X-Idempotency-Key'] === 'k-1' && b0.external_reference === 'cob_1' && b0.items[0].unit_price === 1500.5 && b0.notification_url.endsWith('/tok'), 'manda la clave derivada, la referencia, el importe y la URL de webhook');
  await MP.crearCobro(cred, { ...base, items: [{ titulo: 'A', cantidad: 2, precioUnitario: 10 }], urlRetorno: { exito: 'https://tienda/ok' }, venceEn: '2026-12-11T00:00:00Z' });
  const b1 = pedidos[1].body; ok(b1.items[0].quantity === 2 && b1.back_urls.failure === 'https://tienda/ok' && b1.auto_return === 'approved' && b1.expires, 'ítems, URLs de retorno y vencimiento');
  await espera(() => MP.crearCobro(cred, { ...base, importe: 0 }), 'importe_invalido', 'importe cero');
  await espera(() => MP.crearCobro(cred, { ...base, claveIdempotencia: null }), 'dato_invalido', 'sin clave de idempotencia');
  await espera(() => MP.crearCobro(cred, { ...base, modo: 'cripto' }), 'operacion_no_soportada', 'modo inexistente → 422');
  await espera(() => MP.crearCobro(cred, { ...base, moneda: 'USD' }), 'operacion_no_soportada', 'moneda no habilitada');
  await espera(() => MP.crearCobro(cred, { ...base, captura: 'diferida' }), 'operacion_no_soportada', 'checkout no admite captura diferida');

  console.log('Consulta y búsqueda por referencia');
  reset({ 'GET /v1/payments/900': pago() });
  c = await MP.consultarCobro(cred, '900');
  ok(c.idExterno === '900' && c.referencia === 'cob_1' && c.estado === 'aprobado' && c.estadoOriginal === 'approved' && c.detalleOriginal === 'accredited', 'normaliza el pago y conserva el estado original');
  ok(c.medioPago.tipo === 'credito' && c.medioPago.marca === 'visa' && c.medioPago.ultimos4 === '4242' && c.medioPago.cuotas === 3 && c.fechaAprobacion === '2026-12-10T15:00:00.000Z', 'medio de pago sin datos de tarjeta salvo marca y últimos 4; fechas en ISO');
  reset({ 'GET /v1/payments/search': { results: [pago({ id: 899, status: 'rejected', date_created: '2026-12-10T11:50:00Z' }), pago()] } });
  const intentos = await MP.buscarPorReferencia(cred, 'cob_1');
  ok(intentos.length === 2 && MP.mejorIntento(intentos).idExterno === '900', 'varios intentos: el mejor es el aprobado');
  ok(pedidos[0].url.includes('external_reference=cob_1'), 'busca por external_reference');
  await espera(() => MP.consultarCobro(cred, 'abc'), 'dato_invalido', 'id que no es ni pago ni orden');
  reset({ 'GET /v1/payments/5': () => responder(404, { message: 'Payment not found' }) });
  await espera(() => MP.consultarCobro(cred, '5'), 'cobro_no_encontrado', 'pago inexistente');

  console.log('QR y Point (Orders API)');
  const orden = (o = {}) => ({ id: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', type: 'qr', status: 'created', external_reference: 'cob_2', total_amount: '200.00', currency: 'ARS', created_date: '2026-12-10T14:59:00Z', last_updated_date: '2026-12-10T15:01:00Z',
    transactions: { payments: [{ id: 'PAY01JQ4S4KY8', amount: '200.00', status: 'created' }] }, ...o });
  reset({ 'POST /v1/orders': orden({ type_response: { qr_data: '00020101021243650016COM.MERCADOLIBRE' } }) });
  const qbase = { ...base, idCobro: 'cob_2', importe: 200, modo: 'qr', qr: { caja: 'CAJA1' } };
  c = await MP.crearCobro(cred, qbase);
  ok(c.idExterno === 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3' && c.qr.startsWith('0002') && c.cobro.estado === 'pendiente' && c.venceEn === '2026-12-10T15:15:00.000Z', 'QR dinámico: devuelve la orden, el QR para mostrar y el vencimiento');
  const bq = pedidos[0].body;
  ok(bq.type === 'qr' && bq.config.qr.external_pos_id === 'CAJA1' && bq.config.qr.mode === 'dynamic' && bq.total_amount === '200.00' && bq.external_reference === 'cob_2' && bq.expiration_time === 'PT15M' && pedidos[0].headers['X-Idempotency-Key'] === 'k-1', 'orden en la caja indicada, con referencia, vigencia y clave');
  await MP.crearCobro(cred, { ...qbase, qr: { caja: 'CAJA1', tipo: 'estatico' }, venceEn: '2026-12-10T15:05:00Z' });
  ok(pedidos[1].body.config.qr.mode === 'static' && pedidos[1].body.expiration_time === 'PT5M', 'QR estático (monto empujado al QR fijo de la caja)');
  await MP.crearCobro(cred, { ...qbase, qr: { caja: 'CAJA1', tipo: 'hibrido' } }); ok(pedidos[2].body.config.qr.mode === 'hybrid', 'QR híbrido');
  await espera(() => MP.crearCobro(cred, { ...qbase, qr: {} }), 'dato_invalido', 'QR sin caja');
  await espera(() => MP.crearCobro(cred, { ...qbase, qr: { caja: 'C', tipo: 'raro' } }), 'dato_invalido', 'tipo de QR inválido');
  await espera(() => MP.crearCobro(cred, { ...qbase, venceEn: '2026-12-11T15:00:00Z' }), 'dato_invalido', 'vencimiento de más de 120 minutos');
  reset({ 'POST /v1/orders': orden({ type: 'point', status: 'at_terminal' }) });
  c = await MP.crearCobro(cred, { ...qbase, modo: 'point', qr: undefined, point: { terminal: 'PAX_A910__SMARTPOS1234', imprimirTicket: true } });
  ok(c.cobro.estado === 'pendiente' && pedidos[0].body.config.point.terminal_id === 'PAX_A910__SMARTPOS1234' && pedidos[0].body.config.point.print_on_terminal === 'seller_ticket' && !pedidos[0].body.total_amount, 'Point: orden a la terminal');
  await espera(() => MP.crearCobro(cred, { ...qbase, modo: 'point', point: {} }), 'dato_invalido', 'Point sin terminal');
  await espera(() => MP.crearCobro(cred, { ...qbase, captura: 'diferida' }), 'operacion_no_soportada', 'QR no admite captura diferida');
  const tablaO = [['created', null, 'pendiente'], ['at_terminal', null, 'pendiente'], ['processing', null, 'pendiente'], ['action_required', 'waiting_capture', 'autorizado'], ['processed', 'accredited', 'aprobado'], ['processed', 'partially_refunded', 'reintegro_parcial'], ['failed', null, 'rechazado'], ['canceled', null, 'cancelado'], ['expired', null, 'cancelado'], ['refunded', null, 'reintegrado']];
  for (const [st, det, u] of tablaO) { reset({ ['GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3']: orden({ status: st, status_detail: det }) }); assert.strictEqual((await MP.consultarCobro(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3')).estado, u, `${st}/${det}`); }
  ok(true, 'traduce los estados de las órdenes (§4.2)');
  reset({ 'GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3': orden({ status: 'processed', status_detail: 'accredited', total_paid_amount: '200.00', transactions: { payments: [{ id: 'PAY01JQ4S4KY8', amount: '200.00', status: 'processed', payment_method: { id: 'debvisa', type: 'debit_card', installments: 1 } }] } }) });
  c = await MP.consultarCobro(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3');
  ok(c.estado === 'aprobado' && c.importeCapturado === 200 && c.medioPago.tipo === 'debito' && c.idPagoPasarela === 'PAY01JQ4S4KY8' && c.crudo.transactions.payments[0].id === 'PAY01JQ4S4KY8', 'orden pagada: medio de pago y el id del pago dentro de la orden');
  reset({ 'GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3': orden({ status: 'processed', transactions: { payments: [{ id: 'PAY01JQ4S4KY8' }] } }), 'POST /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3/refund': orden({ status: 'processed', status_detail: 'partially_refunded', transactions: { payments: [{ id: 'PAY01JQ4S4KY8' }], refunds: [{ id: 'REF1', amount: '50.00', status: 'processed' }] } }) });
  rutas['GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3'] = (() => { let i = 0; return () => responder(200, i++ ? orden({ status: 'processed', status_detail: 'partially_refunded', transactions: { payments: [{ id: 'PAY01JQ4S4KY8' }], refunds: [{ id: 'REF1', amount: '50.00', status: 'processed' }] } }) : orden({ status: 'processed', transactions: { payments: [{ id: 'PAY01JQ4S4KY8' }] } })); })();
  const ro = await MP.reintegrar(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', { importe: 50, claveIdempotencia: 'ro-1' });
  const pref = pedidos.find((x) => x.clave.endsWith('/refund'));
  ok(pref.body.transactions[0].id === 'PAY01JQ4S4KY8' && pref.body.transactions[0].amount === '50.00' && ro.idReintegro === 'REF1' && ro.cobro.estado === 'reintegro_parcial' && ro.cobro.importeReintegrado === 50, 'reintegro parcial de una orden, indicando su pago');
  await espera(() => MP.capturar(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', { claveIdempotencia: 'x' }), 'operacion_no_soportada', 'una orden no se captura');
  reset({ 'GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3': orden({ type: 'point', status: 'at_terminal' }), 'POST /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3/cancel': () => responder(202, {}) });
  c = await MP.cancelar(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', { claveIdempotencia: 'c-1' });
  ok(pedidos[1].headers['x-allow-cancelable-status'] === 'at_terminal' && c.estado === 'pendiente' && c.detalleOriginal === 'cancellation_requested', 'en la terminal: cancelación pedida, sigue pendiente hasta que se confirme');
  reset({ 'GET /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3': orden(), 'POST /v1/orders/ORD01JQ4S4KY8HWQ6NA5PXB65B3D3/cancel': orden({ status: 'canceled' }) });
  c = await MP.cancelar(cred, 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', { claveIdempotencia: 'c-2' });
  ok(c.estado === 'cancelado' && !pedidos[1].headers['x-allow-cancelable-status'], 'QR sin pagar: cancelada');
  ok(MP.normalizarWebhook({ body: { type: 'order', action: 'order.processed', id: 9, data: { id: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3' } } }).idExterno === 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3', 'aviso de orden → referencia a la orden');

  console.log('Sucursales, cajas y terminales');
  reset({ 'GET /users/me': { id: 77 }, 'GET /users/77/stores/search': { results: [{ id: 5, name: 'Centro', external_id: 'SUC1', location: { address_line: 'Mitre 100' } }], paging: { total: 1 } } });
  const sucs = await MP.listarSucursales(cred); ok(sucs[0].id === '5' && sucs[0].sucursal === 'SUC1' && sucs[0].direccion === 'Mitre 100', 'lista sucursales');
  reset({ 'POST /users/77/stores': { id: 6, name: 'Norte', external_id: 'SUC2' } });
  await espera(() => MP.crearSucursal({ ...cred, idCuenta: '77' }, { nombre: 'Norte', sucursal: 'SUC2' }), 'dato_invalido', 'crear sucursal sin dirección');
  const ns = await MP.crearSucursal({ ...cred, idCuenta: '77' }, { nombre: 'Norte', sucursal: 'SUC2', calle: 'Belgrano', numero: 200, ciudad: 'Salta', provincia: 'Salta', latitud: -24.78, longitud: -65.41 });
  ok(ns.id === '6' && pedidos[0].body.location.street_number === '200' && pedidos[0].body.location.latitude === -24.78, 'crea una sucursal con su dirección');
  reset({ 'GET /pos': { results: [{ id: 10, name: 'Caja 1', external_id: 'CAJA1', store_id: 5, qr: { image: 'https://qr/1.png' } }], paging: { total: 1 } }, 'POST /pos': { id: 11, name: 'Caja 2', external_id: 'CAJA2', store_id: 5 } });
  const cajas = await MP.listarCajas(cred); ok(cajas[0].caja === 'CAJA1' && cajas[0].qrImagen === 'https://qr/1.png', 'lista cajas con la imagen del QR fijo');
  await espera(() => MP.crearCaja(cred, { nombre: 'Caja 2', caja: 'caja 2!', sucursalId: '5' }), 'dato_invalido', 'external_id de caja inválido');
  ok((await MP.crearCaja(cred, { nombre: 'Caja 2', caja: 'CAJA2', sucursalId: '5' })).caja === 'CAJA2' && pedidos[1].body.store_id === 5, 'crea una caja');
  reset({ 'GET /terminals/v1/list': { data: { terminals: [{ id: 'PAX_A910__SMARTPOS1234', pos_id: 10, store_id: 5, external_pos_id: 'CAJA1', operating_mode: 'STANDALONE' }] }, paging: { total: 1 } }, 'PATCH /terminals/v1/setup': {} });
  const ts0 = await MP.listarTerminales(cred); ok(ts0[0].id === 'PAX_A910__SMARTPOS1234' && ts0[0].modo === 'autonomo' && ts0[0].caja === 'CAJA1', 'lista terminales');
  await MP.configurarTerminal(cred, 'PAX_A910__SMARTPOS1234', { modo: 'pdv' }); ok(pedidos[1].body.terminals[0].operating_mode === 'PDV', 'pasa la terminal a modo PDV');
  await espera(() => MP.configurarTerminal(cred, 'X', { modo: 'otro' }), 'dato_invalido', 'modo de terminal inválido');

  console.log('Tarjeta con token y captura en dos pasos');
  reset({ 'POST /v1/payments': pago({ id: 950, status: 'authorized', captured: false }) });
  c = await MP.crearCobro(cred, { ...base, modo: 'token', captura: 'diferida', token: 'tok_abc', cuotas: 3, pagador: { email: 'a@b.com', documento: { tipo: 'DNI', numero: 30111222 } } });
  ok(c.idExterno === '950' && c.cobro.estado === 'autorizado' && c.cobro.importeCapturado === 0 && c.cobro.vencimientoAutorizacion, 'autoriza sin capturar, con vencimiento de la autorización');
  const bt = pedidos[0].body; ok(bt.capture === false && bt.installments === 3 && bt.token === 'tok_abc' && bt.payer.identification.number === '30111222', 'manda token, cuotas y documento');
  ok(!/card_number|security_code|cvv/.test(JSON.stringify(bt)), 'no viaja ningún dato de tarjeta, solo el token');
  await espera(() => MP.crearCobro(cred, { ...base, modo: 'token', pagador: { email: 'a@b.com' } }), 'dato_invalido', 'tarjeta sin token');
  await espera(() => MP.crearCobro(cred, { ...base, modo: 'token', token: 't' }), 'dato_invalido', 'tarjeta sin email del pagador');
  reset({ 'PUT /v1/payments/950': pago({ id: 950, status: 'approved', transaction_amount: 1000 }) });
  c = await MP.capturar(cred, '950', { importe: 1000, claveIdempotencia: 'cap-1' });
  ok(c.estado === 'aprobado' && pedidos[0].body.capture === true && pedidos[0].body.transaction_amount === 1000 && pedidos[0].headers['X-Idempotency-Key'] === 'cap-1', 'captura parcial con su clave');
  reset({ 'PUT /v1/payments/950': pago({ id: 950, status: 'cancelled' }) });
  c = await MP.cancelar(cred, '950', { claveIdempotencia: 'can-1' });
  ok(c.estado === 'cancelado' && pedidos[0].body.status === 'cancelled', 'cancela una autorización');
  reset({ 'PUT /v1/payments/900': () => responder(400, { message: 'Invalid status for update', status: 400 }) });
  await espera(() => MP.cancelar(cred, '900', { claveIdempotencia: 'x' }), 'dato_invalido', 'la pasarela no deja cancelar algo aprobado');

  console.log('Reintegros');
  reset({ 'POST /v1/payments/900/refunds': { id: 11, amount: 500 }, 'GET /v1/payments/900': pago({ transaction_amount_refunded: 500 }) });
  const rr = await MP.reintegrar(cred, '900', { importe: 500, claveIdempotencia: 'r-1' });
  ok(rr.idReintegro === '11' && rr.importe === 500 && rr.cobro.estado === 'reintegro_parcial' && rr.cobro.importeReintegrado === 500, 'reintegro parcial');
  ok(pedidos[0].body.amount === 500 && pedidos[0].headers['X-Idempotency-Key'] === 'r-1', 'con el importe y la clave');
  reset({ 'POST /v1/payments/900/refunds': { id: 12, amount: 1500.5 }, 'GET /v1/payments/900': pago({ status: 'refunded', transaction_amount_refunded: 1500.5 }) });
  ok((await MP.reintegrar(cred, '900', { claveIdempotencia: 'r-2' })).cobro.estado === 'reintegrado' && Object.keys(pedidos[0].body).length === 0, 'reintegro total sin importe');
  reset({ 'POST /v1/payments/900/refunds': () => responder(400, { message: 'Invalid refund amount', cause: [{ code: 4040, description: 'amount exceeds' }] }) });
  const e400 = await espera(() => MP.reintegrar(cred, '900', { importe: 99999, claveIdempotencia: 'r-3' }), 'importe_invalido', 'reintegro mayor que lo disponible');
  ok(e400.detallePasarela.message === 'Invalid refund amount' && e400.campo === 'importe', 'conserva el detalle de la pasarela');
  await espera(() => MP.reintegrar(cred, '900', { importe: -1 }), 'importe_invalido', 'importe negativo, sin llamar a la pasarela');

  console.log('Pasarela caída');
  reset({ 'GET /v1/payments/1': () => responder(503, {}) });
  const e5 = await espera(() => MP.consultarCobro(cred, '1'), 'pasarela_no_disponible', 'HTTP 503');
  ok(e5.reintentable && e5.status === 502, 'reintentable, HTTP 502');
  reset({ 'GET /v1/payments/1': () => responder(429, {}) });
  ok((await espera(() => MP.consultarCobro(cred, '1'), 'limite_pasarela', 'HTTP 429')).status === 429, 'límite: 429');
  reset({ 'POST /v1/payments': () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } });
  const et = await espera(() => MP.crearCobro(cred, { ...base, modo: 'token', token: 't', pagador: { email: 'a@b.com' } }), 'pasarela_tiempo_agotado', 'sin respuesta → resultado incierto');
  ok(et.status === 504 && /incierto/.test(et.mensaje), 'HTTP 504 y lo dice');
  reset({ 'GET /v1/payments/1': () => { throw new Error('ECONNREFUSED'); } });
  await espera(() => MP.consultarCobro(cred, '1'), 'pasarela_no_disponible', 'error de red');

  console.log('Webhooks');
  const ts = Math.floor(AHORA.getTime() / 1000), firmar = (id, req, t = ts, s = 'secreto-wh') => `ts=${t},v1=${crypto.createHmac('sha256', s).update(`id:${id};request-id:${req};ts:${t};`).digest('hex')}`;
  const wh = (sig, id = '900') => ({ headers: { 'X-Signature': sig, 'x-request-id': 'r1' }, query: { 'data.id': id, type: 'payment' }, body: { type: 'payment', action: 'payment.updated', id: 555, data: { id } } });
  ok(MP.validarWebhook(cred, wh(firmar('900', 'r1'))).valido, 'firma válida');
  ok(!MP.validarWebhook(cred, wh(firmar('900', 'r1', ts, 'otra'))).valido, 'firma con otra clave: inválida');
  ok(!MP.validarWebhook(cred, wh(firmar('901', 'r1'))).valido, 'firma de otro recurso: inválida');
  ok(/vencida/.test(MP.validarWebhook(cred, wh(firmar('900', 'r1', ts - 3600))).motivo), 'firma vieja (reenvío): inválida, con motivo');
  ok(!MP.validarWebhook({ accessToken: 'x' }, wh(firmar('900', 'r1'))).valido, 'sin clave secreta cargada: inválida');
  process.env.MP_WEBHOOK_SECRET = 'secreto-app';
  ok(MP.validarWebhook({ accessToken: 'x', origen: 'oauth' }, wh(firmar('900', 'r1', ts, 'secreto-app'))).valido, 'cuenta conectada por OAuth: firma con la clave de la aplicación');
  ok(MP.validarWebhook(cred, wh(firmar('ord01abc', 'r1'), 'ORD01ABC')).valido, 'id alfanumérico firmado en minúsculas');
  const ev = MP.normalizarWebhook(wh('x'));
  ok(ev.tipoRecurso === 'pago' && ev.idExterno === '900' && ev.idEventoPasarela === '555' && !('estado' in ev), 'normaliza a una referencia, sin estado');
  ok(MP.normalizarWebhook({ query: { topic: 'payment', id: '77' } }).idExterno === '77', 'formato viejo (IPN) por query');
  ok(MP.normalizarWebhook({ query: { topic: 'merchant_order', id: '1' } }) === null && MP.normalizarWebhook({ body: { type: 'mp-connect', data: { id: 1 } } }) === null, 'merchant_order y mp-connect se ignoran');

  console.log('OAuth');
  const url = new URL(MP.oauth.urlAutorizacion('estado-firmado'));
  ok(url.searchParams.get('client_id') === 'cid' && url.searchParams.get('state') === 'estado-firmado' && url.searchParams.get('redirect_uri').endsWith('/oauth/regreso'), 'arma la URL de autorización');
  reset({ 'POST /oauth/token': { access_token: 'APP_USR-nuevo', refresh_token: 'TG-r', public_key: 'APP_USR-pk', user_id: 42, expires_in: 15552000, live_mode: true } });
  const k = await MP.oauth.canjearCodigo('COD');
  ok(k.accessToken === 'APP_USR-nuevo' && k.refreshToken === 'TG-r' && k.origen === 'oauth' && k.cuentaExterna === '42' && k.ambiente === 'produccion', 'canjea el código por credenciales');
  ok(pedidos[0].body.grant_type === 'authorization_code' && pedidos[0].body.client_secret === 'csec', 'usa las credenciales de la aplicación de la plataforma');
  ok(MP.oauth.necesitaRenovar({ origen: 'oauth', refreshToken: 'x', venceEn: new Date(AHORA.getTime() + 5 * 864e5) }) && !MP.oauth.necesitaRenovar({ origen: 'oauth', refreshToken: 'x', venceEn: new Date(AHORA.getTime() + 60 * 864e5) }), 'renueva cuando faltan menos de 10 días');
  reset({ 'POST /oauth/token': () => responder(400, { message: 'invalid_grant', access_token: 'APP_USR-filtrado' }) });
  await espera(() => MP.oauth.renovar('TG-viejo'), 'credenciales_invalidas', 'refresh rechazado');
  ok(!registros.join().includes('APP_USR-filtrado'), 'el log no copia el cuerpo de la respuesta de OAuth');
  const sinApp = crear({ http, reloj: () => AHORA, log, config: { clientId: 'cid' } });
  delete process.env.MP_CLIENT_SECRET;
  ok(!sinApp.oauth.disponible(), 'sin Client Secret la conexión con un clic no está disponible');
  await espera(async () => sinApp.oauth.urlAutorizacion('s'), 'operacion_no_soportada', 'y lo dice con un error claro');

  console.log('Conciliación');
  const pg = (id, o = {}) => ({ idExterno: String(900 + id), referencia: `c${id}`, estado: 'aprobado', importe: 100, crudo: {}, ...o });
  const cb = (id, o = {}) => ({ id: `c${id}`, idExterno: null, estado: 'aprobado', importe: 100, ...o });
  const it = clasificar({ pagos: [pg(1), pg(2, { importe: 90 }), pg(3, { estado: 'reintegrado' }), pg(4), pg(5, { referencia: 'POTS3_x' }), pg(7, { idExterno: '1', estado: 'rechazado' }), pg(7)], cobros: [cb(1), cb(2), cb(3), cb(6), cb(7)] });
  const t = (ref) => it.find((x) => x.referencia === ref);
  ok(t('c1').tipo === 'ok', 'coincide por referencia');
  ok(t('c2').tipo === 'diferencia' && /importe/.test(t('c2').motivo), 'importe distinto: diferencia');
  ok(t('c3').tipo === 'diferencia' && t('c3').estadoCorrecto === 'reintegrado', 'reintegrado en MP y aprobado en el sistema: diferencia con el estado correcto');
  ok(t('c4').tipo === 'solo_pasarela' && !t('POTS3_x'), 'pago sin cobro: solo en la pasarela; las reservas de la cuenta se ignoran');
  ok(t('c6').tipo === 'solo_sistema', 'cobro aprobado que MP no informa: solo en el sistema');
  ok(it.filter((x) => x.cobroId === 'c7').length === 1 && t('c7').tipo === 'ok', 'un intento rechazado y otro aprobado del mismo cobro: se compara el mejor');
  const rs = resumir(it); ok(rs.conciliados === 2 && rs.diferencias === 2 && rs.soloPasarela === 1 && rs.soloSistema === 1, 'resumen');

  console.log('Saneamiento');
  const sn = sanear({ access_token: 'APP_USR-x', datos: { nota: 'tarjeta 4509953566233704' }, id: 123 });
  ok(sn.access_token === '***' && !JSON.stringify(sn).includes('4509953566233704') && sn.id === 123, 'oculta tokens y números de tarjeta');
  console.log('\n' + n + ' verificaciones OK');
})().catch((e) => { console.error('✗', e); process.exit(1); });
