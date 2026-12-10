// Adaptador de Mercado Pago (contrato: docs/INTERFAZ-PASARELAS.md §3).
// Base: src/mercadopago de gestión de bienes (Checkout Pro, Payments API, firma de webhooks, OAuth, conciliación), sin estado propio:
// recibe las credenciales del suscriptor ya descifradas como primer argumento y devuelve cobros normalizados.
//   modo checkout  Checkout Pro: preferencia con link de pago. idCheckout = id de la preferencia; los pagos se buscan por external_reference.
//   modo token     Payments API con el token de tarjeta que genera Mercado Pago en el navegador (Bricks / Card Form). Admite captura diferida.
// idExterno es siempre el id del pago en Mercado Pago. external_reference = id del cobro; X-Idempotency-Key = clave derivada (§8.2).
// QR y Point (que gestión de bienes ya tiene) quedan fuera del alcance inicial (§1); se agregan como capacidades nuevas.
const { crearCliente } = require('./cliente');
const { fabrica } = require('../errores');
const { estadoPago, mejorIntento, redondeo } = require('./estados');
const { validarFirma } = require('./firma');
const crearOAuth = require('./oauth');
const err = fabrica('mercadopago');

const monto = (n) => Math.round(Number(n) * 100) / 100;
const fecha = (f) => (f ? new Date(f).toISOString() : null);
const TIPO_MEDIO = { credit_card: 'credito', debit_card: 'debito', prepaid_card: 'debito', ticket: 'efectivo', atm: 'efectivo', bank_transfer: 'transferencia', account_money: 'billetera', digital_currency: 'billetera' };

const CAPACIDADES = Object.freeze({
  modos: ['checkout', 'token'],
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
  { campo: 'accessToken', obligatorio: true, secreto: true, etiqueta: 'Access Token', formato: /^(APP_USR|TEST)-[\w-]{10,}$/ },
  { campo: 'publicKey', obligatorio: false, secreto: false, etiqueta: 'Public Key', formato: /^(APP_USR|TEST)-[\w-]{10,}$/ },
  { campo: 'secretoWebhook', obligatorio: false, secreto: true, etiqueta: 'Clave secreta de webhooks' },
  { campo: 'refreshToken', obligatorio: false, secreto: true, interno: true },
  { campo: 'venceEn', obligatorio: false, secreto: false, interno: true },
];

module.exports = function crear({ http = (...a) => fetch(...a), reloj = () => new Date(), log = console, config = {} } = {}) {
  const llamar = crearCliente({ http, log, config });
  const oauth = crearOAuth({ http, reloj, log, config });

  const exigir = (op) => { if (!CAPACIDADES[op] && op !== 'captura') throw err('operacion_no_soportada', `Mercado Pago no admite ${op}.`); };
  const idPago = (id) => {
    if (!/^\d+$/.test(String(id || ''))) throw err('dato_invalido', 'El identificador del pago de Mercado Pago tiene que ser numérico.', { campo: 'idExterno' });
    return encodeURIComponent(String(id));
  };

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
    if (!CAPACIDADES.modos.includes(p.modo || 'checkout')) throw err('operacion_no_soportada', `Mercado Pago no tiene el modo «${p.modo}». Usá checkout o token.`, { campo: 'modo' });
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

  const consultarCobro = async (cred, idExterno) => normalizar(await llamar(cred, 'GET', `/v1/payments/${idPago(idExterno)}`));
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
    return normalizar(await llamar(cred, 'PUT', `/v1/payments/${idPago(idExterno)}`, { status: 'cancelled' }, { idempotencia: claveIdempotencia }));
  }
  async function reintegrar(cred, idExterno, { importe, claveIdempotencia } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a reintegrar tiene que ser mayor que cero.', { campo: 'importe' });
    const id = idPago(idExterno);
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

  return {
    id: 'mercadopago', nombre: 'Mercado Pago',
    capacidades: () => JSON.parse(JSON.stringify(CAPACIDADES)), camposCredenciales: () => CAMPOS.map(({ formato, ...c }) => c),
    validarCredenciales, probarCredenciales,
    crearCobro, consultarCobro, buscarPorReferencia, capturar, cancelar, reintegrar,
    validarWebhook, normalizarWebhook,
    listarPagos, mejorIntento, oauth,
  };
};
