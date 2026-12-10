// Adaptador de Mercado Pago (interfaz común: docs/INTERFAZ-PASARELAS.md).
// Base: src/mercadopago de gestión de bienes (cliente, órdenes QR y Point, Checkout Pro, pagos, firma de webhooks), sin estado propio:
// recibe las credenciales del suscriptor ya descifradas como primer argumento y devuelve cobros normalizados.
//
// Formas de cobro (pedido.metodo):
//   link   Checkout Pro: preferencia con link de pago (predeterminado)
//   qr     Orden QR dinámica en una caja del suscriptor (pedido.qr.cajaExterna = external_pos_id)
//   point  Orden a una terminal Point (pedido.point.terminalId)
//   token  Checkout API: token de tarjeta generado en el navegador por Mercado Pago (Bricks / MercadoPago.js). Admite captura en dos pasos.
// idExterno lleva el tipo de recurso adelante para saber cómo consultarlo: preferencia:<id>, orden:<id>, pago:<id>.
const { llamar } = require('./cliente');
const { err } = require('./errores');
const { estadoPago, estadoOrden, redondeo } = require('./estados');
const { validarFirma } = require('./firma');
const oauth = require('./oauth');

const ID = 'mercadopago';
const monto = (n) => Number(n).toFixed(2);
const fecha = (f) => (f ? new Date(f).toISOString() : null);
const texto = (t, max) => String(t || 'Cobro').slice(0, max);
const separar = (idExterno) => {
  const m = /^(preferencia|orden|pago):(.+)$/.exec(String(idExterno || ''));
  if (!m) throw err('dato_invalido', 'El identificador de Mercado Pago no es válido: debe empezar con preferencia:, orden: o pago:.', { status: 400, campo: 'idExterno' });
  return { tipo: m[1], id: m[2] };
};
const ruta = (t, id) => `${t}/${encodeURIComponent(id)}`;

const capacidades = () => ({
  metodos: ['link', 'qr', 'point', 'token'],
  captura: true, capturaParcial: true, // solo en pagos con token (Checkout API)
  reintegro: true, reintegroParcial: true, cancelacion: true,
  qr: true, point: true, linkPago: true, suscripciones: false,
  oauth: true, conciliacion: true,
  monedas: ['ARS', 'BRL', 'CLP', 'COP', 'MXN', 'PEN', 'UYU'],
});

// Campos de las credenciales: secreto = se guarda cifrado y se devuelve enmascarado
const camposCredenciales = () => [
  { campo: 'accessToken', obligatorio: true, secreto: true, etiqueta: 'Access Token' },
  { campo: 'publicKey', obligatorio: false, secreto: false, etiqueta: 'Public Key' },
  { campo: 'webhookSecret', obligatorio: false, secreto: true, etiqueta: 'Clave secreta de webhooks' },
  { campo: 'refreshToken', obligatorio: false, secreto: true, etiqueta: 'Refresh Token (OAuth)', interno: true },
];

// ---- normalización ----
function desdePago(p, extra = {}) {
  return {
    idExterno: `pago:${p.id}`, referencia: p.external_reference || null, estado: estadoPago(p), estadoOriginal: p.status || null, detalleOriginal: p.status_detail || null,
    importe: redondeo(p.transaction_amount), moneda: p.currency_id || null, importeReintegrado: redondeo(p.transaction_amount_refunded),
    medioPago: p.payment_type_id || null, fechaAprobacion: fecha(p.date_approved), crudo: p, ...extra,
  };
}
function desdeOrden(o) {
  const pg = (o.transactions && o.transactions.payments) || [], p = pg[0] || {}, pm = p.payment_method || {};
  const reintegrado = ((o.transactions && o.transactions.refunds) || []).reduce((t, r) => t + Number(r.amount || 0), 0);
  return {
    idExterno: `orden:${o.id}`, referencia: o.external_reference || null, estado: estadoOrden(o), estadoOriginal: o.status || null, detalleOriginal: o.status_detail || p.status_detail || null,
    importe: redondeo(o.total_amount ?? p.amount), moneda: o.currency || null, importeReintegrado: redondeo(reintegrado),
    medioPago: pm.type || pm.id || null, fechaAprobacion: o.status === 'processed' ? fecha(o.last_updated_date || o.updated_date) : null,
    qr: (o.type_response && o.type_response.qr_data) || null, crudo: o,
  };
}
// De varios pagos de una misma referencia, el que manda: aprobado (o reintegrado) primero; si no, el más reciente
const elegirPago = (pagos) => pagos.find((p) => ['approved', 'refunded', 'charged_back', 'in_mediation', 'authorized'].includes(p.status))
  || pagos.slice().sort((a, b) => new Date(b.date_created || 0) - new Date(a.date_created || 0))[0] || null;

