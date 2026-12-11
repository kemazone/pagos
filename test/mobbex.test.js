// Adaptador de Mobbex (docs/INTERFAZ-PASARELAS.md §3): cobros (checkout, QR dinámico, terminal), consulta, captura, reintegro,
// cancelación, errores, webhooks sin firma y conexión con Dev Connect, con el HTTP simulado (sin red).
// Al final, el recorrido completo por la API: Dev Connect desde el panel, carga manual y webhook entrante.
const assert = require('assert');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const registro = require('../src/pasarelas/registro');
const crear = require('../src/pasarelas/mobbex');
const { estadoMobbex } = require('../src/pasarelas/mobbex/estados');
const { descifrar } = require('../src/seguridad/secretos');

// HTTP simulado: rutas «MÉTODO /ruta» → respuesta; guarda cada pedido
let pedidos = [], rutas = {}, registros = [];
const responder = (status, json) => ({ ok: status < 400, status, text: async () => JSON.stringify(json), json: async () => json });
const http = async (url, o) => {
  const u = new URL(url), clave = `${o.method} ${u.pathname}`;
  pedidos.push({ url, u, clave, headers: o.headers, body: o.body ? JSON.parse(o.body) : undefined });
  const r = rutas[clave]; if (!r) throw new Error('ruta no simulada: ' + clave);
  return typeof r === 'function' ? r(u, o) : responder(200, r);
};
let AHORA = new Date('2026-12-11T15:00:00Z');
const log = { error: (m) => registros.push(m), warn: (m) => registros.push(m), info() {} };
const CONFIG = { apiKey: 'app-key-orquestador-123', redirectUri: 'https://pagos.test/api/v1/pasarelas/mobbex/oauth/regreso' };
const MB = crear({ http, reloj: () => AHORA, log, config: CONFIG });
const cred = { accessToken: 'tok-comercio-1234567890', ambiente: 'prueba' };
const reset = (r) => { pedidos = []; rutas = r; registros = []; };
const espera = async (f, codigo, m) => { try { await f(); assert.fail('no falló: ' + m); } catch (e) { assert.ok(e.codigo, e.stack); ok(e.codigo === codigo, `${m} (${e.codigo})`); return e; } };
// Operación como la devuelve GET /p/operations/{id}
const op = (o = {}, extra = {}) => ({ result: true, data: { transaction: { payment: { id: 'zP5_3fqSt', reference: 'cob_1', total: 1500.5, currency: { code: 'ARS' }, status: { code: '200', text: 'Aprobado' },
  source: { name: 'Visa', type: 'card', reference: 'visa', number: '450799******0010', installment: { count: 3 } }, created: '2026-12-09T14:00:00.000Z', updated: '2026-12-09T14:01:00.000Z', operation: { type: 'payment.v2' }, ...o } }, ...extra } });

