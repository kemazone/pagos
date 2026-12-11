// Adaptador de Mercado Pago (contrato: docs/INTERFAZ-PASARELAS.md §3).
// Base: src/mercadopago de gestión de bienes (Checkout Pro, Payments API, firma de webhooks, OAuth, conciliación), sin estado propio:
// recibe las credenciales del suscriptor ya descifradas como primer argumento y devuelve cobros normalizados.
//   modo checkout  Checkout Pro: preferencia con link de pago. idCheckout = id de la preferencia; los pagos se buscan por external_reference.
//   modo token     Payments API con el token de tarjeta que genera Mercado Pago en el navegador (Bricks / Card Form). Admite captura diferida.
//   modo qr        Orders API: orden en una caja del suscriptor. Dinámico: devuelve el QR para mostrarlo; estático: el cliente escanea el QR
//                  fijo de la caja y paga el monto «empujado» (lo que usa gestión de bienes).
//   modo point     Orders API: orden enviada a una terminal Point en modo PDV; se enciende con el monto listo para pasar la tarjeta.
// idExterno: id del pago (numérico) en checkout y token; id de la orden (ORD…) en qr y point. external_reference = id del cobro;
// X-Idempotency-Key = clave derivada (§8.2). Fuera del contrato, solo Mercado Pago: sucursales, cajas y terminales del suscriptor.
const { crearCliente } = require('./cliente');
const { fabrica } = require('../errores');
const { estadoPago, estadoOrden, mejorIntento, redondeo } = require('./estados');
const { validarFirma } = require('./firma');
const crearOAuth = require('./oauth');
const err = fabrica('mercadopago');

const monto = (n) => Math.round(Number(n) * 100) / 100;
const fecha = (f) => (f ? new Date(f).toISOString() : null);
const TIPO_MEDIO = { credit_card: 'credito', debit_card: 'debito', prepaid_card: 'debito', ticket: 'efectivo', atm: 'efectivo', bank_transfer: 'transferencia', account_money: 'billetera', digital_currency: 'billetera' };

const CAPACIDADES = Object.freeze({
  modos: ['checkout', 'token', 'qr', 'point'],
  dispositivos: { qr: true, point: true, gestion: true },
  captura: { diferida: true, parcial: true, venceEnDias: 7 },
  reintegro: { total: true, parcial: true, multiplesParciales: true, mismoDiaParcial: true },
  cancelacion: true,
  monedas: ['ARS'],
  requierePagador: [],
  webhookFirmado: true,
  conexionConUnClic: true,
});

// Campos de datosCifrados (§7). secreto: se muestra enmascarado; interno: no se carga a mano
const CAMPOS = [
  { campo: 'accessToken', obligatorio: true, secreto: true, etiqueta: 'Access Token', ayuda: 'En Mercado Pago: Tus integraciones › tu aplicación › Credenciales (de prueba o de producción, según el ambiente). Empieza con APP_USR- o TEST-.', formato: /^(APP_USR|TEST)-[\w-]{10,}$/ },
  { campo: 'publicKey', obligatorio: false, secreto: false, etiqueta: 'Public Key', ayuda: 'Opcional. Está junto al Access Token; hace falta para cobrar con tarjeta desde tu sitio.', formato: /^(APP_USR|TEST)-[\w-]{10,}$/ },
  { campo: 'secretoWebhook', obligatorio: false, secreto: true, etiqueta: 'Clave secreta de webhooks', ayuda: 'Opcional pero recomendada: en Mercado Pago, Webhooks › Configurar notificaciones › Clave secreta. Sirve para verificar que los avisos vienen de Mercado Pago.' },
  { campo: 'refreshToken', obligatorio: false, secreto: true, interno: true },
  { campo: 'venceEn', obligatorio: false, secreto: false, interno: true },
];