// ---- credenciales ----
async function probarCredenciales(cred) {
  const me = await llamar(cred, 'GET', '/users/me');
  const nick = me.nickname || me.email || null;
  return { ok: true, cuentaExterna: String(me.id), nombreCuenta: nick, pais: me.site_id || me.country_id || null, pareceDePrueba: /^TEST/i.test(nick || '') };
}

// ---- cobros ----
function validarPedido(p = {}) {
  if (!(Number(p.importe) > 0)) throw err('dato_invalido', 'El importe tiene que ser mayor que cero.', { status: 400, campo: 'importe' });
  if (!p.referencia) throw err('dato_invalido', 'Falta la referencia del cobro.', { status: 400, campo: 'referencia' });
  if (!p.idempotencyKey) throw err('dato_invalido', 'Falta la clave de idempotencia del cobro.', { status: 400, campo: 'idempotencyKey' });
}
async function crearCobro(cred, p = {}) {
  validarPedido(p);
  const metodo = p.metodo || 'link', idem = { idempotencia: p.idempotencyKey }, desc = texto(p.descripcion, 150);
  const vigencia = `PT${Math.max(1, Math.round(p.vigenciaMinutos || 15))}M`;
  if (metodo === 'link') {
    const venc = p.vence ? new Date(p.vence).toISOString() : null;
    const r = await llamar(cred, 'POST', '/checkout/preferences', {
      items: [{ title: desc, quantity: 1, unit_price: Number(monto(p.importe)), currency_id: p.moneda || 'ARS' }],
      external_reference: String(p.referencia), notification_url: p.urlNotificacion || undefined,
      back_urls: p.urlRetorno ? { success: p.urlRetorno, failure: p.urlRetorno, pending: p.urlRetorno } : undefined, auto_return: p.urlRetorno ? 'approved' : undefined,
      payer: p.pagador && p.pagador.email ? { email: p.pagador.email } : undefined,
      ...(venc ? { expires: true, expiration_date_to: venc } : {}),
    }, idem);
    return { idExterno: `preferencia:${r.id}`, referencia: String(p.referencia), estado: 'pendiente', estadoOriginal: null, detalleOriginal: null, importe: redondeo(p.importe), moneda: p.moneda || 'ARS',
      importeReintegrado: 0, medioPago: null, fechaAprobacion: null, linkPago: r.init_point || r.sandbox_init_point || null, crudo: r };
  }
  if (metodo === 'qr' || metodo === 'point') {
    const cuerpo = { type: metodo, external_reference: String(p.referencia), description: desc, expiration_time: vigencia, transactions: { payments: [{ amount: monto(p.importe) }] } };
    if (metodo === 'qr') {
      if (!p.qr || !p.qr.cajaExterna) throw err('dato_invalido', 'Para cobrar con QR indicá la caja de Mercado Pago (qr.cajaExterna).', { status: 400, campo: 'qr.cajaExterna' });
      Object.assign(cuerpo, { total_amount: monto(p.importe), config: { qr: { external_pos_id: p.qr.cajaExterna, mode: p.qr.modo === 'estatico' ? 'static' : 'dynamic' } },
        items: [{ title: desc, unit_price: monto(p.importe), quantity: 1, unit_measure: 'unit' }] });
    } else {
      if (!p.point || !p.point.terminalId) throw err('dato_invalido', 'Para cobrar con Point indicá la terminal (point.terminalId).', { status: 400, campo: 'point.terminalId' });
      cuerpo.config = { point: { terminal_id: p.point.terminalId } };
    }
    return desdeOrden(await llamar(cred, 'POST', '/v1/orders', cuerpo, idem));
  }
  if (metodo === 'token') {
    if (!p.tarjeta || !p.tarjeta.token) throw err('dato_invalido', 'Para cobrar con tarjeta enviá el token que genera Mercado Pago en el navegador (tarjeta.token). Nunca envíes el número de tarjeta.', { status: 400, campo: 'tarjeta.token' });
    if (!p.pagador || !p.pagador.email) throw err('dato_invalido', 'Para cobrar con tarjeta indicá el email del pagador.', { status: 400, campo: 'pagador.email' });
    const r = await llamar(cred, 'POST', '/v1/payments', {
      transaction_amount: Number(monto(p.importe)), token: p.tarjeta.token, installments: Number(p.tarjeta.cuotas) || 1, payment_method_id: p.tarjeta.medio || undefined, issuer_id: p.tarjeta.emisor || undefined,
      description: desc, external_reference: String(p.referencia), notification_url: p.urlNotificacion || undefined, capture: p.captura !== false,
      payer: { email: p.pagador.email, ...(p.pagador.documento ? { identification: { type: p.pagador.documento.tipo, number: p.pagador.documento.numero } } : {}) },
    }, idem);
    return desdePago(r);
  }
  throw err('operacion_no_soportada', `Mercado Pago no tiene el método de cobro «${metodo}». Usá link, qr, point o token.`, { status: 422, campo: 'metodo' });
}