correr(async () => {
  console.log('Contrato');
  registro.limpiar(); registro.registrar(MB);
  ok(registro.obtener('mobbex') === MB, 'cumple el contrato y se registra');
  const cap = registro.listar()[0].capacidades;
  ok(cap.modos.join() === 'checkout,qr,point' && !cap.modos.includes('token'), 'modos: checkout, QR y Point; sin tarjeta tokenizada (exige PCI)');
  ok(cap.dispositivos.qr && cap.dispositivos.point && !cap.dispositivos.gestion && !cap.webhookFirmado && cap.captura.venceEnDias === 15 && !cap.reintegro.mismoDiaParcial, 'capacidades del diseño (§3.2)');
  ok(cap.conexionConUnClic && !crear({ http, config: {} }).capacidades().conexionConUnClic, 'conexión con un clic solo si la instalación configuró Dev Connect');
  ok(registro.listar()[0].campos.map((c) => c.campo).join() === 'accessToken,apiKey', 'el panel pide solo access token y API key opcional (sin los datos internos)');

  console.log('Estados (tabla 4.2)');
  const tabla = { 0: 'pendiente', 1: 'pendiente', 2: 'pendiente', 100: 'pendiente', 210: 'pendiente', 800: 'pendiente', 3: 'autorizado', 4: 'aprobado', 200: 'aprobado', 201: 'aprobado', 299: 'aprobado', 300: 'aprobado', 303: 'aprobado',
    400: 'rechazado', 403: 'rechazado', 410: 'rechazado', 419: 'rechazado', 500: 'rechazado', 604: 'rechazado', 610: 'rechazado', 401: 'cancelado', 402: 'cancelado', 601: 'cancelado', 602: 'reintegrado', 605: 'reintegro_parcial' };
  ok(Object.entries(tabla).every(([c, u]) => estadoMobbex(c).estado === u), `traduce los ${Object.keys(tabla).length} códigos de la tabla`);
  ok(estadoMobbex('401').motivo === 'vencido' && estadoMobbex('601').anulacion && estadoMobbex('600').mantener && estadoMobbex('603').mantener, 'vencido con motivo, 601 como anulación, 600 y 603 mantienen el estado');
  ok(estadoMobbex('200', { importe: 100, reintegrado: 30 }).estado === 'reintegro_parcial', 'aprobado con parte devuelta → reintegro_parcial');
  const raro = estadoMobbex('777'); ok(raro.estado === 'pendiente' && raro.desconocido, 'un código desconocido no rompe: pendiente y marcado');

  console.log('Credenciales');
  ok(MB.validarCredenciales({ accessToken: 'tok-comercio-1234567890' }).valido, 'con la aplicación del orquestador alcanza el access token');
  ok(!MB.validarCredenciales({}).valido && MB.validarCredenciales({}).errores[0].campo === 'accessToken', 'sin access token: inválido');
  const sinApp = crear({ http, config: {} }).validarCredenciales({ accessToken: 'tok-comercio-1234567890' });
  ok(!sinApp.valido && sinApp.errores[0].campo === 'apiKey' && /propia aplicación/.test(sinApp.errores[0].mensaje), 'sin aplicación del orquestador pide la API key propia');
  reset({ 'GET /p/entity/operations': { result: true, data: { docs: [] } } });
  const pr = await MB.probarCredenciales({ ...cred, cuit: '30712345678', nombreComercio: 'Comercio SA' });
  ok(pr.ok && pr.cuenta.idCuenta === '30712345678' && pr.cuenta.nombre === 'Comercio SA', 'probarCredenciales devuelve la cuenta que entregó Dev Connect');
  ok(pedidos[0].headers['x-api-key'] === CONFIG.apiKey && pedidos[0].headers['x-access-token'] === cred.accessToken, 'usa la API key de la aplicación y el token del comercio');
  await MB.probarCredenciales({ ...cred, apiKey: 'key-propia-1234567890' });
  ok(pedidos[1].headers['x-api-key'] === 'key-propia-1234567890', 'si el suscriptor cargó su API key, se usa esa');
  reset({ 'GET /p/entity/operations': () => responder(401, { result: false, code: 'UNAUTHORIZED', error: 'invalid access token' }) });
  const e401 = await espera(() => MB.probarCredenciales(cred), 'credenciales_invalidas', 'token rechazado → credenciales_invalidas');
  ok(e401.status === 422 && e401.campo === 'accessToken' && e401.pasarela === 'mobbex', 'HTTP 422, con el campo y la pasarela');
  ok(!JSON.stringify(e401).includes(cred.accessToken) && !registros.join().includes(cred.accessToken) && !registros.join().includes(CONFIG.apiKey), 'ni el error ni el log llevan los tokens');
  reset({ 'GET /p/entity/operations': { result: false, code: 'INVALID_ACCESS_TOKEN', error: 'Token inválido' } });
  await espera(() => MB.probarCredenciales(cred), 'credenciales_invalidas', 'HTTP 200 con result: false también es error');
  await espera(() => MB.probarCredenciales({}), 'credenciales_invalidas', 'sin token no llama a la pasarela');

  console.log('Cobro con checkout');
  reset({ 'POST /p/checkout': { result: true, data: { id: 'CHK-1', url: 'https://mobbex.com/p/checkout/v2/CHK-1', total: 1500.5, currency: 'ARS' } } });
  const pagador = { email: 'ana@ejemplo.com', nombre: 'Ana Pérez', documento: { tipo: 'DNI', numero: '30.123.456' } };
  const base = { idCobro: 'cob_1', claveIdempotencia: 'k-1', modo: 'checkout', captura: 'inmediata', importe: 1500.5, moneda: 'ARS', descripcion: 'Pedido 1', pagador, urlWebhook: 'https://pagos.test/api/v1/webhooks/mobbex/tok', ambiente: 'prueba' };
  let c = await MB.crearCobro(cred, base);
  ok(c.idCheckout === 'CHK-1' && c.urlPago.endsWith('CHK-1') && !c.idExterno && c.venceEn === '2026-12-11T16:00:00.000Z', 'crea el checkout y devuelve el link (vence a los 60 minutos por defecto)');
  const b0 = pedidos[0].body;
  ok(b0.reference === 'cob_1' && b0.total === 1500.5 && b0.currency === 'ARS' && b0.webhook.endsWith('/tok') && b0.test === true && b0.intent === 'payment.v2', 'referencia = id del cobro, importe decimal, webhook, modo prueba y pago en un paso');
  ok(b0.customer.email === 'ana@ejemplo.com' && b0.customer.name === 'Ana Pérez' && b0.customer.identification === '30123456', 'cliente con email, nombre y documento (solo dígitos)');
  ok(!('Idempotency-Key' in pedidos[0].headers) && !('X-Idempotency-Key' in pedidos[0].headers), 'Mobbex no tiene clave de idempotencia: no se inventa un encabezado');
  await MB.crearCobro(cred, { ...base, captura: 'diferida', ambiente: 'produccion', items: [{ titulo: 'A', cantidad: 2, precioUnitario: 10 }], urlRetorno: { exito: 'https://tienda/ok' }, venceEn: '2026-12-11T15:30:00Z' });
  const b1 = pedidos[1].body;
  ok(b1.intent === 'payment.2-step' && b1.test === false && b1.items[0].total === 20 && b1.return_url === 'https://tienda/ok' && b1.timeout === 30, 'dos pasos, producción, ítems, URL de retorno y vencimiento en minutos');
  await espera(() => MB.crearCobro(cred, { ...base, pagador: { email: 'a@b.c', nombre: 'A' } }), 'dato_invalido', 'checkout sin documento del pagador');
  await espera(() => MB.crearCobro(cred, { ...base, pagador: undefined }), 'dato_invalido', 'sin pagador');
  await espera(() => MB.crearCobro(cred, { ...base, importe: 0 }), 'importe_invalido', 'importe cero');
  await espera(() => MB.crearCobro(cred, { ...base, moneda: 'USD' }), 'operacion_no_soportada', 'moneda no habilitada');
  const et = await espera(() => MB.crearCobro(cred, { ...base, modo: 'token', token: 'x' }), 'operacion_no_soportada', 'tarjeta tokenizada: no (PCI)');
  ok(/checkout/.test(et.mensaje), 'el mensaje dice que use el checkout');

  console.log('Cobro con QR dinámico');
  reset({ 'POST /p/payment_code': { result: true, data: { id: 'QR-9', text: '00020101021243650016COM.MERCADOLIBRE...6304ABCD' } } });
  c = await MB.crearCobro(cred, { ...base, modo: 'qr', idCobro: 'cob_2' });
  ok(c.idCheckout === 'QR-9' && c.qr.startsWith('000201') && c.venceEn === '2026-12-11T15:10:00.000Z', 'devuelve el texto del QR y vence a los 10 minutos');
  ok(pedidos[0].body.sourceReference === 'arg.qr.prisma' && pedidos[0].body.total === '1500.50' && pedidos[0].body.reference === 'cob_2', 'QR interoperable, importe XXX.xx y referencia');
  await espera(() => MB.crearCobro(cred, { ...base, modo: 'qr', qr: { tipo: 'estatico' } }), 'operacion_no_soportada', 'QR estático por API: no');

  console.log('Cobro en terminal (POS)');
  reset({ 'POST /p/pos/ING%3A12345/operation': { result: true, data: { intent: { type: 'payment.v2', token: 'INT-1' }, test: true } } });
  c = await MB.crearCobro(cred, { ...base, modo: 'point', idCobro: 'cob_3', point: { terminal: 'ING:12345' }, pagador: { email: 'a@b.c', nombre: 'Ana' } });
  ok(c.idExterno === 'pos:ING%3A12345:cob_3' && c.cobro.estado === 'pendiente' && c.venceEn === '2026-12-11T15:15:00.000Z', 'envía a la terminal: id provisorio con terminal y referencia, pendiente, 15 minutos');
  ok(pedidos[0].body.timeout === 15 && pedidos[0].body.customer.name === 'Ana' && !pedidos[0].body.customer.identification, 'terminal: timeout y cliente sin documento obligatorio');
  await espera(() => MB.crearCobro(cred, { ...base, modo: 'point' }), 'dato_invalido', 'sin terminal');
  // mientras la operación no aparece, sigue pendiente; cuando aparece, es esa
  reset({ 'GET /p/entity/operations': { result: true, data: { docs: [] } } });
  c = await MB.consultarCobro(cred, 'pos:ING%3A12345:cob_3');
  ok(c.estado === 'pendiente' && c.idExterno === 'pos:ING%3A12345:cob_3' && pedidos[0].u.searchParams.get('reference') === 'cob_3', 'consulta por referencia: todavía sin operación');
  reset({ 'GET /p/entity/operations': { result: true, data: { docs: [{ uid: 'OPX', status: '200', total: 1500.5, reference: 'cob_3', currency: 'ARS', sourceName: 'Visa Débito', created: '2026-12-11T15:02:00Z' }] } } });
  c = await MB.consultarCobro(cred, 'pos:ING%3A12345:cob_3');
  ok(c.idExterno === 'OPX' && c.estado === 'aprobado' && c.medioPago.marca === 'Visa Débito', 'cuando la terminal cobró, devuelve la operación real (fila del listado)');
  // cancelar en la terminal
  reset({ 'GET /p/entity/operations': { result: true, data: { docs: [] } }, 'DELETE /p/pos/ING%3A12345/operation': { result: true } });
  c = await MB.cancelar(cred, 'pos:ING%3A12345:cob_3', { claveIdempotencia: 'k-c' });
  ok(c.estado === 'cancelado' && pedidos.some((p) => p.clave === 'DELETE /p/pos/ING%3A12345/operation'), 'cancela lo que está en curso en la terminal');

  console.log('Consulta y búsqueda');
  reset({ 'GET /p/operations/zP5_3fqSt': op() });
  c = await MB.consultarCobro(cred, 'zP5_3fqSt');
  ok(c.idExterno === 'zP5_3fqSt' && c.referencia === 'cob_1' && c.estado === 'aprobado' && c.estadoOriginal === '200' && c.detalleOriginal === 'Aprobado' && c.importe === 1500.5 && c.moneda === 'ARS', 'normaliza la operación y conserva el código original');
  ok(c.medioPago.tipo === 'credito' && c.medioPago.ultimos4 === '0010' && c.medioPago.cuotas === 3 && c.fechaCreacion === '2026-12-09T14:00:00.000Z', 'medio de pago con marca, últimos 4 y cuotas; fechas ISO');
  ok(!JSON.stringify({ ...c, crudo: null }).includes('450799'), 'el cobro normalizado no lleva el número enmascarado de la tarjeta');
  await espera(() => MB.consultarCobro(cred, '../x'), 'dato_invalido', 'id inválido');
  reset({ 'GET /p/operations/nope1': () => responder(404, { result: false, code: 'NOT_FOUND' }) });
  await espera(() => MB.consultarCobro(cred, 'nope1'), 'cobro_no_encontrado', 'operación inexistente');
  reset({ 'GET /p/entity/operations': { result: true, data: { docs: [{ uid: 'A1', status: '400', total: 10, reference: 'cob_1', created: '2026-12-11T14:00:00Z' }, { uid: 'A2', status: '200', total: 10, reference: 'cob_1', created: '2026-12-11T14:05:00Z' }, { uid: 'B1', status: '200', total: 10, reference: 'cob_10' }] } } });
  const intentos = await MB.buscarPorReferencia(cred, 'cob_1');
  ok(intentos.length === 2 && MB.mejorIntento(intentos).idExterno === 'A2', 'varios intentos: solo los de la referencia, el mejor es el aprobado');

  console.log('Errores');
  reset({ 'GET /p/operations/zz1': () => responder(503, {}) });
  const e5 = await espera(() => MB.consultarCobro(cred, 'zz1'), 'pasarela_no_disponible', '5xx'); ok(e5.reintentable, 'reintentable');
  reset({ 'GET /p/operations/zz1': () => responder(429, {}) }); await espera(() => MB.consultarCobro(cred, 'zz1'), 'limite_pasarela', '429');
  const lenta = crear({ http: async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }, config: CONFIG, log });
  await espera(() => lenta.consultarCobro(cred, 'zz1'), 'pasarela_tiempo_agotado', 'tiempo agotado: incierto');
  const caida = crear({ http: async () => { throw new Error('ECONNREFUSED'); }, config: CONFIG, log });
  await espera(() => caida.consultarCobro(cred, 'zz1'), 'pasarela_no_disponible', 'sin conexión');

  console.log('Captura (dos pasos)');
  const autorizada = op({ status: { code: '3', text: 'Autorizado' }, created: '2026-12-10T12:00:00Z' });
  reset({ 'GET /p/operations/zP5_3fqSt': autorizada, 'POST /p/operations/zP5_3fqSt/capture': { result: true, status_message: 'El cupón fue capturado correctamente' } });
  c = await MB.capturar(cred, 'zP5_3fqSt', { importe: 1000, claveIdempotencia: 'k-cap' });
  ok(pedidos[1].body.total === 1000 && pedidos.length === 3, 'captura parcial con total y vuelve a consultar');
  ok(MB.consultarCobro && (await MB.consultarCobro(cred, 'zP5_3fqSt')).vencimientoAutorizacion === '2026-12-25T12:00:00.000Z', 'la autorización vence a los 15 días corridos');
  await espera(() => MB.capturar(cred, 'zP5_3fqSt', { importe: 2000 }), 'importe_invalido', 'no captura más de lo autorizado');
  AHORA = new Date('2026-12-26T12:00:00Z');
  await espera(() => MB.capturar(cred, 'zP5_3fqSt', {}), 'estado_no_permite_operacion', 'autorización vencida');
  AHORA = new Date('2026-12-11T15:00:00Z');
  reset({ 'GET /p/operations/zP5_3fqSt': op() });
  await espera(() => MB.capturar(cred, 'zP5_3fqSt', {}), 'estado_no_permite_operacion', 'no captura un cobro aprobado');

  console.log('Cancelación');
  reset({ 'GET /p/operations/zP5_3fqSt': autorizada, 'GET /p/operations/zP5_3fqSt/refund': () => { rutas['GET /p/operations/zP5_3fqSt'] = op({ status: { code: '601', text: 'Cancelado' } }); return responder(200, { result: true, status_message: 'Aprobado' }); } });
  c = await MB.cancelar(cred, 'zP5_3fqSt', { claveIdempotencia: 'k-x' });
  ok(c.estado === 'cancelado' && c.anulacion, 'liberar una autorización = anulación (601 → cancelado)');
  reset({ 'GET /p/operations/zP5_3fqSt': op({ status: { code: '2', text: 'En espera' } }) });
  await espera(() => MB.cancelar(cred, 'zP5_3fqSt', {}), 'estado_no_permite_operacion', 'un pago pendiente no se anula');
  reset({ 'GET /p/operations/zP5_3fqSt': op() });
  const ea = await espera(() => MB.cancelar(cred, 'zP5_3fqSt', {}), 'estado_no_permite_operacion', 'un cobro aprobado no se cancela');
  ok(/reintegro/.test(ea.mensaje), 'el mensaje dice que use el reintegro');

  console.log('Reintegros');
  reset({ 'GET /p/operations/zP5_3fqSt': op(), 'POST /p/operations/zP5_3fqSt/refund': () => { rutas['GET /p/operations/zP5_3fqSt'] = op({ status: { code: '605', text: 'Devuelto parcialmente' } }, { childs: [{ uid: 'CHD-1', operation: 'payment.refund', total: 500, status: '602' }] }); return responder(200, { result: true }); } });
  let ri = await MB.reintegrar(cred, 'zP5_3fqSt', { importe: 500, claveIdempotencia: 'k-r1' });
  ok(pedidos[1].body.total === 500 && ri.importe === 500 && ri.cobro.estado === 'reintegro_parcial' && ri.cobro.importeReintegrado === 500, 'parcial (otro día): POST con total; queda reintegro_parcial con lo devuelto');
  reset({ 'GET /p/operations/zP5_3fqSt': op({ status: { code: '200' } }, { childs: [{ operation: 'payment.refund', total: 500 }] }), 'POST /p/operations/zP5_3fqSt/refund': { result: true } });
  ri = await MB.reintegrar(cred, 'zP5_3fqSt', {});
  ok(pedidos[1].clave === 'POST /p/operations/zP5_3fqSt/refund' && pedidos[1].body.total === 1000.5 && ri.importe === 1000.5, 'el resto de un cobro con reintegro parcial: lo disponible');
  await espera(() => MB.reintegrar(cred, 'zP5_3fqSt', { importe: 2000 }), 'importe_invalido', 'no reintegra más de lo disponible');
  reset({ 'GET /p/operations/zP5_3fqSt': op({ created: '2026-12-11T13:00:00Z' }), 'GET /p/operations/zP5_3fqSt/refund': () => { rutas['GET /p/operations/zP5_3fqSt'] = op({ status: { code: '601' } }); return responder(200, { result: true }); } });
  const em = await espera(() => MB.reintegrar(cred, 'zP5_3fqSt', { importe: 100 }), 'estado_no_permite_operacion', 'parcial el mismo día: no');
  ok(/mismo día/.test(em.mensaje) && pedidos.length === 1, 'lo dice y no llama a Mobbex');
  ri = await MB.reintegrar(cred, 'zP5_3fqSt', {});
  ok(pedidos.some((p) => p.clave === 'GET /p/operations/zP5_3fqSt/refund') && ri.cobro.estado === 'reintegrado' && ri.cobro.importeReintegrado === 1500.5, 'total el mismo día: anulación (601) de un cobro aprobado → reintegrado');
  reset({ 'GET /p/operations/zP5_3fqSt': op({ source: { name: 'QR Interoperable', type: 'wallet', reference: 'arg.qr.prisma' } }) });
  await espera(() => MB.reintegrar(cred, 'zP5_3fqSt', {}), 'operacion_no_soportada', 'pago con QR interoperable: sin reintegro por API');
  reset({ 'GET /p/operations/zP5_3fqSt': op({ status: { code: '400' } }) });
  await espera(() => MB.reintegrar(cred, 'zP5_3fqSt', {}), 'estado_no_permite_operacion', 'no reintegra un rechazado');
  reset({ 'GET /p/operations/zP5_3fqSt': op(), 'POST /p/operations/zP5_3fqSt/refund': { result: false, code: 'POS:POS_ACTION_REQUIRED', error: 'Requiere terminal' } });
  await espera(() => MB.reintegrar(cred, 'zP5_3fqSt', { importe: 10 }), 'estado_no_permite_operacion', 'pago presencial que exige la terminal');

  console.log('Webhooks');
  const aviso = { type: 'checkout', data: { result: true, payment: { id: 'zP5_3fqSt', reference: 'cob_1', total: 1500.5, status: { code: '200', text: 'Aprobado' }, updated: '2026-12-11T15:01:00Z' }, entity: { name: 'Comercio', uid: 'E1' } } };
  let w = MB.normalizarWebhook({ body: aviso });
  ok(w.tipoRecurso === 'pago' && w.idExterno === 'zP5_3fqSt' && w.referencia === 'cob_1' && w.pistaEstado === '200' && w.idEventoPasarela === 'zP5_3fqSt:200:2026-12-11T15:01:00Z', 'checkout: id, referencia, pista e id de evento para descartar duplicados');
  w = MB.normalizarWebhook({ body: { type: 'pos', data: { payment: { id: 'OPX', reference: 'cob_3', status: { code: '200' } }, pos: { terminal: { reference: 'ING:12345' } } } } });
  ok(w.idExterno === 'OPX' && w.referencia === 'cob_3', 'pos: también es un pago');
  ok(MB.normalizarWebhook({ body: { type: 'checkout', data: JSON.stringify(aviso.data) } }).idExterno === 'zP5_3fqSt', 'acepta el cuerpo como formulario (data en texto)');
  ok(MB.normalizarWebhook({ body: { type: 'subscription:execution', data: {} } }) === null && MB.normalizarWebhook({ body: {} }) === null, 'suscripciones y avisos vacíos: se ignoran');
  ok(MB.validarWebhook(cred, { body: aviso }).valido && !MB.validarWebhook(null, {}).valido, 'sin firma: vale con la credencial del token de la URL');

  console.log('Dev Connect');
  reset({ 'POST /p/developer/connect': { result: true, data: { id: 'CON-1', url: 'https://mobbex.com/p/developer/connect/CON-1' } } });
  const url = await MB.oauth.urlAutorizacion('ST-1');
  const ret = new URL(pedidos[0].body.return_url);
  ok(url.endsWith('CON-1') && ret.searchParams.get('state') === 'ST-1' && ret.pathname.endsWith('/mobbex/oauth/regreso') && !pedidos[0].headers['x-access-token'] && pedidos[0].headers['x-api-key'] === CONFIG.apiKey, 'pide la conexión con la API key de la aplicación y vuelve con el state');
  await espera(() => MB.oauth.canjearCodigo(undefined, { query: { connectStatus: 'cancelled' }, state: 'ST-1' }), 'credenciales_invalidas', 'el comercio canceló');
  rutas['GET /p/developer/connect/CON-1/credentials'] = { result: true, data: { connectId: 'CON-1', access_token: 'tok-nuevo-0987654321', entity: { name: 'Comercio SA', tax_id: '30712345678' } } };
  const k = await MB.oauth.canjearCodigo(undefined, { query: { connectStatus: 'done', state: 'ST-1' }, state: 'ST-1' });
  ok(k.accessToken === 'tok-nuevo-0987654321' && k.cuit === '30712345678' && k.nombreCuenta === 'Comercio SA' && k.origen === 'dev_connect', 'canjea: access token y datos del comercio');
  await espera(() => MB.oauth.canjearCodigo(undefined, { query: { connectStatus: 'done' }, state: 'ST-1' }), 'dato_invalido', 'la misma conexión no se canjea dos veces');
  await espera(() => crear({ http, config: {} }).oauth.urlAutorizacion('x'), 'operacion_no_soportada', 'sin MOBBEX_API_KEY ni dirección de regreso: no se ofrece');

  console.log('Por la API: Dev Connect, carga manual y webhook');
  process.env.URL_PUBLICA = 'https://pagos.test';
  const { crearApp } = require('../src/app');
  const { alRecibir } = require('../src/routes/webhooks');
  const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
  await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' });
  const { pedir, cerrar } = await servidor(crearApp());
  const ana = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).json.token;
  reset({ 'POST /p/developer/connect': { result: true, data: { id: 'CON-2', url: 'https://mobbex.com/p/developer/connect/CON-2' } } });
  const ini = await pedir('POST', '/pasarelas/mobbex/oauth?ambiente=prueba', { token: ana });
  const state = new URL(pedidos[0].body.return_url).searchParams.get('state');
  ok(ini.status === 200 && ini.json.url.endsWith('CON-2') && state, 'POST /pasarelas/mobbex/oauth devuelve la URL de Mobbex');
  rutas = { 'GET /p/developer/connect/CON-2/credentials': { result: true, data: { access_token: 'tok-api-1234567890', entity: { name: 'Comercio SA', tax_id: '30712345678' } } }, 'GET /p/entity/operations': { result: true, data: { docs: [] } } };
  const reg = await pedir('GET', `/pasarelas/mobbex/oauth/regreso?state=${encodeURIComponent(state)}&connectStatus=done`, { encabezados: { accept: 'text/html' } });
  ok(reg.status === 200 && /conectada/.test(reg.texto), 'el regreso guarda y prueba la conexión');
  let v = await pedir('GET', '/pasarelas/mobbex/credenciales?ambiente=prueba', { token: ana });
  ok(v.json.origen === 'dev_connect' && v.json.cuenta.idCuenta === '30712345678' && v.json.cuenta.nombre === 'Comercio SA' && v.json.campos.accessToken !== 'tok-api-1234567890' && !('cuit' in v.json.campos), 'credencial por Dev Connect: con la cuenta, token enmascarado, sin datos internos');
  const fila = await tenant.sistema(() => E.CredencialPasarela.findOne({ where: { pasarela: 'mobbex' } }));
  ok(!fila.datosCifrados.includes('tok-api') && JSON.parse(descifrar(fila.datosCifrados)).cuit === '30712345678', 'guardada cifrada');
  const man = await pedir('PUT', '/pasarelas/mobbex/credenciales?ambiente=prueba', { token: ana, cuerpo: { accessToken: 'tok-manual-1234567890' } });
  ok(man.status === 200 && man.json.origen === 'manual' && !JSON.parse(descifrar(fila.datosCifrados)).cuit, 'un token cargado a mano reemplaza la conexión y borra los datos del comercio anterior');
  // webhook entrante: sin firma, con el token de la URL; puede llegar como formulario
  const recibidos = []; alRecibir((x) => recibidos.push(x));
  const ruta = new URL(v.json.urlWebhook).pathname.replace('/api/v1', '');
  let rw = await pedir('POST', ruta, { cuerpo: aviso });
  ok(rw.status === 200, 'aviso de Mobbex aceptado sin firma (token de la URL)');
  const form = new URLSearchParams({ type: 'checkout', 'data[payment][id]': 'OPF', 'data[payment][reference]': 'cob_9', 'data[payment][status][code]': '200' }).toString();
  rw = await pedir('POST', ruta, { crudo: form, encabezados: { 'content-type': 'application/x-www-form-urlencoded' } });
  await new Promise((r) => setTimeout(r, 30));
  ok(rw.status === 200 && recibidos.length === 2 && recibidos[0].aviso.idExterno === 'zP5_3fqSt' && recibidos[1].aviso.idExterno === 'OPF' && recibidos[1].pasarela === 'mobbex', 'llega al servicio de cobros, también como formulario');
  esError(await pedir('POST', '/webhooks/mobbex/token-que-no-existe-0000000000000', { cuerpo: aviso }), 404, 'webhook_inexistente', 'token inexistente: 404');
  await cerrar();
});
