// Adaptador de Getnet Argentina (contrato: docs/INTERFAZ-PASARELAS.md §3). Escrito con la documentación pública, sin sandbox todavía:
// lo que queda por validar está marcado [A CONFIRMAR EN SANDBOX] y resumido en INTERFAZ-PASARELAS.md §3.3 y §13.
// Fuentes: spec OpenAPI oficial de la API regional (1.0.4: autenticación, cancel, payments/info, webhooks) y, para Web Checkout,
// la integración de referencia que lo usa en producción en Argentina (POST/GET /dpy/web-checkout/v1/payment-intent).
//   modo checkout  Web Checkout: POST /dpy/web-checkout/v1/payment-intent (mode instant) → payment_intent_id y redirect_url.
//                  idCheckout = payment_intent_id. Cada intento de pago del comprador es un «record» del intent con su payment_id;
//                  su idExterno es «wc:<payment_intent_id>:<payment_id>» (Getnet no busca por order_id: siempre se consulta el intent).
//   modo token     no: la tokenización de Getnet (POST /dpm/cofre-gw-proxy/v1/tokens/card) recibe el número de tarjeta en nuestro
//                  servidor (PCI) y el pago con number_token exige además vencimiento y titular. No hay tokenizador de navegador publicado.
//   modos qr/point no: Getnet los ofrece con «Integrated POS» (librería que habla con la terminal; modo Cloud2Cloud) y su configuración
//                  no está publicada. El QR de la API regional (/v2/payments/qrcode) es de Chile (vence en 1:50, solo Visa y Mastercard).
// Reintegro y anulación: POST /dpm/payments-gwproxy/v2/payments/cancel (el mismo día es anulación y solo total; desde el día siguiente,
// reintegro total o parcial). Importes en centavos dentro del adaptador. Webhooks sin firma: Basic con usuario y clave nuestros (§10).
const crypto = require('crypto');
const { crearCliente } = require('./cliente');
const { fabrica } = require('../errores');
const { estadoGetnet, fueCobrado, mejorIntento, redondeo } = require('./estados');
const err = fabrica('getnet');