async function consultarCobro(cred, idExterno) {
  const { tipo, id } = separar(idExterno);
  if (tipo === 'pago') return desdePago(await llamar(cred, 'GET', ruta('/v1/payments', id)));
  if (tipo === 'orden') return desdeOrden(await llamar(cred, 'GET', ruta('/v1/orders', id)));
  const pref = await llamar(cred, 'GET', ruta('/checkout/preferences', id));
  const ref = pref.external_reference, item = (pref.items || [])[0] || {};
  const pagos = ref ? ((await llamar(cred, 'GET', `/v1/payments/search?external_reference=${encodeURIComponent(ref)}&sort=date_created&criteria=desc`)).results || []) : [];
  const p = elegirPago(pagos);
  if (p) return desdePago(p, { idExterno, idPago: `pago:${p.id}`, linkPago: pref.init_point || null });
  const vencida = pref.expires && pref.expiration_date_to && new Date(pref.expiration_date_to) < new Date();
  return { idExterno, referencia: ref || null, estado: vencida ? 'cancelado' : 'pendiente', estadoOriginal: vencida ? 'expired' : null, detalleOriginal: null, importe: redondeo(item.unit_price * (item.quantity || 1)),
    moneda: item.currency_id || null, importeReintegrado: 0, medioPago: null, fechaAprobacion: null, linkPago: pref.init_point || null, crudo: pref };
}

// La preferencia en sí no se cobra: los reintegros y capturas van contra su pago
async function pagoDe(cred, idExterno) {
  const { tipo, id } = separar(idExterno);
  if (tipo !== 'preferencia') return { tipo, id };
  const c = await consultarCobro(cred, idExterno);
  if (!c.idPago) throw err('estado_no_permite_operacion', 'El link de pago todavía no tiene un pago: no hay nada que reintegrar ni capturar.', { status: 409 });
  return separar(c.idPago);
}

async function capturar(cred, idExterno, importe) {
  const { tipo, id } = await pagoDe(cred, idExterno);
  if (tipo !== 'pago') throw err('operacion_no_soportada', 'Mercado Pago solo captura en dos pasos los pagos con tarjeta (método token).', { status: 422 });
  const cuerpo = { capture: true, ...(importe != null ? { transaction_amount: Number(monto(importe)) } : {}) };
  return desdePago(await llamar(cred, 'PUT', ruta('/v1/payments', id), cuerpo, { idempotencia: `captura-${id}` }));
}