module.exports = function crear({ http = (...a) => fetch(...a), reloj = () => new Date(), log = console, config = {} } = {}) {
  const llamar = crearCliente({ http, log, config });
  const oauth = crearOAuth({ http, reloj, log, config });

  const exigir = (op) => { if (!CAPACIDADES[op] && op !== 'captura') throw err('operacion_no_soportada', `Mercado Pago no admite ${op}.`); };
  // El id dice qué es: numérico = pago (Payments API); ORD… = orden (Orders API, QR y Point)
  const recurso = (id) => {
    const v = String(id || '');
    if (/^\d+$/.test(v)) return { tipo: 'pago', id: v, ruta: `/v1/payments/${v}` };
    if (/^ORD[0-9A-Z]+$/i.test(v)) return { tipo: 'orden', id: v, ruta: `/v1/orders/${encodeURIComponent(v)}` };
    throw err('dato_invalido', 'El identificador de Mercado Pago no es válido: es el número del pago o el id de la orden (ORD…).', { campo: 'idExterno' });
  };
  const idPago = (id) => { const r = recurso(id); if (r.tipo !== 'pago') throw err('operacion_no_soportada', 'Esta operación es solo para pagos con link o tarjeta, no para órdenes de QR o Point.'); return r.id; };

  // ---- normalización ----
  function normalizar(p) {
    const { estado, desconocido } = estadoPago(p), tarjeta = p.card || {};
    return {
      idExterno: String(p.id), referencia: p.external_reference || null, estado, estadoOriginal: p.status || null, detalleOriginal: p.status_detail || null,
      importe: redondeo(p.transaction_amount), moneda: p.currency_id || null,
      importeCapturado: p.captured === false ? 0 : redondeo(p.transaction_amount), importeReintegrado: redondeo(p.transaction_amount_refunded),
      medioPago: p.payment_type_id ? { tipo: TIPO_MEDIO[p.payment_type_id] || 'otro', marca: p.payment_method_id || null, ultimos4: tarjeta.last_four_digits || null, cuotas: p.installments || null } : null,
      fechaCreacion: fecha(p.date_created), fechaAprobacion: fecha(p.date_approved), fechaActualizacion: fecha(p.date_last_updated),
      vencimientoAutorizacion: p.status === 'authorized' && p.date_created ? new Date(new Date(p.date_created).getTime() + CAPACIDADES.captura.venceEnDias * 864e5).toISOString() : null,
      ...(desconocido ? { estadoDesconocido: true } : {}),
      crudo: p,
    };
  }

  // Orden de QR o Point: el estado es el de la orden; el pago (si lo hay) aporta medio, fechas y reintegros
  function normalizarOrden(o) {
    const { estado, desconocido } = estadoOrden(o), pagos = (o.transactions && o.transactions.payments) || [], p = pagos[0] || {}, pm = p.payment_method || {};
    const reintegrado = ((o.transactions && o.transactions.refunds) || []).filter((r) => !r.status || ['processed', 'approved'].includes(r.status)).reduce((t, r) => t + Number(r.amount || 0), 0);
    const tipoMedio = { credit_card: 'credito', debit_card: 'debito', prepaid_card: 'debito', account_money: 'billetera', bank_transfer: 'transferencia', qr: 'billetera' }[pm.type];
    return {
      idExterno: String(o.id), referencia: o.external_reference || null, estado, estadoOriginal: o.status || null, detalleOriginal: o.status_detail || p.status_detail || null,
      importe: redondeo(o.total_amount ?? p.amount), moneda: o.currency || 'ARS',
      importeCapturado: estado === 'aprobado' || estado === 'reintegro_parcial' || estado === 'reintegrado' ? redondeo(o.total_paid_amount ?? p.paid_amount ?? p.amount) : 0,
      importeReintegrado: redondeo(reintegrado || (estado === 'reintegrado' ? o.total_amount : 0)),
      medioPago: pm.type || pm.id ? { tipo: tipoMedio || 'otro', marca: pm.id || null, ultimos4: null, cuotas: pm.installments || null } : null,
      fechaCreacion: fecha(o.created_date), fechaAprobacion: estado === 'aprobado' ? fecha(o.last_updated_date) : null, fechaActualizacion: fecha(o.last_updated_date),
      vencimientoAutorizacion: null, idPagoPasarela: p.id ? String(p.id) : null,
      ...(o.type_response && o.type_response.qr_data ? { qr: o.type_response.qr_data } : {}),
      ...(desconocido ? { estadoDesconocido: true } : {}),
      crudo: o,
    };
  }
  const leer = async (cred, idExterno) => { const r = recurso(idExterno), x = await llamar(cred, 'GET', r.ruta); return r.tipo === 'orden' ? normalizarOrden(x) : normalizar(x); };

  // ---- credenciales ----
  function validarCredenciales(datos = {}) {
    const errores = [];
    for (const c of CAMPOS) {
      if (c.interno) continue;
      const v = datos[c.campo] == null ? '' : String(datos[c.campo]).trim();
      if (!v) { if (c.obligatorio) errores.push({ campo: c.campo, mensaje: `Falta el ${c.etiqueta}. Copialo de Tus integraciones > Credenciales en Mercado Pago.` }); continue; }
      if (c.formato && !c.formato.test(v)) errores.push({ campo: c.campo, mensaje: `El ${c.etiqueta} no tiene el formato de Mercado Pago (empieza con APP_USR- o TEST-).` });
    }
    return { valido: !errores.length, errores };
  }
  async function probarCredenciales(cred) {
    const me = await llamar(cred, 'GET', '/users/me'), nombre = me.nickname || me.email || null;
    return { ok: true, cuenta: { idCuenta: String(me.id), nombre }, detalle: { pais: me.site_id || me.country_id || null, pareceDePrueba: /^TEST/i.test(nombre || '') } };
  }

  // ---- cobros ----
  function validarPedido(p) {
    if (!(Number(p.importe) > 0)) throw err('importe_invalido', 'El importe tiene que ser mayor que cero.', { campo: 'importe' });
    if (!p.idCobro) throw err('dato_invalido', 'Falta el id del cobro.', { campo: 'idCobro' });
    if (!p.claveIdempotencia) throw err('dato_invalido', 'Falta la clave de idempotencia.', { campo: 'claveIdempotencia' });
    if (p.moneda && !CAPACIDADES.monedas.includes(p.moneda)) throw err('operacion_no_soportada', `Mercado Pago está habilitado solo en ${CAPACIDADES.monedas.join(', ')}.`, { campo: 'moneda' });
    if (!CAPACIDADES.modos.includes(p.modo || 'checkout')) throw err('operacion_no_soportada', `Mercado Pago no tiene el modo «${p.modo}». Usá ${CAPACIDADES.modos.join(', ')}.`, { campo: 'modo' });
  }
  async function crearCobro(cred, p = {}) {
    validarPedido(p);
    const desc = String(p.descripcion || 'Cobro').slice(0, 150), ref = String(p.idCobro), idem = { idempotencia: p.claveIdempotencia };
    if ((p.modo || 'checkout') === 'checkout') {
      if (p.captura === 'diferida') throw err('operacion_no_soportada', 'Con link de pago Mercado Pago cobra en un paso. Para autorizar y capturar después usá el modo token.', { campo: 'captura' });
      const items = p.items && p.items.length ? p.items.map((i) => ({ title: String(i.titulo).slice(0, 150), quantity: Number(i.cantidad) || 1, unit_price: monto(i.precioUnitario), currency_id: p.moneda || 'ARS' }))
        : [{ title: desc, quantity: 1, unit_price: monto(p.importe), currency_id: p.moneda || 'ARS' }];
      const u = p.urlRetorno || {};
      const r = await llamar(cred, 'POST', '/checkout/preferences', {
        items, external_reference: ref, notification_url: p.urlWebhook || undefined, statement_descriptor: undefined,
        back_urls: u.exito ? { success: u.exito, failure: u.fallo || u.exito, pending: u.pendiente || u.exito } : undefined, auto_return: u.exito ? 'approved' : undefined,
        payer: p.pagador && p.pagador.email ? { email: p.pagador.email, name: p.pagador.nombre || undefined } : undefined,
        ...(p.venceEn ? { expires: true, expiration_date_to: new Date(p.venceEn).toISOString() } : {}),
      }, idem);
      return { idCheckout: String(r.id), urlPago: r.init_point || r.sandbox_init_point || null, venceEn: p.venceEn ? new Date(p.venceEn).toISOString() : null, crudo: r };
    }
    if (p.modo === 'qr' || p.modo === 'point') return crearOrden(cred, p, desc, ref, idem);
    if (!p.token) throw err('dato_invalido', 'Para cobrar con tarjeta enviá el token que genera Mercado Pago en el navegador. Nunca envíes el número de tarjeta.', { campo: 'token' });
    if (!p.pagador || !p.pagador.email) throw err('dato_invalido', 'Para cobrar con tarjeta indicá el email del pagador.', { campo: 'pagador.email' });
    const doc = p.pagador.documento;
    const r = await llamar(cred, 'POST', '/v1/payments', {
      transaction_amount: monto(p.importe), token: p.token, installments: Number(p.cuotas) || 1, payment_method_id: p.medioPago || undefined,
      description: desc, external_reference: ref, notification_url: p.urlWebhook || undefined, capture: p.captura !== 'diferida',
      payer: { email: p.pagador.email, ...(doc ? { identification: { type: doc.tipo, number: String(doc.numero) } } : {}) },
    }, idem);
    const cobro = normalizar(r);
    return { idExterno: cobro.idExterno, cobro, crudo: r };
  }

  // QR y Point: una orden por cobro. Vigencia: venceEn del pedido (entre 1 y 120 minutos; 15 si no se indica)
  async function crearOrden(cred, p, desc, ref, idem) {
    if (p.captura === 'diferida') throw err('operacion_no_soportada', 'Con QR y Point Mercado Pago cobra en un paso.', { campo: 'captura' });
    const min = p.venceEn ? Math.round((new Date(p.venceEn) - reloj()) / 60e3) : 15;
    if (!(min >= 1 && min <= 120)) throw err('dato_invalido', 'Para QR y Point el vencimiento tiene que estar entre 1 y 120 minutos desde ahora.', { campo: 'venceEn' });
    const importe = monto(p.importe).toFixed(2);
    const cuerpo = { type: p.modo, external_reference: ref, description: desc, expiration_time: `PT${min}M`, transactions: { payments: [{ amount: importe }] } };
    if (p.modo === 'qr') {
      const q = p.qr || {};
      if (!q.caja) throw err('dato_invalido', 'Para cobrar con QR indicá la caja de Mercado Pago (qr.caja, su external_id). Las cajas se ven en GET /pasarelas/mercadopago/cajas.', { campo: 'qr.caja' });
      const MODOS = { dinamico: 'dynamic', estatico: 'static', hibrido: 'hybrid' };
      if (q.tipo && !MODOS[q.tipo]) throw err('dato_invalido', 'qr.tipo tiene que ser dinamico, estatico o hibrido.', { campo: 'qr.tipo' });
      Object.assign(cuerpo, { total_amount: importe, config: { qr: { external_pos_id: String(q.caja), mode: MODOS[q.tipo || 'dinamico'] } },
        items: (p.items && p.items.length ? p.items : [{ titulo: desc, cantidad: 1, precioUnitario: p.importe }]).map((i) => ({ title: String(i.titulo).slice(0, 150), unit_price: monto(i.precioUnitario).toFixed(2), quantity: Number(i.cantidad) || 1, unit_measure: 'unit' })) });
    } else {
      const t = p.point || {};
      if (!t.terminal) throw err('dato_invalido', 'Para cobrar con Point indicá la terminal (point.terminal). Las terminales se ven en GET /pasarelas/mercadopago/terminales.', { campo: 'point.terminal' });
      cuerpo.config = { point: { terminal_id: String(t.terminal), print_on_terminal: t.imprimirTicket ? 'seller_ticket' : 'no_ticket' } };
    }
    const o = await llamar(cred, 'POST', '/v1/orders', cuerpo, idem), cobro = normalizarOrden(o);
    return { idExterno: cobro.idExterno, qr: cobro.qr || null, venceEn: new Date(reloj().getTime() + min * 60e3).toISOString(), cobro, crudo: o };
  }

  const consultarCobro = (cred, idExterno) => leer(cred, idExterno);
  async function buscarPorReferencia(cred, referencia) {
    const r = await llamar(cred, 'GET', `/v1/payments/search?external_reference=${encodeURIComponent(referencia)}&sort=date_created&criteria=desc&limit=50`);
    return (r.results || []).map(normalizar);
  }

  async function capturar(cred, idExterno, { importe, claveIdempotencia } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a capturar tiene que ser mayor que cero.', { campo: 'importe' });
    const cuerpo = { capture: true, ...(importe != null ? { transaction_amount: monto(importe) } : {}) };
    return normalizar(await llamar(cred, 'PUT', `/v1/payments/${idPago(idExterno)}`, cuerpo, { idempotencia: claveIdempotencia }));
  }
  async function cancelar(cred, idExterno, { claveIdempotencia } = {}) {
    const r = recurso(idExterno);
    if (r.tipo === 'orden') { // una orden que ya está en la terminal Point se cancela con un encabezado especial; MP confirma por webhook
      const o = await llamar(cred, 'GET', r.ruta);
      const enTerminal = o.status === 'at_terminal';
      const c = await llamar(cred, 'POST', `${r.ruta}/cancel`, undefined, { idempotencia: claveIdempotencia, encabezados: enTerminal ? { 'x-allow-cancelable-status': 'at_terminal' } : undefined });
      // en la terminal la cancelación es asíncrona: sigue pendiente hasta que la confirme el webhook o la conciliación
      if (enTerminal) return { ...normalizarOrden(o), estado: 'pendiente', detalleOriginal: 'cancellation_requested' };
      return c && c.id && c.status ? normalizarOrden(c) : leer(cred, idExterno);
    }
    return normalizar(await llamar(cred, 'PUT', `/v1/payments/${idPago(idExterno)}`, { status: 'cancelled' }, { idempotencia: claveIdempotencia }));
  }
  async function reintegrar(cred, idExterno, { importe, claveIdempotencia } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a reintegrar tiene que ser mayor que cero.', { campo: 'importe' });
    const rec = recurso(idExterno);
    if (rec.tipo === 'orden') {
      let cuerpo;
      if (importe != null) { // parcial: se indica el pago de la orden
        const o = await llamar(cred, 'GET', rec.ruta), pid = o.transactions && o.transactions.payments && o.transactions.payments[0] && o.transactions.payments[0].id;
        if (!pid) throw err('estado_no_permite_operacion', 'La orden todavía no tiene un pago: no hay nada que reintegrar.');
        cuerpo = { transactions: [{ id: pid, amount: monto(importe).toFixed(2) }] };
      }
      const r = await llamar(cred, 'POST', `${rec.ruta}/refund`, cuerpo, { idempotencia: claveIdempotencia });
      const cobro = await leer(cred, idExterno), rf = ((r.transactions && r.transactions.refunds) || []).slice(-1)[0] || {};
      return { idReintegro: rf.id != null ? String(rf.id) : null, importe: redondeo(rf.amount ?? importe ?? cobro.importe), cobro, crudo: r };
    }
    const id = rec.id;
    const r = await llamar(cred, 'POST', `/v1/payments/${id}/refunds`, importe != null ? { amount: monto(importe) } : {}, { idempotencia: claveIdempotencia });
    const cobro = await consultarCobro(cred, idExterno);
    return { idReintegro: r.id != null ? String(r.id) : null, importe: redondeo(r.amount ?? importe ?? cobro.importe), cobro, crudo: r };
  }

  // ---- webhooks ----
  // Firma con el secretoWebhook de la credencial (o, si la cuenta se conectó por OAuth, con la clave de la aplicación: MP_WEBHOOK_SECRET)
  function validarWebhook(cred, pedidoHttp = {}) {
    const secreto = (cred && cred.secretoWebhook) || (cred && cred.origen === 'oauth' && (config.secretoWebhookAplicacion || process.env.MP_WEBHOOK_SECRET)) || null;
    if (!secreto) return { valido: false, motivo: 'La credencial no tiene cargada la clave secreta de webhooks de Mercado Pago' };
    return validarFirma(secreto, pedidoHttp, reloj().getTime());
  }
  // Solo una referencia: el servicio confirma siempre el estado con consultarCobro
  function normalizarWebhook({ query = {}, body = {} } = {}) {
    const tipo = (body && body.type) || query.type || query.topic, id = (body && body.data && body.data.id) || query['data.id'] || query.id;
    if (!id) return null;
    if (tipo === 'payment') return { tipoRecurso: 'pago', idExterno: String(id), idEventoPasarela: body && body.id != null ? String(body.id) : null, pistaEstado: (body && body.action) || null };
    if (tipo === 'order') return { tipoRecurso: 'pago', idExterno: String(id), idEventoPasarela: body && body.id != null ? String(body.id) : null, pistaEstado: (body && body.action) || null };
    if (tipo === 'chargebacks') return { tipoRecurso: 'contracargo', idExterno: null, idEventoPasarela: body && body.id != null ? String(body.id) : null, pistaEstado: (body && body.action) || null, idContracargo: String(id) };
    return null; // merchant_order, mp-connect, point_integration_wh…: no cambian un cobro por sí solos
  }

  // ---- conciliación: pagos de la cuenta en un rango (ISO), de a 100 con tope de 2000 ----
  async function listarPagos(cred, desde, hasta) {
    const todos = [];
    for (let off = 0; off < 2000; off += 100) {
      const r = await llamar(cred, 'GET', `/v1/payments/search?sort=date_created&criteria=asc&range=date_created&begin_date=${encodeURIComponent(desde)}&end_date=${encodeURIComponent(hasta)}&limit=100&offset=${off}`);
      const rs = r.results || []; todos.push(...rs.map(normalizar)); if (rs.length < 100) break;
    }
    return todos;
  }

  // ---- sucursales, cajas y terminales del suscriptor (fuera del contrato; de gestión de bienes) ----
  const filas = (r) => (Array.isArray(r) ? r : (r && (r.results || r.data || r.elements)) || []);
  const userId = async (cred) => cred.idCuenta || String((await llamar(cred, 'GET', '/users/me')).id);
  async function paginar(cred, ruta, tam, mapa, extraer = filas) {
    const out = [];
    for (let off = 0; off < 1000; off += tam) {
      const r = await llamar(cred, 'GET', `${ruta}${ruta.includes('?') ? '&' : '?'}limit=${tam}&offset=${off}`), rs = extraer(r);
      out.push(...rs.map(mapa)); if (rs.length < tam || out.length >= ((r && r.paging && r.paging.total) ?? Infinity)) break;
    }
    return out;
  }
  const mapaCaja = (x) => { const q = x.qr || {}; return { id: String(x.id), nombre: x.name, caja: x.external_id || null, sucursalId: x.store_id != null ? String(x.store_id) : null, sucursal: x.external_store_id || null, qrImagen: q.image || q.template_image || null }; };
  const listarSucursales = async (cred) => paginar(cred, `/users/${await userId(cred)}/stores/search`, 50, (x) => ({ id: String(x.id), nombre: x.name, sucursal: x.external_id || null, direccion: (x.location && x.location.address_line) || null }));
  async function crearSucursal(cred, d = {}) {
    const falta = ['nombre', 'sucursal', 'calle', 'numero', 'ciudad', 'provincia', 'latitud', 'longitud'].find((k) => d[k] == null || d[k] === '');
    if (falta) throw err('dato_invalido', `Falta «${falta}» para crear la sucursal en Mercado Pago (pide la dirección completa con latitud y longitud).`, { campo: falta });
    const r = await llamar(cred, 'POST', `/users/${await userId(cred)}/stores`, { name: d.nombre, external_id: d.sucursal,
      location: { street_name: d.calle, street_number: String(d.numero), city_name: d.ciudad, state_name: d.provincia, latitude: Number(d.latitud), longitude: Number(d.longitud), ...(d.referencia ? { reference: d.referencia } : {}) } }, { idempotencia: `sucursal-${d.sucursal}` });
    return { id: String(r.id), nombre: r.name || d.nombre, sucursal: r.external_id || d.sucursal };
  }
  const listarCajas = (cred) => paginar(cred, '/pos', 50, mapaCaja);
  async function crearCaja(cred, d = {}) {
    if (!d.nombre || !d.caja || !d.sucursalId) throw err('dato_invalido', 'Para crear la caja indicá nombre, caja (external_id, solo letras y números) y sucursalId (de GET /pasarelas/mercadopago/sucursales).', { campo: !d.nombre ? 'nombre' : !d.caja ? 'caja' : 'sucursalId' });
    if (!/^[A-Za-z0-9]{1,40}$/.test(String(d.caja))) throw err('dato_invalido', 'La caja (external_id) admite solo letras y números, hasta 40.', { campo: 'caja' });
    return mapaCaja(await llamar(cred, 'POST', '/pos', { name: d.nombre, store_id: Number(d.sucursalId), external_id: String(d.caja), fixed_amount: true }, { idempotencia: `caja-${d.caja}` }));
  }
  const listarTerminales = (cred) => paginar(cred, '/terminals/v1/list', 50, (t) => ({ id: t.id, cajaId: t.pos_id != null ? String(t.pos_id) : null, sucursalId: t.store_id != null ? String(t.store_id) : null, caja: t.external_pos_id || null, modo: t.operating_mode === 'PDV' ? 'pdv' : t.operating_mode === 'STANDALONE' ? 'autonomo' : t.operating_mode || null }), (r) => (r.data && r.data.terminals) || r.terminals || []);
  // pdv: recibe órdenes del orquestador; autonomo: la terminal cobra sola, sin órdenes
  async function configurarTerminal(cred, id, { modo } = {}) {
    if (!['pdv', 'autonomo'].includes(modo)) throw err('dato_invalido', 'El modo de la terminal es pdv (recibe cobros del sistema) o autonomo.', { campo: 'modo' });
    await llamar(cred, 'PATCH', '/terminals/v1/setup', { terminals: [{ id: String(id), operating_mode: modo === 'pdv' ? 'PDV' : 'STANDALONE' }] });
    return { id: String(id), modo };
  }

  return {
    id: 'mercadopago', nombre: 'Mercado Pago',
    capacidades: () => JSON.parse(JSON.stringify(CAPACIDADES)), camposCredenciales: () => CAMPOS.map(({ formato, ...c }) => c),
    validarCredenciales, probarCredenciales,
    crearCobro, consultarCobro, buscarPorReferencia, capturar, cancelar, reintegrar,
    validarWebhook, normalizarWebhook,
    listarPagos, mejorIntento, oauth,
    // opcionales del contrato (capacidades().dispositivos.gestion)
    listarSucursales, crearSucursal, listarCajas, crearCaja, listarTerminales, configurarTerminal,
  };
};
