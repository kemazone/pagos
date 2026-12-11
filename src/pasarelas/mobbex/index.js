// Adaptador de Mobbex (contrato: docs/INTERFAZ-PASARELAS.md §3; hallazgos verificados en mobbex.dev el 11/12/2026).
// Sin estado propio del suscriptor: recibe las credenciales ya descifradas como primer argumento y devuelve cobros normalizados.
//   modo checkout  POST /p/checkout: link de pago alojado por Mobbex (también embebible). Con captura diferida usa intent payment.2-step
//                  (solo crédito, se captura dentro de 15 días corridos). idCheckout = id del checkout; las operaciones se buscan por reference.
//   modo qr        POST /p/payment_code: QR dinámico interoperable (vale 10 minutos). Esos pagos no admiten reintegro ni anulación por API.
//   modo point     POST /p/pos/{dispositivo}/operation: el cobro se envía a la terminal (en modo ESCLAVO). Mobbex no devuelve el id de la
//                  operación al crearla: el idExterno provisorio es «pos:<dispositivo>:<referencia>» hasta que aparece la operación.
//   modo token     no: la tokenización de Mobbex recibe la tarjeta en nuestro servidor y exige PCI (el orquestador nunca toca tarjetas).
// Mobbex no tiene clave de idempotencia: reference = id del cobro, y Mobbex no admite dos operaciones pagadas con la misma (§8).
// Webhooks sin firma: la URL lleva el token secreto de la credencial y el cuerpo nunca se toma como verdad (se consulta la operación).
const { crearCliente } = require('./cliente');
const crearDevConnect = require('./devconnect');
const { fabrica } = require('../errores');
const { estadoMobbex, mejorIntento, redondeo } = require('./estados');
const err = fabrica('mobbex');