async function reintegrar(cred, idExterno, importe, { idempotencyKey } = {}) {
  if (importe != null && !(Number(importe) > 0)) throw err('dato_invalido', 'El importe a reintegrar tiene que ser mayor que cero.', { status: 400, campo: 'importe' });
  const { tipo, id } = await pagoDe(cred, idExterno), idem = { idempotencia: idempotencyKey || `reintegro-${id}-${importe ?? 'total'}` };
  if (tipo === 'orden') {
    let cuerpo;
    if (importe != null) {
      const o = await llamar(cred, 'GET', ruta('/v1/orders', id)), pid = o.transactions && o.transactions.payments && o.transactions.payments[0] && o.transactions.payments[0].id;
      cuerpo = { transactions: [{ id: pid, amount: monto(importe) }] };
    }
    await llamar(cred, 'POST', `${ruta('/v1/orders', id)}/refund`, cuerpo, idem);
    return consultarCobro(cred, idExterno);
  }
  await llamar(cred, 'POST', `${ruta('/v1/payments', id)}/refunds`, importe != null ? { amount: Number(monto(importe)) } : {}, idem);
  return consultarCobro(cred, idExterno);
}

async function cancelar(cred, idExterno) {
  const { tipo, id } = separar(idExterno);
  if (tipo === 'preferencia') { // el link deja de aceptar pagos; si ya tiene un pago aprobado, corresponde reintegrar
    const c = await consultarCobro(cred, idExterno);
    if (c.idPago && c.estado !== 'pendiente') throw err('estado_no_permite_operacion', `El link ya tiene un pago ${c.estado}: para devolver el dinero usá el reintegro.`, { status: 409 });
    await llamar(cred, 'PUT', ruta('/checkout/preferences', id), { expires: true, expiration_date_to: new Date().toISOString() });
    return { ...(await consultarCobro(cred, idExterno)), estado: 'cancelado' };
  }
  if (tipo === 'orden') {
    const o = await llamar(cred, 'GET', ruta('/v1/orders', id));
    const enc = o.status === 'at_terminal' ? { 'x-allow-cancelable-status': 'at_terminal' } : undefined; // orden ya enviada a la terminal Point
    await llamar(cred, 'POST', `${ruta('/v1/orders', id)}/cancel`, undefined, { idempotencia: `cancelar-${id}`, encabezados: enc });
    return consultarCobro(cred, idExterno);
  }
  return desdePago(await llamar(cred, 'PUT', ruta('/v1/payments', id), { status: 'cancelled' }, { idempotencia: `cancelar-${id}` }));
}

// ---- webhooks ----
// Mercado Pago firma con la clave secreta de webhooks de la cuenta (o de la aplicación, si la cuenta se conectó por OAuth)
const validarWebhook = (cred, pedido) => validarFirma(cred && cred.webhookSecret, pedido || {});
// Solo una referencia: el servicio confirma siempre el estado con consultarCobro (nunca se confía en el cuerpo)
function normalizarWebhook(cuerpo = {}, query = {}) {
  const tipo = cuerpo.type || query.type || query.topic, id = (cuerpo.data && cuerpo.data.id) || query['data.id'] || query.id;
  if (!id) return null;
  const tipoRecurso = tipo === 'payment' ? 'pago' : tipo === 'order' ? 'orden' : null;
  if (!tipoRecurso) return null; // merchant_order, point_integration_wh, etc.: no cambian el estado de un cobro por sí solos
  return { tipoRecurso, idExterno: `${tipoRecurso}:${id}`, idEventoPasarela: cuerpo.id != null ? String(cuerpo.id) : null, accion: cuerpo.action || null };
}

// ---- conciliación ----
// Pagos de la cuenta en un rango (ISO), paginados de a 100 con tope de 2000
async function listarPagos(cred, desde, hasta) {
  const todos = [];
  for (let off = 0; off < 2000; off += 100) {
    const r = await llamar(cred, 'GET', `/v1/payments/search?sort=date_created&criteria=asc&range=date_created&begin_date=${encodeURIComponent(desde)}&end_date=${encodeURIComponent(hasta)}&limit=100&offset=${off}`);
    const rs = r.results || []; todos.push(...rs.map((p) => desdePago(p))); if (rs.length < 100) break;
  }
  return todos;
}

module.exports = {
  id: ID, nombre: 'Mercado Pago', capacidades, camposCredenciales,
  probarCredenciales, crearCobro, consultarCobro, capturar, reintegrar, cancelar,
  validarWebhook, normalizarWebhook, listarPagos, oauth,
};