const centavos = (n) => Math.round(Number(n) * 100);
const pesos = (c) => (c == null || c === '' || Number.isNaN(Number(c)) ? null : redondeo(Number(c) / 100));
const fecha = (f) => { if (f == null || f === '') return null; const d = new Date(f); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
// Día calendario en Argentina (UTC−3, sin horario de verano): el mismo día solo se puede anular el total
const diaAR = (d) => new Date(new Date(d).getTime() - 3 * 3600e3).toISOString().slice(0, 10);
const RUTA_INTENT = '/dpy/web-checkout/v1/payment-intent';
const VENCE_HORAS = { porDefecto: 2, maximo: 168 }; // [A CONFIRMAR EN SANDBOX] el máximo de expires_at
// Eventos de webhook que se suscriben (spec oficial: POST /webhooks/v1/subscriptions, uno por evento)
const EVENTOS = ['APPROVED_TRANSACTIONS', 'REJECTED_TRANSACTIONS', 'REFUNDED_TRANSACTIONS', 'CANCELLED_TRANSACTIONS', 'CAPTURED_TRANSACTIONS'];

const CAMPOS = [
  { campo: 'clientId', obligatorio: true, secreto: false, etiqueta: 'Client ID', ayuda: 'Se genera en el Portal de Getnet (Productos digitales > Integraciones). Usá el de sandbox para el ambiente de prueba.' },
  { campo: 'clientSecret', obligatorio: true, secreto: true, etiqueta: 'Client secret', ayuda: 'Se genera junto con el client ID en el Portal de Getnet.' },
  { campo: 'sellerId', obligatorio: false, secreto: false, etiqueta: 'Seller ID', ayuda: 'Opcional: si lo dejás vacío se toma del token que entrega Getnet.' },
  { campo: 'usuarioWebhook', obligatorio: false, secreto: false, etiqueta: 'Usuario de notificaciones', ayuda: 'Getnet lo usa para autenticarse cuando nos avisa de un pago. Si lo dejás vacío lo generamos. Si configurás las notificaciones en el Portal de Getnet, cargá ahí este mismo usuario.' },
  { campo: 'claveWebhook', obligatorio: false, secreto: true, etiqueta: 'Clave de notificaciones', ayuda: 'Va con el usuario de notificaciones. Si la dejás vacía la generamos (no se vuelve a mostrar): definila vos si vas a cargarla en el Portal de Getnet.' },
  // suscripciones de webhook creadas por API al probar las credenciales
  { campo: 'suscripcionesWebhook', obligatorio: false, secreto: false, interno: true },
];

module.exports = function crear({ http = (...a) => fetch(...a), reloj = () => new Date(), log = console, config = {} } = {}) {
  const cliente = crearCliente({ http, log, reloj, config });
  const { llamar } = cliente;

  const capacidades = () => ({
    modos: ['checkout'],
    dispositivos: { qr: false, point: false, gestion: false },
    captura: { diferida: false, parcial: false, venceEnDias: null },
    reintegro: { total: true, parcial: true, multiplesParciales: false, mismoDiaParcial: false },
    cancelacion: true, // solo de un link sin pago (lo resuelve el servicio de cobros): Getnet no tiene anulación de un intent
    monedas: ['ARS'],
    requierePagador: ['email', 'nombre', 'documento'],
    webhookFirmado: false,
    conexionConUnClic: false,
  });

  // ---- ids ----
  const idIntento = (intent, pago) => `wc:${intent}:${pago}`;
  const leerIdIntento = (id) => { const m = /^wc:([\w-]{1,64}):([\w-]{1,64})$/.exec(String(id || '')); return m ? { intent: m[1], pago: m[2] } : null; };
  const idSeguro = (id, campo = 'idExterno') => {
    const v = String(id || '').trim();
    if (!/^[\w-]{1,64}$/.test(v)) throw err('dato_invalido', 'El identificador de la operación de Getnet no es válido.', { campo });
    return encodeURIComponent(v);
  };

  // ---- normalización ----
  function medioDe(res = {}, pago = {}) {
    const metodo = String(res.payment_method || pago.payment_method || '').toUpperCase(), marca = res.brand || pago.brand || (pago.card && pago.card.brand) || null;
    if (!metodo && !marca) return null;
    const tipo = /DEBIT/.test(metodo) ? 'debito' : /CREDIT/.test(metodo) ? 'credito' : /TRANSFER/.test(metodo) ? 'transferencia' : marca ? 'credito' : 'otro';
    const num = res.card_number || res.masked_card || (pago.card && pago.card.number) || '';
    const cuotas = res.installments ?? res.number_installments ?? pago.number_installments ?? (pago.installment && pago.installment.number);
    return { tipo, marca: marca ? String(marca).toUpperCase() : null, ultimos4: String(num).replace(/\D/g, '').slice(-4) || null, cuotas: cuotas != null ? Number(cuotas) : null };
  }

  // Un intent de Web Checkout → los intentos de pago (CobroPasarela[]). [A CONFIRMAR EN SANDBOX] la forma de records tras un reintegro.
  function intentosDe(intent = {}) {
    const id = String(intent.payment_intent_id || intent.id || ''), estadoIntent = String(intent.status || '').toLowerCase();
    const importeIntent = pesos(intent.payment && intent.payment.amount), moneda = (intent.payment && intent.payment.currency) || 'ARS';
    const salida = [];
    for (const rec of intent.records || []) {
      const pago = rec.payment || {}, res = pago.result || rec.result || {};
      if (!res.payment_id) continue;
      const importe = pesos(pago.amount) ?? importeIntent;
      const reintegrado = pesos(res.refunded_amount ?? pago.refunded_amount ?? intent.refunded_amount) || 0;
      let original = res.status, cobrado = fueCobrado(res.status);
      // el reintegro o la anulación se ven en el estado del intent, no siempre en el record
      if (cobrado && ['canceled', 'cancelled', 'refunded', 'partially_refunded'].includes(estadoIntent)) original = estadoIntent;
      const r = estadoGetnet(original, { unPaso: true, importe, reintegrado, cobrado });
      const creado = fecha(res.transaction_datetime || pago.created_at || intent.created_at);
      salida.push({
        idExterno: idIntento(id, res.payment_id), referencia: intent.order_id ?? null,
        estado: r.estado, estadoOriginal: original != null ? String(original) : null, detalleOriginal: res.return_message || res.reason_message || null,
        importe, moneda,
        importeCapturado: ['aprobado', 'reintegro_parcial', 'reintegrado'].includes(r.estado) ? importe : 0,
        importeReintegrado: r.estado === 'reintegrado' && !reintegrado ? importe : reintegrado,
        medioPago: medioDe(res, pago),
        fechaCreacion: creado, fechaAprobacion: r.estado === 'aprobado' ? creado : null, fechaActualizacion: fecha(intent.updated_at) || creado,
        vencimientoAutorizacion: null, metodoGetnet: String(res.payment_method || pago.payment_method || 'CREDIT').toUpperCase(),
        ...(r.motivo ? { motivo: r.motivo } : {}), ...(r.anulacion ? { anulacion: true } : {}), ...(r.desconocido ? { estadoDesconocido: true } : {}),
        crudo: { payment_intent_id: id, status: intent.status, order_id: intent.order_id, record: rec },
      });
    }
    // link vencido o anulado sin ningún intento de pago: el cobro se cierra como cancelado
    if (!salida.length && ['expired', 'canceled', 'cancelled'].includes(estadoIntent)) {
      const ahora = reloj().toISOString();
      salida.push({ idExterno: null, referencia: intent.order_id ?? null, estado: 'cancelado', estadoOriginal: intent.status, detalleOriginal: estadoIntent === 'expired' ? 'link_vencido' : 'link_cancelado',
        importe: importeIntent, moneda, importeCapturado: 0, importeReintegrado: 0, medioPago: null, fechaCreacion: fecha(intent.created_at), fechaAprobacion: null,
        fechaActualizacion: ahora, vencimientoAutorizacion: null, ...(estadoIntent === 'expired' ? { motivo: 'vencido' } : {}), crudo: { payment_intent_id: id, status: intent.status, order_id: intent.order_id } });
    }
    return salida;
  }

  // Un pago de la API regional (GET /dpm/hub-payment-info/v1/payments/info/{payment_id}): pagos creados fuera de Web Checkout
  function normalizarPago(p = {}) {
    const pago = p.payment || {}, importe = pesos(p.amount ?? pago.amount);
    const r = estadoGetnet(p.status, { unPaso: !/PRE_AUTHORIZATION/i.test(pago.payment_method || ''), importe, cobrado: true });
    const creado = fecha(p.received_at || p.authorized_at || (p.records && p.records[0] && p.records[0].registered_at));
    return {
      idExterno: String(p.payment_id || ''), referencia: p.order_id ?? null, estado: r.estado, estadoOriginal: p.status || null, detalleOriginal: p.reason_message || null,
      importe, moneda: p.currency || 'ARS', importeCapturado: ['aprobado', 'reintegro_parcial', 'reintegrado'].includes(r.estado) ? importe : 0,
      importeReintegrado: r.estado === 'reintegrado' ? importe : 0, medioPago: medioDe(p, pago), fechaCreacion: creado, fechaAprobacion: r.estado === 'aprobado' ? fecha(p.authorized_at) || creado : null,
      fechaActualizacion: creado, vencimientoAutorizacion: null, metodoGetnet: String(pago.payment_method || p.payment_method || 'CREDIT').toUpperCase(),
      ...(r.desconocido ? { estadoDesconocido: true } : {}), crudo: p,
    };
  }

  const leerIntent = (cred, id) => llamar(cred, 'GET', `${RUTA_INTENT}/${idSeguro(id, 'idCheckout')}`);

  // ---- credenciales ----
  // Al guardar: si el suscriptor no definió usuario y clave de notificaciones, se generan (se conservan los ya guardados)
  function completarCredenciales(datos = {}, previos = {}) {
    const d = { ...datos };
    if (!d.usuarioWebhook) d.usuarioWebhook = previos.usuarioWebhook || `orq-${crypto.randomBytes(6).toString('hex')}`;
    if (!d.claveWebhook) d.claveWebhook = previos.claveWebhook || crypto.randomBytes(24).toString('base64url');
    return d;
  }
  function validarCredenciales(d = {}) {
    const errores = [], id = String(d.clientId || '').trim(), secreto = String(d.clientSecret || '').trim(), seller = String(d.sellerId || '').trim();
    if (!id) errores.push({ campo: 'clientId', mensaje: 'Falta el client ID de Getnet (se genera en el Portal de Getnet, Productos digitales > Integraciones).' });
    else if (!/^[\w.-]{6,128}$/.test(id)) errores.push({ campo: 'clientId', mensaje: 'El client ID de Getnet no tiene el formato esperado (letras, números y guiones, sin espacios).' });
    if (!secreto) errores.push({ campo: 'clientSecret', mensaje: 'Falta el client secret de Getnet.' });
    else if (!/^[\w.-]{6,256}$/.test(secreto)) errores.push({ campo: 'clientSecret', mensaje: 'El client secret de Getnet no tiene el formato esperado (letras, números y guiones, sin espacios).' });
    if (seller && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seller)) errores.push({ campo: 'sellerId', mensaje: 'El seller ID de Getnet es un identificador como 06f256c8-1bbf-42bf-93b4-ce2041bfb87e. Si no lo tenés, dejalo vacío.' });
    if (d.usuarioWebhook != null && !/^[\w.@-]{4,64}$/.test(String(d.usuarioWebhook))) errores.push({ campo: 'usuarioWebhook', mensaje: 'El usuario de notificaciones va de 4 a 64 caracteres: letras, números, punto, guion o arroba.' });
    if (d.claveWebhook != null && (String(d.claveWebhook).length < 12 || /[:\s]/.test(String(d.claveWebhook)))) errores.push({ campo: 'claveWebhook', mensaje: 'La clave de notificaciones tiene que tener al menos 12 caracteres, sin espacios ni dos puntos.' });
    return { valido: !errores.length, errores };
  }
  // Getnet no tiene un «quién soy»: pedir el token prueba el client ID y el secret; la cuenta sale del token (JWT con sellerId y nombre)
  async function probarCredenciales(cred) {
    const t = await cliente.token(cred, { renovar: true }), info = cliente.datosDelToken(t);
    const sellerId = cred.sellerId || info.sellerId || null;
    const detalle = { ambiente: cred.ambiente === 'produccion' ? 'produccion' : 'sandbox', ...(info.pais ? { pais: info.pais } : {}) };
    if (cred.sellerId && info.sellerId && cred.sellerId.toLowerCase() !== String(info.sellerId).toLowerCase()) detalle.advertencia = `El seller ID cargado no coincide con el del token (${info.sellerId}). Revisalo o dejalo vacío.`;
    return { ok: true, cuenta: { idCuenta: sellerId, nombre: info.nombre }, detalle };
  }

  // Suscribe los webhooks por API (uno por evento) con autenticación Basic. Se repite solo si cambió la URL, la cuenta o el usuario y clave.
  // [A CONFIRMAR EN SANDBOX] Getnet no envía webhooks en sandbox; tampoco está confirmado si estos eventos cubren los pagos de Web Checkout
  // (la integración de referencia los configura en el Portal: por eso usuario y clave se pueden definir a mano).
  async function configurarWebhooks(cred, { urlWebhook } = {}) {
    if (!/^https:\/\//i.test(String(urlWebhook || ''))) return { configurado: false, mensaje: 'La URL pública del orquestador no es https (URL_PUBLICA): Getnet no puede enviar avisos a esa dirección.' };
    if (!cred.usuarioWebhook || !cred.claveWebhook) return { configurado: false, mensaje: 'Faltan el usuario y la clave de notificaciones: volvé a guardar las credenciales.' };
    const t = await cliente.token(cred), sellerId = cred.sellerId || cliente.datosDelToken(t).sellerId;
    const huella = crypto.createHash('sha256').update([urlWebhook, sellerId, cred.usuarioWebhook, cred.claveWebhook].join('\n')).digest('hex');
    const previas = cred.suscripcionesWebhook || null;
    if (previas && previas.huella === huella) return { configurado: true, mensaje: 'Las notificaciones ya estaban suscriptas en Getnet.', eventos: previas.eventos };
    const ids = [];
    for (const event of EVENTOS) {
      const r = await llamar(cred, 'POST', '/webhooks/v1/subscriptions', { ...(sellerId ? { seller_id: sellerId } : {}), callback_url: urlWebhook, event,
        authentication_type: 'user_credentials', authentication_data: { user: cred.usuarioWebhook, password: cred.claveWebhook } });
      const id = r.subscription_id || r.id || (r.data && (r.data.subscription_id || r.data.id));
      if (id) ids.push(String(id));
    }
    for (const id of (previas && previas.ids) || []) { // las anteriores ya no sirven: se borran (si falla, Getnet seguirá avisando a la URL vieja)
      await llamar(cred, 'DELETE', `/webhooks/v1/subscriptions/${encodeURIComponent(id)}`).catch((e) => log.warn(`Getnet: no se pudo borrar la suscripción de webhook ${id}: ${e.mensaje || e.message}`));
    }
    return { configurado: true, mensaje: `Notificaciones suscriptas en Getnet (${EVENTOS.length} eventos).`, eventos: EVENTOS, datos: { suscripcionesWebhook: { huella, ids, eventos: EVENTOS } } };
  }

  // ---- cobros ----
  function validarPedido(p) {
    if (!(Number(p.importe) > 0)) throw err('importe_invalido', 'El importe tiene que ser mayor que cero.', { campo: 'importe' });
    if (!p.idCobro) throw err('dato_invalido', 'Falta el id del cobro.', { campo: 'idCobro' });
    if (String(p.idCobro).length > 36) throw err('dato_invalido', 'Getnet admite referencias de hasta 36 caracteres.', { campo: 'idCobro' });
    if (p.moneda && p.moneda !== 'ARS') throw err('operacion_no_soportada', 'Getnet está habilitado solo en ARS.', { campo: 'moneda' });
    const modo = p.modo || 'checkout';
    if (modo === 'token') throw err('operacion_no_soportada', 'Getnet no ofrece tokenizar la tarjeta en el navegador: su tokenización recibe el número de tarjeta en el servidor y exige certificación PCI. Usá el modo checkout (el link cobra con tarjeta).', { campo: 'modo' });
    if (modo === 'qr' || modo === 'point') throw err('operacion_no_soportada', 'Getnet cobra con QR y en terminal a través de Integrated POS, que todavía no está disponible en el orquestador (Getnet no publicó su configuración en la nube). Usá el modo checkout.', { campo: 'modo' });
    if (modo !== 'checkout') throw err('operacion_no_soportada', `Getnet no tiene el modo «${p.modo}». Usá checkout.`, { campo: 'modo' });
    if (p.captura === 'diferida') throw err('operacion_no_soportada', 'Con el link de pago Getnet cobra en un paso: no admite autorizar y capturar después.', { campo: 'captura' });
  }
  function cliente_(p) {
    const g = p.pagador || {};
    if (!g.email) throw err('dato_invalido', 'Getnet exige el email del pagador.', { campo: 'pagador.email' });
    if (!g.nombre) throw err('dato_invalido', 'Getnet exige el nombre del pagador.', { campo: 'pagador.nombre' });
    const doc = g.documento && g.documento.numero ? String(g.documento.numero).replace(/\D/g, '') : '';
    if (!doc) throw err('dato_invalido', 'Getnet exige el documento del pagador (DNI o CUIT).', { campo: 'pagador.documento' });
    const partes = String(g.nombre).trim().split(/\s+/), nombre = partes[0], apellido = partes.slice(1).join(' ') || partes[0];
    const tipo = String((g.documento && g.documento.tipo) || (doc.length === 11 ? 'CUIT' : 'DNI')).toUpperCase();
    return { customer_id: doc, first_name: nombre, last_name: apellido, name: `${nombre} ${apellido}`.trim(), email: g.email, document_type: tipo, document_number: doc,
      ...(g.telefono ? { phone_number: String(g.telefono).replace(/\D/g, '') } : {}) };
  }

  async function crearCobro(cred, p = {}) {
    validarPedido(p);
    // Getnet recibe el vencimiento en horas enteras: se redondea hacia abajo para que el link nunca dure más de lo pedido
    const horas = p.venceEn ? Math.floor((new Date(p.venceEn) - reloj()) / 3600e3) : VENCE_HORAS.porDefecto;
    if (!(horas >= 1 && horas <= VENCE_HORAS.maximo)) throw err('dato_invalido', `Para Getnet el vencimiento del link va de 1 hora a ${VENCE_HORAS.maximo / 24} días desde ahora.`, { campo: 'venceEn' });
    const total = centavos(p.importe), desc = String(p.descripcion || 'Cobro').slice(0, 100);
    const items = p.items && p.items.length
      ? p.items.map((i) => ({ product_type: 'physical_goods', title: String(i.titulo).slice(0, 100), description: String(i.titulo).slice(0, 100), value: centavos(i.precioUnitario), quantity: Number(i.cantidad) || 1 }))
      : [{ product_type: 'physical_goods', title: desc, description: desc, value: total, quantity: 1 }];
    const u = p.urlRetorno || {};
    const cuerpo = {
      mode: 'instant', order_id: String(p.idCobro),
      payment: { currency: 'ARS', amount: total },
      product: items,
      customer: cliente_(p),
      ...(u.exito || u.fallo ? { configurations: { ...(u.exito ? { success_url: u.exito } : {}), ...(u.fallo || u.exito ? { error_url: u.fallo || u.exito } : {}) } } : {}),
      pickup_store: false,
      expires_at: `${horas}h`,
    };
    const r = await llamar(cred, 'POST', RUTA_INTENT, cuerpo);
    if (!r.payment_intent_id || !r.redirect_url) throw err('pasarela_no_disponible', 'Getnet no devolvió el link de pago. Reintentá en unos minutos.', { detallePasarela: { campos: Object.keys(r) } });
    return { idCheckout: String(r.payment_intent_id), urlPago: r.redirect_url, venceEn: new Date(reloj().getTime() + horas * 3600e3).toISOString(), crudo: r };
  }

  // Getnet no busca por order_id: se consulta el intent del cobro (idCheckout, que el servicio pasa como tercer argumento)
  async function buscarPorReferencia(cred, referencia, { idCheckout } = {}) {
    if (!idCheckout) return [];
    return intentosDe(await leerIntent(cred, idCheckout)).filter((c) => c.referencia == null || String(c.referencia) === String(referencia));
  }
  async function consultarCobro(cred, idExterno) {
    const w = leerIdIntento(idExterno);
    if (!w) return normalizarPago(await llamar(cred, 'GET', `/dpm/hub-payment-info/v1/payments/info/${idSeguro(idExterno)}`));
    const c = intentosDe(await leerIntent(cred, w.intent)).find((x) => x.idExterno === idExterno);
    if (!c) throw err('cobro_no_encontrado', 'Getnet no tiene ese intento de pago en el link. Revisá el identificador.');
    return c;
  }

  async function capturar() {
    throw err('operacion_no_soportada', 'Getnet cobra el link de pago en un paso: no hay nada que capturar.');
  }
  async function cancelar(cred, idExterno) {
    const c = await consultarCobro(cred, idExterno);
    if (c.estado === 'aprobado') throw err('estado_no_permite_operacion', 'El cobro ya está aprobado: usá el reintegro (el mismo día Getnet lo anula).');
    if (c.estado === 'pendiente') throw err('estado_no_permite_operacion', 'Getnet no permite anular un pago en proceso: esperá a que se resuelva o a que venza el link.');
    throw err('estado_no_permite_operacion', `El cobro está ${c.estado}: no hay nada que cancelar.`);
  }

  async function reintegrar(cred, idExterno, { importe, claveIdempotencia } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a reintegrar tiene que ser mayor que cero.', { campo: 'importe' });
    const c = await consultarCobro(cred, idExterno);
    if (!['aprobado', 'reintegro_parcial'].includes(c.estado)) throw err('estado_no_permite_operacion', `Solo se reintegra un cobro aprobado; este está ${c.estado}.`);
    const disponible = redondeo(c.importe - (c.importeReintegrado || 0)), parcial = importe != null && centavos(importe) < centavos(disponible);
    if (importe != null && centavos(importe) > centavos(disponible)) throw err('importe_invalido', `No se puede reintegrar más de lo disponible (${disponible.toFixed(2)}).`, { campo: 'importe' });
    if (parcial && c.fechaCreacion && diaAR(c.fechaCreacion) === diaAR(reloj())) throw err('estado_no_permite_operacion', 'Getnet no permite reintegros parciales el mismo día del pago (antes del cierre solo anula el total). Podés anularlo completo hoy o hacer el parcial desde mañana.');
    if (c.estado === 'reintegro_parcial') throw err('operacion_no_soportada', 'Getnet admite un solo reintegro parcial por cobro desde el orquestador. El resto devolvelo desde el Portal de Getnet.');
    const w = leerIdIntento(c.idExterno), pagoId = w ? w.pago : c.idExterno;
    const monto = parcial ? redondeo(importe) : disponible;
    const r = await llamar(cred, 'POST', '/dpm/payments-gwproxy/v2/payments/cancel', {
      idempotency_key: claveIdempotencia || crypto.randomUUID(), payment_id: pagoId, payment_method: c.metodoGetnet || 'CREDIT', ...(parcial ? { amount: centavos(monto) } : {}),
    });
    if (String(r.status || '').toUpperCase() === 'DENIED') throw err('estado_no_permite_operacion', `Getnet rechazó la devolución: ${[r.reason_code, r.reason_message].filter(Boolean).join(' · ') || 'sin detalle'}.`, { detallePasarela: r });
    let despues = await consultarCobro(cred, c.idExterno);
    // si la consulta todavía no refleja la devolución, se toma lo que respondió Getnet (CANCELED)
    if (despues.estado === 'aprobado') despues = { ...despues, estado: parcial ? 'reintegro_parcial' : 'reintegrado', estadoOriginal: r.status || despues.estadoOriginal, importeReintegrado: redondeo((c.importeReintegrado || 0) + monto) };
    return { idReintegro: r.custom_key || null, importe: monto, cobro: despues, crudo: r };
  }

  // ---- webhooks ----
  // Getnet se autentica con Basic (usuario y clave que le dimos al suscribir); se compara en tiempo constante.
  function validarWebhook(cred, { headers = {} } = {}) {
    if (!cred || !cred.usuarioWebhook || !cred.claveWebhook) return { valido: false, motivo: 'La credencial no tiene usuario y clave de notificaciones' };
    const m = /^Basic\s+(.+)$/i.exec(String(headers.authorization || headers.Authorization || ''));
    if (!m) return { valido: false, motivo: 'Aviso sin autenticación Basic' };
    const llegó = crypto.createHash('sha256').update(m[1].trim()).digest(), esperado = crypto.createHash('sha256').update(Buffer.from(`${cred.usuarioWebhook}:${cred.claveWebhook}`).toString('base64')).digest();
    return crypto.timingSafeEqual(llegó, esperado) ? { valido: true } : { valido: false, motivo: 'Usuario o clave de notificaciones incorrectos' };
  }
  // [A CONFIRMAR EN SANDBOX] la forma exacta del aviso: se aceptan los campos de Web Checkout (payment_intent_id, order_id) y de la API regional (payment_id)
  function normalizarWebhook({ body = {} } = {}) {
    const b = body && typeof body === 'object' ? (body.data && typeof body.data === 'object' && !body.order_id && !body.payment_id && !body.payment_intent_id ? body.data : body) : {};
    const intent = b.payment_intent_id || null, pago = b.payment_id || (b.payment && b.payment.payment_id) || null, ref = b.order_id || null;
    if (!intent && !pago && !ref) return null;
    const evento = String(body.event || body.event_type || b.event || b.event_type || ''), estado = b.status || (b.payment && b.payment.status) || null;
    const tipoRecurso = /CHARGEBACK/i.test(evento) ? 'contracargo' : /REFUND|CANCEL/i.test(evento) ? 'reintegro' : 'pago';
    return { tipoRecurso, idExterno: intent && pago ? idIntento(intent, pago) : pago ? String(pago) : null, referencia: ref != null ? String(ref) : null,
      idEventoPasarela: body.event_id || body.id || `${intent || pago || ref}:${estado || ''}:${evento}`, pistaEstado: estado != null ? String(estado) : null };
  }

  return {
    id: 'getnet', nombre: 'Getnet',
    capacidades, camposCredenciales: () => CAMPOS.map((c) => ({ ...c })),
    completarCredenciales, validarCredenciales, probarCredenciales, configurarWebhooks,
    crearCobro, consultarCobro, buscarPorReferencia, capturar, cancelar, reintegrar,
    validarWebhook, normalizarWebhook, codigoRespuestaWebhook: 204,
    mejorIntento, _intentosDe: intentosDe, _cliente: cliente,
  };
};