const monto = (n) => Math.round(Number(n) * 100) / 100;
const fecha = (f) => { if (f == null || f === '') return null; const d = new Date(typeof f === 'string' && /^\d+$/.test(f) ? Number(f) : f); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
// Día calendario en Argentina (UTC−3, sin horario de verano): Mobbex no permite reintegros parciales el mismo día del pago
const diaAR = (d) => new Date(new Date(d).getTime() - 3 * 3600e3).toISOString().slice(0, 10);
const VENCE_AUTORIZACION_DIAS = 15;
// Medios cuyos pagos no admiten reintegro ni anulación por API (https://mobbex.dev/devoluciones)
const SIN_REINTEGRO = /qr|debin|pix|binance|cash|efectivo|rapipago|pago\s?f[aá]cil|cobro\s?express/i;

const CAMPOS = [
  { campo: 'accessToken', obligatorio: true, secreto: true, etiqueta: 'Access token', ayuda: 'Lo más simple es «Conectar con Mobbex». A mano: es el access token de tu comercio que da Mobbex para tu integración.' },
  { campo: 'apiKey', obligatorio: false, secreto: true, etiqueta: 'API key', ayuda: 'Solo si integrás con tu propia aplicación de Mobbex. Si la dejás vacía se usa la aplicación del orquestador.' },
  // datos del comercio que entrega Dev Connect; se borran si se carga un token a mano
  { campo: 'cuit', obligatorio: false, secreto: false, interno: true, deConexion: true },
  { campo: 'nombreComercio', obligatorio: false, secreto: false, interno: true, deConexion: true },
];

module.exports = function crear({ http = (...a) => fetch(...a), reloj = () => new Date(), log = console, config = {} } = {}) {
  const llamar = crearCliente({ http, log, config });
  const devConnect = crearDevConnect({ llamar, reloj, config });
  const apiKeyAplicacion = () => config.apiKey || process.env.MOBBEX_API_KEY || '';

  const capacidades = () => ({
    modos: ['checkout', 'qr', 'point'],
    dispositivos: { qr: true, point: true, gestion: false },
    captura: { diferida: true, parcial: true, venceEnDias: VENCE_AUTORIZACION_DIAS },
    reintegro: { total: true, parcial: true, multiplesParciales: true, mismoDiaParcial: false },
    cancelacion: true,
    monedas: ['ARS'],
    requierePagador: ['email', 'nombre', 'documento'],
    webhookFirmado: false,
    conexionConUnClic: devConnect.disponible(),
  });

  // ---- ids ----
  // «pos:<dispositivo>:<referencia>»: cobro enviado a una terminal cuya operación todavía no se conoce
  const idPos = (dispositivo, referencia) => `pos:${encodeURIComponent(dispositivo)}:${encodeURIComponent(referencia)}`;
  const leerIdPos = (id) => { const m = /^pos:([^:]+):([^:]+)$/.exec(String(id || '')); return m ? { dispositivo: decodeURIComponent(m[1]), referencia: decodeURIComponent(m[2]) } : null; };
  const idOperacion = (id) => {
    const v = String(id || '').trim();
    if (!/^[\w-]{3,64}$/.test(v)) throw err('dato_invalido', 'El identificador de la operación de Mobbex no es válido.', { campo: 'idExterno' });
    return encodeURIComponent(v);
  };

  // ---- normalización ----
  // Acepta las dos formas que muestra Mobbex: el detalle (data.transaction.payment) y la fila del listado (plana, status como texto)
  function normalizar(x = {}) {
    const t = x.transaction || {}, p = t.payment || x.payment || x;
    const st = p.status && typeof p.status === 'object' ? p.status : { code: p.status ?? x.status };
    const src = p.source || x.source || {}, fuente = { name: src.name || x.sourceName || null, type: src.type || x.sourceType || null, reference: src.reference || x.sourceReference || null, number: src.number || x.card_number || null, installment: src.installment || null };
    const importe = redondeo(p.total ?? x.total);
    const childs = x.childs || p.childs || t.childs || [];
    const reintegrosHijos = childs.filter((c) => /refund|devol/i.test(String(c.operation && c.operation.type ? c.operation.type : c.operation || ''))).reduce((s, c) => s + Number(c.total || 0), 0);
    const codigo = st.code != null ? String(st.code) : null;
    let reintegrado = redondeo(reintegrosHijos);
    if (codigo === '602') reintegrado = importe;
    const r = estadoMobbex(codigo, { importe, reintegrado });
    const moneda = (p.currency && typeof p.currency === 'object' ? p.currency.code : p.currency || x.currency) || 'ARS';
    const operacion = (p.operation && p.operation.type) || (typeof x.operation === 'string' ? x.operation : null);
    const ult = fuente.number ? String(fuente.number).replace(/\D/g, '').slice(-4) || null : null;
    const creado = fecha(p.created ?? x.created), cuotas = fuente.installment && fuente.installment.count != null ? Number(fuente.installment.count) : x.installment_count != null ? Number(x.installment_count) : null;
    return {
      idExterno: String(p.id || x.uid || x.id || x._id || ''), referencia: p.reference ?? x.reference ?? null,
      estado: r.estado, estadoOriginal: codigo, detalleOriginal: st.text || st.message || null,
      importe, moneda: /^[A-Z]{3}$/.test(moneda) ? moneda : 'ARS',
      importeCapturado: ['aprobado', 'reintegro_parcial', 'reintegrado'].includes(r.estado) ? importe : 0,
      importeReintegrado: r.estado === 'reintegrado' && !reintegrado ? importe : reintegrado,
      medioPago: fuente.name || fuente.type ? { tipo: tipoMedio(fuente), marca: fuente.name || null, ultimos4: ult, cuotas } : null,
      fechaCreacion: creado, fechaAprobacion: r.estado === 'aprobado' ? fecha(p.updated ?? x.updated) || creado : null, fechaActualizacion: fecha(p.updated ?? x.updated) || creado,
      vencimientoAutorizacion: r.estado === 'autorizado' && creado ? new Date(new Date(creado).getTime() + VENCE_AUTORIZACION_DIAS * 864e5).toISOString() : null,
      operacionMobbex: operacion, medioReferencia: fuente.reference,
      ...(r.motivo ? { motivo: r.motivo } : {}), ...(r.anulacion ? { anulacion: true } : {}), ...(r.mantener ? { mantenerEstado: true } : {}), ...(r.desconocido ? { estadoDesconocido: true } : {}),
      crudo: x,
    };
  }
  function tipoMedio(f) {
    const t = String(f.type || '').toLowerCase(), ref = `${f.reference || ''} ${f.name || ''}`;
    if (/qr|wallet|billetera/i.test(ref) || t === 'wallet') return 'billetera';
    if (t === 'cash' || /efectivo|rapipago|pago\s?f[aá]cil/i.test(ref)) return 'efectivo';
    if (/debin|transfer|pix/i.test(ref) || t === 'bank' || t === 'transfer') return 'transferencia';
    if (t === 'card') return /d[eé]bito|debit|maestro|electron/i.test(ref) ? 'debito' : 'credito';
    return 'otro';
  }
  const datos = (r) => (r && r.data !== undefined ? r.data : r) || {};
  const leer = async (cred, id) => normalizar(datos(await llamar(cred, 'GET', `/p/operations/${idOperacion(id)}`)));

  // ---- credenciales ----
  function validarCredenciales(d = {}) {
    const errores = [], token = String(d.accessToken || '').trim(), key = String(d.apiKey || '').trim();
    if (!token) errores.push({ campo: 'accessToken', mensaje: 'Falta el access token de Mobbex. Conectá la cuenta con «Conectar con Mobbex» o pegá el token de tu comercio.' });
    else if (!/^[\w.-]{10,}$/.test(token)) errores.push({ campo: 'accessToken', mensaje: 'El access token de Mobbex no tiene el formato esperado (letras, números y guiones, sin espacios).' });
    if (key && !/^[\w.-]{10,}$/.test(key)) errores.push({ campo: 'apiKey', mensaje: 'La API key de Mobbex no tiene el formato esperado (letras, números y guiones, sin espacios).' });
    if (!key && !apiKeyAplicacion()) errores.push({ campo: 'apiKey', mensaje: 'Este servidor no tiene una aplicación de Mobbex configurada: cargá la API key de tu propia aplicación de Mobbex.' });
    return { valido: !errores.length, errores };
  }
  // Mobbex no tiene un «quién soy»: se prueba listando una operación; la cuenta sale de lo que entregó Dev Connect
  async function probarCredenciales(cred) {
    await llamar(cred, 'GET', '/p/entity/operations?page=0&limit=1');
    return { ok: true, cuenta: { idCuenta: cred.cuit || null, nombre: cred.nombreComercio || null }, detalle: { aplicacion: cred.apiKey ? 'propia' : 'orquestador' } };
  }

  // ---- cobros ----
  function validarPedido(p) {
    if (!(Number(p.importe) > 0)) throw err('importe_invalido', 'El importe tiene que ser mayor que cero.', { campo: 'importe' });
    if (!p.idCobro) throw err('dato_invalido', 'Falta el id del cobro.', { campo: 'idCobro' });
    if (p.moneda && p.moneda !== 'ARS') throw err('operacion_no_soportada', 'Mobbex está habilitado solo en ARS.', { campo: 'moneda' });
    const modo = p.modo || 'checkout';
    if (modo === 'token') throw err('operacion_no_soportada', 'Mobbex no permite cobrar con tarjeta tokenizada sin certificación PCI. Usá el modo checkout: el link (o el checkout embebido) cobra con tarjeta.', { campo: 'modo' });
    if (!capacidades().modos.includes(modo)) throw err('operacion_no_soportada', `Mobbex no tiene el modo «${p.modo}». Usá ${capacidades().modos.join(', ')}.`, { campo: 'modo' });
  }
  function cliente(p, { documento }) {
    const g = p.pagador || {};
    if (!g.email) throw err('dato_invalido', 'Mobbex exige el email del pagador.', { campo: 'pagador.email' });
    if (!g.nombre) throw err('dato_invalido', 'Mobbex exige el nombre del pagador.', { campo: 'pagador.nombre' });
    const doc = g.documento && g.documento.numero ? String(g.documento.numero).replace(/\D/g, '') : '';
    if (documento && !doc) throw err('dato_invalido', 'Mobbex exige el documento del pagador (DNI o CUIT) para el checkout.', { campo: 'pagador.documento' });
    return { email: g.email, name: g.nombre, ...(doc ? { identification: doc } : {}) };
  }
  const minutosHasta = (venceEn, def) => (venceEn ? Math.round((new Date(venceEn) - reloj()) / 60e3) : def);

  async function crearCobro(cred, p = {}) {
    validarPedido(p);
    const modo = p.modo || 'checkout', ref = String(p.idCobro), desc = String(p.descripcion || 'Cobro').slice(0, 150), test = p.ambiente ? p.ambiente !== 'produccion' : cred.ambiente !== 'produccion';
    const intent = p.captura === 'diferida' ? 'payment.2-step' : 'payment.v2';
    if (modo === 'checkout') {
      const min = minutosHasta(p.venceEn, 60);
      if (!(min >= 1)) throw err('dato_invalido', 'El vencimiento del link tiene que ser posterior a ahora.', { campo: 'venceEn' });
      const items = p.items && p.items.length ? p.items.map((i) => ({ description: String(i.titulo).slice(0, 150), quantity: Number(i.cantidad) || 1, total: monto(Number(i.precioUnitario) * (Number(i.cantidad) || 1)) })) : undefined;
      const r = await llamar(cred, 'POST', '/p/checkout', {
        total: monto(p.importe), currency: 'ARS', reference: ref, description: desc, test, intent, timeout: min,
        return_url: (p.urlRetorno && p.urlRetorno.exito) || undefined, webhook: p.urlWebhook || undefined,
        customer: cliente(p, { documento: true }), ...(items ? { items } : {}),
      });
      const d = datos(r);
      return { idCheckout: d.id != null ? String(d.id) : null, urlPago: d.url || null, venceEn: new Date(reloj().getTime() + min * 60e3).toISOString(), crudo: r };
    }
    if (p.captura === 'diferida' && modo === 'qr') throw err('operacion_no_soportada', 'Con QR Mobbex cobra en un paso.', { campo: 'captura' });
    if (modo === 'qr') {
      const q = p.qr || {};
      if (q.tipo && q.tipo !== 'dinamico') throw err('operacion_no_soportada', 'Con Mobbex solo se puede generar un QR dinámico por API. El QR estático se descarga de la consola de Mobbex (Puntos de venta).', { campo: 'qr.tipo' });
      const r = await llamar(cred, 'POST', '/p/payment_code', { total: monto(p.importe).toFixed(2), reference: ref, sourceReference: 'arg.qr.prisma', webhook: p.urlWebhook || undefined, ...(p.pagador && p.pagador.email ? { email: p.pagador.email } : {}) });
      // [A CONFIRMAR EN PRUEBAS] Mobbex no documenta la forma de la respuesta: se toma el texto del QR y el id de los nombres más probables
      const d = datos(r), qr = d.text || d.qr || d.code || d.qrText || d.data || null;
      return { idCheckout: d.id != null ? String(d.id) : d.uid != null ? String(d.uid) : null, qr: typeof qr === 'string' ? qr : null, urlPago: d.url || d.image || null,
        venceEn: new Date(reloj().getTime() + 10 * 60e3).toISOString(), crudo: r };
    }
    // point
    const t = p.point || {};
    if (!t.terminal) throw err('dato_invalido', 'Para cobrar con una terminal de Mobbex indicá point.terminal: la referencia que muestra la terminal o su número de serie con el prefijo de la marca (por ejemplo ING:…).', { campo: 'point.terminal' });
    const min = minutosHasta(p.venceEn, 15);
    if (!(min >= 1 && min <= 180)) throw err('dato_invalido', 'Para Point el vencimiento tiene que estar entre 1 y 180 minutos desde ahora.', { campo: 'venceEn' });
    const r = await llamar(cred, 'POST', `/p/pos/${encodeURIComponent(t.terminal)}/operation`, {
      total: monto(p.importe), currency: 'ARS', reference: ref, description: desc, test, intent, timeout: min, webhook: p.urlWebhook || undefined, customer: cliente(p, { documento: false }),
    });
    const id = idPos(t.terminal, ref), ahora = reloj().toISOString();
    const cobro = { idExterno: id, referencia: ref, estado: 'pendiente', estadoOriginal: null, detalleOriginal: 'enviado_a_terminal', importe: monto(p.importe), moneda: 'ARS', importeCapturado: 0, importeReintegrado: 0,
      medioPago: null, fechaCreacion: ahora, fechaAprobacion: null, fechaActualizacion: ahora, vencimientoAutorizacion: null, crudo: r };
    return { idExterno: id, venceEn: new Date(reloj().getTime() + min * 60e3).toISOString(), cobro, crudo: r };
  }

  async function buscarPorReferencia(cred, referencia) {
    const r = await llamar(cred, 'GET', `/p/entity/operations?page=0&limit=50&reference=${encodeURIComponent(referencia)}`);
    const d = datos(r), filas = Array.isArray(d) ? d : d.docs || d.operations || d.results || d.data || [];
    return filas.map(normalizar).filter((c) => c.referencia == null || String(c.referencia) === String(referencia));
  }
  // Un cobro en terminal sin operación todavía: si ya apareció por referencia se devuelve esa; si no, sigue pendiente
  async function consultarPos(cred, pos, id) {
    const m = mejorIntento(await buscarPorReferencia(cred, pos.referencia));
    if (m) return m;
    const ahora = reloj().toISOString();
    return { idExterno: id, referencia: pos.referencia, estado: 'pendiente', estadoOriginal: null, detalleOriginal: 'enviado_a_terminal', importe: null, moneda: 'ARS', importeCapturado: 0, importeReintegrado: 0,
      medioPago: null, fechaCreacion: null, fechaAprobacion: null, fechaActualizacion: ahora, vencimientoAutorizacion: null, crudo: null };
  }
  const consultarCobro = (cred, idExterno) => { const pos = leerIdPos(idExterno); return pos ? consultarPos(cred, pos, idExterno) : leer(cred, idExterno); };
  // Las operaciones de capturar, cancelar y reintegrar necesitan la operación real
  async function operacion(cred, idExterno) {
    const pos = leerIdPos(idExterno);
    if (!pos) return leer(cred, idExterno);
    const c = await consultarPos(cred, pos, idExterno);
    if (leerIdPos(c.idExterno)) throw err('estado_no_permite_operacion', 'El cobro todavía está en la terminal y no tiene una operación en Mobbex.');
    return c;
  }

  async function capturar(cred, idExterno, { importe } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a capturar tiene que ser mayor que cero.', { campo: 'importe' });
    const c = await operacion(cred, idExterno);
    if (c.estado !== 'autorizado') throw err('estado_no_permite_operacion', `Solo se captura un cobro autorizado; este está ${c.estado}.`);
    if (c.vencimientoAutorizacion && new Date(c.vencimientoAutorizacion) < reloj()) throw err('estado_no_permite_operacion', `La autorización venció: Mobbex permite capturar hasta ${VENCE_AUTORIZACION_DIAS} días corridos después.`);
    if (importe != null && monto(importe) > c.importe) throw err('importe_invalido', `No se puede capturar más de lo autorizado (${c.importe.toFixed(2)}).`, { campo: 'importe' });
    await llamar(cred, 'POST', `/p/operations/${idOperacion(c.idExterno)}/capture`, { total: importe != null ? monto(importe) : c.importe });
    return leer(cred, c.idExterno);
  }

  async function cancelar(cred, idExterno) {
    const pos = leerIdPos(idExterno);
    if (pos) { // aborta lo que esté en curso en la terminal (una operación a la vez)
      const previa = await consultarPos(cred, pos, idExterno);
      if (!leerIdPos(previa.idExterno)) return cancelar(cred, previa.idExterno);
      const r = await llamar(cred, 'DELETE', `/p/pos/${encodeURIComponent(pos.dispositivo)}/operation`);
      const despues = await consultarPos(cred, pos, idExterno);
      if (!leerIdPos(despues.idExterno)) return despues; // la terminal llegó a cobrar: lo dice la operación
      return { ...despues, estado: 'cancelado', detalleOriginal: 'cancelado_en_terminal', crudo: r };
    }
    const c = await leer(cred, idExterno);
    if (c.estado === 'autorizado') { // liberar una autorización = anulación total
      await llamar(cred, 'GET', `/p/operations/${idOperacion(c.idExterno)}/refund`);
      return leer(cred, c.idExterno);
    }
    if (c.estado === 'pendiente') throw err('estado_no_permite_operacion', 'Mobbex no permite anular un pago pendiente: vence solo si el comprador no paga.');
    throw err('estado_no_permite_operacion', c.estado === 'aprobado' ? 'El cobro ya está aprobado: usá el reintegro.' : `El cobro está ${c.estado}: no hay nada que cancelar.`);
  }

  async function reintegrar(cred, idExterno, { importe } = {}) {
    if (importe != null && !(Number(importe) > 0)) throw err('importe_invalido', 'El importe a reintegrar tiene que ser mayor que cero.', { campo: 'importe' });
    const c = await operacion(cred, idExterno);
    if (!['aprobado', 'reintegro_parcial'].includes(c.estado)) throw err('estado_no_permite_operacion', `Solo se reintegra un cobro aprobado; este está ${c.estado}.`);
    if (SIN_REINTEGRO.test(`${c.medioReferencia || ''} ${(c.medioPago && c.medioPago.marca) || ''}`) || (c.medioPago && c.medioPago.tipo === 'efectivo'))
      throw err('operacion_no_soportada', 'Mobbex no permite reintegrar por API los pagos con QR interoperable, efectivo, Debin, Pix o Binance. La devolución se hace por fuera de la pasarela.');
    const disponible = redondeo(c.importe - c.importeReintegrado), parcial = importe != null && monto(importe) < disponible;
    if (importe != null && monto(importe) > disponible + 0.004) throw err('importe_invalido', `No se puede reintegrar más de lo disponible (${disponible.toFixed(2)}).`, { campo: 'importe' });
    if (parcial && c.fechaCreacion && diaAR(c.fechaCreacion) === diaAR(reloj())) throw err('estado_no_permite_operacion', 'Mobbex no permite reintegros parciales el mismo día del pago. Podés anularlo completo hoy o hacer el parcial desde mañana.');
    const ruta = `/p/operations/${idOperacion(c.idExterno)}/refund`;
    const r = parcial || c.estado === 'reintegro_parcial' ? await llamar(cred, 'POST', ruta, { total: parcial ? monto(importe) : disponible }) : await llamar(cred, 'GET', ruta);
    const despues = await leer(cred, c.idExterno);
    // 601 = anulación del mismo día de un cobro que estaba aprobado: para el cobro es un reintegro total
    const cobro = despues.anulacion ? { ...despues, estado: 'reintegrado', importeReintegrado: despues.importe } : despues;
    return { idReintegro: null, importe: parcial ? monto(importe) : disponible, cobro, crudo: r }; // Mobbex no separa el reintegro de la operación
  }

  // ---- webhooks ----
  // Sin firma (§10): la protección es el token secreto de la URL, y el servicio confirma siempre el estado con consultarCobro
  const validarWebhook = (cred) => (cred ? { valido: true, motivo: 'Mobbex no firma los avisos: se valida por el token de la URL y se consulta la operación' } : { valido: false, motivo: 'Sin credencial' });
  function normalizarWebhook({ body = {} } = {}) {
    let b = body || {};
    if (typeof b.data === 'string') { try { b = { ...b, data: JSON.parse(b.data) }; } catch { return null; } } // por si llega como formulario
    if (!['checkout', 'pos'].includes(b.type)) return null; // subscription:execution y otros: no son cobros del orquestador
    const pg = (b.data && b.data.payment) || {}, code = pg.status && typeof pg.status === 'object' ? pg.status.code : pg.status;
    if (!pg.id && !pg.reference) return null;
    return { tipoRecurso: 'pago', idExterno: pg.id ? String(pg.id) : null, referencia: pg.reference != null ? String(pg.reference) : null,
      idEventoPasarela: pg.id ? `${pg.id}:${code ?? ''}:${pg.updated || pg.created || ''}` : null, pistaEstado: code != null ? String(code) : null };
  }

  return {
    id: 'mobbex', nombre: 'Mobbex',
    capacidades, camposCredenciales: () => CAMPOS.map((c) => ({ ...c })),
    validarCredenciales, probarCredenciales,
    crearCobro, consultarCobro, buscarPorReferencia, capturar, cancelar, reintegrar,
    validarWebhook, normalizarWebhook,
    mejorIntento, oauth: devConnect,
  };
};
