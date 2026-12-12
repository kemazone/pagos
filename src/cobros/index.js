// Servicio de cobros (docs/INTERFAZ-PASARELAS.md §7 a §12). Une la API, los adaptadores, el registro de eventos y los webhooks.
// Reglas:
// - El estado de un cobro SOLO cambia a través de un evento (aplicar → registrarEvento): evento y cobro se escriben en la misma
//   transacción, con control de versión; si otro proceso ganó, se relee y se recalcula. Si nada cambió, no hay evento.
// - La pasarela es la fuente de verdad: el estado sale siempre de una consulta (o de la respuesta de la operación), nunca del aviso.
// - Idempotencia hacia la pasarela (§8.2): las claves que viajan se derivan de la Idempotency-Key del suscriptor con UUID v5.
//   El id del cobro también se deriva de esa clave: si la pasarela no respondió, el reintento con la misma clave encuentra el
//   mismo cobro y averigua qué pasó, en lugar de crear otro.
// - Tiempo agotado o 5xx en algo que mueve dinero: el cobro queda «incierto» y no se reintenta a ciegas; se consulta por referencia.
const crypto = require('crypto');
const { Op } = require('sequelize');
const E = require('../entities');
const tenant = require('../tenant');
const registro = require('../pasarelas/registro');
const C = require('../credenciales');
const salientes = require('../webhooks-salientes');
const formato = require('./formato');
const { esperada, mejorIntento, PERMITE } = require('./estados');
const { sanear } = require('../pasarelas/errores');
const { ErrorApi } = require('../middleware/errores');

// ---- utilidades ----
// UUID v5 (RFC 4122) con un espacio de nombres propio del orquestador
const ESPACIO = Buffer.from('6f1f2a1c5b0e4d7a9c3e8b2d4f6a1c3e', 'hex');
function uuidv5(texto) {
  const h = crypto.createHash('sha1').update(Buffer.concat([ESPACIO, Buffer.from(String(texto), 'utf8')])).digest();
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const derivar = (clave, tipo) => uuidv5(`${tenant.suscriptorActual()}:${clave}:${tipo}`);
const monto = (n) => Math.round(Number(n) * 100) / 100;
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(sanear(v)));
const enTransaccion = (fn) => (E.sequelize && typeof E.sequelize.transaction === 'function' ? E.sequelize.transaction((t) => fn(t)) : fn(undefined));
// Errores de pasarela con el formato único de la API
const api = (e) => (e && e.name === 'ErrorPasarela' ? new ErrorApi(e.status, e.codigo, e.mensaje, { campo: e.campo || undefined, pasarela: e.pasarela || undefined, detallePasarela: e.detallePasarela || undefined }) : e);
// ¿La pasarela pudo haber hecho la operación aunque respondió con error? (§8.2)
const esIncierto = (e) => !!(e && e.name === 'ErrorPasarela' && ['pasarela_tiempo_agotado', 'pasarela_no_disponible'].includes(e.codigo));
const errorIncierto = (e, cobro, que) => new ErrorApi(e.status || 504, e.codigo || 'pasarela_tiempo_agotado',
  `${registro.obtener(cobro.pasarela).nombre} no respondió y no sabemos si ${que}. El cobro ${cobro.id} quedó marcado como incierto: consultalo con GET /api/v1/cobros/${cobro.id} o repetí el pedido con la misma Idempotency-Key (no uses una nueva).`,
  { pasarela: cobro.pasarela, cobro: { id: cobro.id, estado: cobro.estado, incierto: true } });
const noExiste = () => new ErrorApi(404, 'cobro_inexistente', 'No existe ese cobro. Revisá el id (lo devolvió POST /api/v1/cobros) o buscalo en GET /api/v1/cobros.');
const invalido = (campo, mensaje) => new ErrorApi(400, 'dato_invalido', mensaje, { campo });
async function marcarCredencial(credencialId, e) {
  if (!e || e.codigo !== 'credenciales_invalidas') return;
  const f = await E.CredencialPasarela.findByPk(credencialId).catch(() => null);
  if (f) await C.marcarError(f, e).catch(() => {});
}

// ---- registro de eventos ----
// construir(cobro) → null (nada que hacer) | { soloDatos } (sin evento: p. ej. la hora de la última consulta) | { cambios, evento }
async function registrarEvento(cobroId, construir, { intentos = 3 } = {}) {
  for (let i = 0; i < intentos; i++) {
    const cobro = await E.Cobro.findByPk(cobroId);
    if (!cobro) throw noExiste();
    const r = construir(cobro);
    if (!r) return { cobro, evento: null };
    if (r.soloDatos) { await E.Cobro.update(r.soloDatos, { where: { id: cobro.id } }); return { cobro: await E.Cobro.findByPk(cobroId), evento: null }; }
    const v = cobro.version || 0, previo = formato.plano(cobro);
    const hecho = await enTransaccion(async (transaction) => {
      const [n] = await E.Cobro.update({ ...r.cambios, version: v + 1 }, { where: { id: cobro.id, version: v }, transaction });
      if (!n) return null; // otro proceso cambió el cobro: se relee y se recalcula
      const evento = await E.EventoCobro.create({ CobroId: cobro.id, secuencia: v + 1, estadoAnterior: previo.estado, estadoNuevo: r.cambios.estado || previo.estado, ...r.evento }, { transaction });
      const entregas = await salientes.encolar(evento, { ...previo, ...r.cambios, version: v + 1, updatedAt: new Date() }, { transaction });
      return { evento, entregas };
    });
    if (hecho) {
      salientes.despachar(tenant.suscriptorActual(), hecho.entregas);
      return { cobro: await E.Cobro.findByPk(cobroId), evento: hecho.evento };
    }
  }
  throw new ErrorApi(409, 'cobro_en_uso', 'El cobro se está actualizando por otro lado en este momento. Reintentá en unos segundos.');
}

// Aplica lo que dice la pasarela (CobroPasarela normalizado) al cobro. origen: api | webhook | conciliacion | sistema
function aplicar(cobroId, cp, origen, { actor = null, webhookEntranteId = null, importe = null } = {}) {
  return registrarEvento(cobroId, (c) => {
    const ahora = new Date();
    const cambios = {
      estado: cp.estado, estadoOriginal: cp.estadoOriginal || null, detalleOriginal: cp.detalleOriginal ? String(cp.detalleOriginal).slice(0, 250) : null,
      idExterno: cp.idExterno || c.idExterno || null, importeReintegrado: monto(cp.importeReintegrado || 0),
      importeCapturado: cp.importeCapturado != null ? monto(cp.importeCapturado) : formato.num(c.importeCapturado),
      ...(cp.medioPago ? { medioPago: json(cp.medioPago) } : {}),
      vencimientoAutorizacion: cp.vencimientoAutorizacion ? new Date(cp.vencimientoAutorizacion) : null,
      incierto: false, ultimaConsultaEn: ahora,
    };
    const cambio = cambios.estado !== c.estado || cambios.importeReintegrado !== formato.num(c.importeReintegrado) || cambios.idExterno !== (c.idExterno || null)
      || cambios.importeCapturado !== formato.num(c.importeCapturado);
    if (!cambio) return { soloDatos: { incierto: false, ultimaConsultaEn: ahora, ...(cp.medioPago ? { medioPago: cambios.medioPago } : {}), estadoOriginal: cambios.estadoOriginal, detalleOriginal: cambios.detalleOriginal } };
    const atipica = !esperada(c.estado, cambios.estado);
    if (atipica) console.warn(`Cobro ${c.id}: transición atípica ${c.estado} → ${cambios.estado} (${origen}); se aplica igual porque la pasarela es la fuente de verdad`);
    const reintegrado = cambios.importeReintegrado - (formato.num(c.importeReintegrado) || 0);
    return { cambios, evento: {
      tipo: `cobro.${cambios.estado}`, origen, actor, estadoOriginal: cambios.estadoOriginal, detalleOriginal: cambios.detalleOriginal,
      importe: importe != null ? monto(importe) : reintegrado > 0 ? monto(reintegrado) : null, idExterno: cambios.idExterno,
      datosPasarela: json(cp.crudo), WebhookEntranteId: webhookEntranteId, transicionAtipica: atipica, estadoDesconocido: !!cp.estadoDesconocido,
    } };
  });
}
// Evento sin cambio de estado (operaciones solicitadas o fallidas)
const anotar = (cobroId, evento) => registrarEvento(cobroId, () => ({ cambios: {}, evento }));

// ---- lectura ----
async function obtener(id, ambiente) {
  const c = ES_UUID.test(String(id)) ? await E.Cobro.findByPk(String(id).toLowerCase()) : null;
  if (!c || (ambiente && c.ambiente !== ambiente)) throw noExiste();
  return c;
}
const ver = async (id, ambiente) => formato.cobro(await obtener(id, ambiente));
async function eventos(id, ambiente) {
  const c = await obtener(id, ambiente);
  return (await E.EventoCobro.findAll({ where: { CobroId: c.id }, order: [['secuencia', 'ASC']] })).map(formato.evento);
}

// Listado por fecha de creación, del más nuevo al más viejo. Cursor opaco: fecha y id del último entregado.
const MAXIMO = 100;
async function listar(q = {}, ambiente) {
  const limite = q.limite === undefined ? 50 : Number(q.limite);
  if (!Number.isInteger(limite) || limite < 1 || limite > MAXIMO) throw new ErrorApi(400, 'limite_invalido', `«limite» debe ser un entero entre 1 y ${MAXIMO}.`, { campo: 'limite' });
  const where = {};
  if (ambiente) where.ambiente = ambiente;
  if (q.estado !== undefined) where.estado = String(q.estado).split(',');
  if (q.pasarela !== undefined) where.pasarela = String(q.pasarela);
  if (q.referencia !== undefined) where.referenciaSuscriptor = String(q.referencia);
  const rango = {};
  for (const [k, op] of [['desde', Op.gte], ['hasta', Op.lt]]) {
    if (q[k] === undefined) continue;
    const f = new Date(q[k]);
    if (Number.isNaN(f.getTime())) throw invalido(k, `«${k}» es una fecha ISO 8601, por ejemplo 2026-12-01T00:00:00-03:00.`);
    rango[op] = f;
  }
  const condiciones = [];
  if (Object.getOwnPropertySymbols(rango).length) condiciones.push({ createdAt: rango });
  if (q.cursor !== undefined) {
    const m = /^(\d+):([0-9a-f-]{36})$/.exec(Buffer.from(String(q.cursor), 'base64url').toString());
    if (!m) throw new ErrorApi(400, 'cursor_invalido', 'El cursor no es válido: usá el valor de «siguiente» de la página anterior tal cual.', { campo: 'cursor' });
    const t = new Date(Number(m[1]));
    condiciones.push({ [Op.or]: [{ createdAt: { [Op.lt]: t } }, { createdAt: t, id: { [Op.lt]: m[2] } }] });
  }
  if (condiciones.length) where[Op.and] = condiciones;
  const filas = await E.Cobro.findAll({ where, order: [['createdAt', 'DESC'], ['id', 'DESC']], limit: limite + 1 });
  const hay = filas.length > limite, datos = filas.slice(0, limite), u = datos[datos.length - 1];
  return { datos: datos.map(formato.cobro), siguiente: hay ? Buffer.from(`${new Date(u.createdAt).getTime()}:${u.id}`).toString('base64url') : null };
}

// ---- alta ----
const MODOS = ['checkout', 'token', 'qr', 'point'];
function leerPedido(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw invalido(null, 'Enviá el cobro como un objeto JSON.');
  if (!b.pasarela || typeof b.pasarela !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Indicá la pasarela, por ejemplo "pasarela": "mercadopago" (las habilitadas están en GET /api/v1/pasarelas).', { campo: 'pasarela' });
  const importe = Number(b.importe);
  if (typeof b.importe !== 'number' || !(importe > 0) || Math.abs(importe * 100 - Math.round(importe * 100)) > 1e-6 || importe > 1e13) throw new ErrorApi(400, 'importe_invalido', '«importe» es un número mayor que cero con hasta 2 decimales, por ejemplo 1500.50 (no un texto).', { campo: 'importe' });
  const modo = b.modo === undefined ? 'checkout' : b.modo;
  if (!MODOS.includes(modo)) throw invalido('modo', `«modo» es uno de: ${MODOS.join(', ')} (checkout = link de pago).`);
  const captura = b.captura === undefined ? 'inmediata' : b.captura;
  if (!['inmediata', 'diferida'].includes(captura)) throw invalido('captura', '«captura» es "inmediata" o "diferida" (autorizar ahora y capturar después).');
  const moneda = b.moneda === undefined ? 'ARS' : String(b.moneda).toUpperCase();
  if (!/^[A-Z]{3}$/.test(moneda)) throw invalido('moneda', '«moneda» es un código ISO 4217 de 3 letras, por ejemplo ARS.');
  if (b.descripcion !== undefined && (typeof b.descripcion !== 'string' || b.descripcion.length > 250)) throw invalido('descripcion', '«descripcion» es un texto de hasta 250 caracteres.');
  if (b.referencia !== undefined && (typeof b.referencia !== 'string' || !b.referencia.trim() || b.referencia.length > 100)) throw invalido('referencia', '«referencia» es tu identificador del cobro (por ejemplo el número de pedido), hasta 100 caracteres.');
  if (b.metadatos !== undefined && (typeof b.metadatos !== 'object' || Array.isArray(b.metadatos) || b.metadatos === null || JSON.stringify(b.metadatos).length > 4096)) throw invalido('metadatos', '«metadatos» es un objeto JSON de hasta 4 KB.');
  if (b.venceEn !== undefined && Number.isNaN(new Date(b.venceEn).getTime())) throw invalido('venceEn', '«venceEn» es una fecha ISO 8601, por ejemplo 2026-12-12T23:59:00-03:00.');
  if (b.pagador !== undefined && (typeof b.pagador !== 'object' || b.pagador === null || Array.isArray(b.pagador))) throw invalido('pagador', '«pagador» es un objeto con email, nombre y documento { tipo, numero }.');
  for (const k of ['numeroTarjeta', 'tarjeta', 'cvv', 'card_number', 'security_code']) if (b[k] !== undefined) throw invalido(k, 'Nunca envíes datos de tarjeta: usá el token que genera la pasarela en el navegador («token»), o el modo checkout.');
  if (b.items !== undefined && (!Array.isArray(b.items) || b.items.some((i) => !i || typeof i.titulo !== 'string' || !(Number(i.precioUnitario) > 0)))) throw invalido('items', '«items» es una lista de { titulo, cantidad, precioUnitario }.');
  return {
    pasarela: b.pasarela, importe: monto(importe), moneda, modo, captura, descripcion: b.descripcion || null, referencia: b.referencia ? b.referencia.trim() : null,
    items: b.items, pagador: b.pagador, token: b.token, cuotas: b.cuotas, medioPago: b.medioPago, qr: b.qr, point: b.point, urlRetorno: b.urlRetorno,
    venceEn: b.venceEn ? new Date(b.venceEn).toISOString() : undefined, metadatos: b.metadatos,
  };
}
function verificarCapacidades(a, p) {
  const cap = a.capacidades(), no = (campo, m) => new ErrorApi(422, 'operacion_no_soportada', m, { campo, pasarela: a.id });
  if (!cap.modos.includes(p.modo)) throw no('modo', `${a.nombre} no admite el modo «${p.modo}». Admite: ${cap.modos.join(', ')}.`);
  if (p.captura === 'diferida' && !(cap.captura && cap.captura.diferida)) throw no('captura', `${a.nombre} no admite captura diferida.`);
  if (!cap.monedas.includes(p.moneda)) throw no('moneda', `${a.nombre} está habilitada solo en ${cap.monedas.join(', ')}.`);
  for (const k of cap.requierePagador || []) {
    const v = p.pagador && p.pagador[k];
    if (!v) throw invalido(`pagador.${k}`, `${a.nombre} exige el ${k} del pagador: completá «pagador.${k}».`);
  }
}

// Crea el cobro en la pasarela. clave = Idempotency-Key del suscriptor (ya controlada por el middleware).
async function crear(cuerpo, { clave, ambiente, actor = null }) {
  const p = leerPedido(cuerpo);
  const id = derivar(clave, 'cobro');
  const existente = await E.Cobro.findByPk(id);
  if (existente) return { cobro: await reanudar(existente, p, clave), nuevo: false };
  const a = registro.obtener(p.pasarela);
  verificarCapacidades(a, p);
  if (p.referencia && await E.Cobro.findOne({ where: { referenciaSuscriptor: p.referencia } })) throw new ErrorApi(409, 'referencia_duplicada', `Ya hay un cobro con la referencia «${p.referencia}». Usá otra referencia o consultá ese cobro con GET /api/v1/cobros?referencia=…`, { campo: 'referencia' });
  const o = await C.paraOperar(p.pasarela, ambiente);
  const base = {
    id, CredencialId: o.credencialId, pasarela: p.pasarela, ambiente, modo: p.modo, captura: p.captura, referenciaSuscriptor: p.referencia,
    descripcion: p.descripcion, importe: p.importe, moneda: p.moneda, pagador: json(p.pagador), metadatos: p.metadatos ? JSON.stringify(p.metadatos) : null,
    venceEn: p.venceEn ? new Date(p.venceEn) : null,
  };
  let r;
  try { r = await a.crearCobro(o.cred, pedidoPasarela(p, id, clave, o)); } catch (e) {
    if (!esIncierto(e)) { await marcarCredencial(o.credencialId, e); throw api(e); }
    const c = await insertar(base, { incierto: true }, { origen: 'api', actor, datosPasarela: json({ error: e.codigo, mensaje: e.mensaje }) });
    throw errorIncierto(e, c, 'creó el cobro');
  }
  await insertar(base, resultadoACampos(r), { origen: 'api', actor, datosPasarela: json(r.crudo) });
  if (r.cobro) await aplicar(id, r.cobro, 'api', { actor });
  return { cobro: formato.cobro(await E.Cobro.findByPk(id)), nuevo: true };
}
const pedidoPasarela = (p, id, clave, o) => ({ ...p, idCobro: id, claveIdempotencia: derivar(clave, 'crear'), urlWebhook: o.urlWebhook, ambiente: o.ambiente });
const resultadoACampos = (r) => ({ idCheckout: r.idCheckout || null, idExterno: r.idExterno || null, urlPago: r.urlPago || null, qr: r.qr || null,
  ...(r.venceEn ? { venceEn: new Date(r.venceEn) } : {}), incierto: false, ultimaConsultaEn: new Date() });
// Alta del cobro con su primer evento (cobro.creado), en una transacción
async function insertar(base, extra, evento) {
  const hecho = await enTransaccion(async (transaction) => {
    const c = await E.Cobro.create({ ...base, ...extra, estado: 'pendiente', version: 1, importeCapturado: 0, importeReintegrado: 0 }, { transaction });
    const ev = await E.EventoCobro.create({ CobroId: c.id, secuencia: 1, tipo: 'cobro.creado', estadoAnterior: null, estadoNuevo: 'pendiente', ...evento }, { transaction });
    return { c, entregas: await salientes.encolar(ev, formato.plano(c), { transaction }) };
  });
  salientes.despachar(tenant.suscriptorActual(), hecho.entregas);
  return hecho.c;
}

// Mismo Idempotency-Key que un cobro existente (la respuesta original no quedó guardada porque fue un 5xx):
// si el pedido es el mismo, se averigua qué pasó en la pasarela y se responde el estado real.
async function reanudar(c, p, clave) {
  if (c.pasarela !== p.pasarela || formato.num(c.importe) !== p.importe || c.modo !== p.modo) throw new ErrorApi(409, 'idempotencia_conflicto', 'Ya usaste esta Idempotency-Key para otro cobro. Generá una clave nueva para una operación distinta.', { campo: 'Idempotency-Key' });
  if (!c.incierto) return formato.cobro(c);
  return formato.cobro(await resolverIncierto(c, { pedido: p, clave, origen: 'api' }));
}
// Averigua qué pasó con un cobro incierto: primero se busca por referencia; si la pasarela no tiene nada y el alta nunca se
// confirmó, se reintenta el alta con LA MISMA clave derivada (la pasarela la reconoce y no duplica).
// (El tercer argumento de buscarPorReferencia lleva el id del checkout: Getnet no busca por referencia y consulta ese link.)
async function resolverIncierto(c, { pedido = null, clave = null, origen = 'conciliacion' } = {}) {
  const a = registro.obtener(c.pasarela), o = await C.paraOperarPorId(c.CredencialId);
  try {
    const cp = mejorIntento(await a.buscarPorReferencia(o.cred, c.id, { idCheckout: c.idCheckout || null }));
    if (cp) return (await aplicar(c.id, cp, origen)).cobro;
    if (c.idExterno) return (await aplicar(c.id, await a.consultarCobro(o.cred, c.idExterno), origen)).cobro;
    if (pedido && !c.urlPago && !c.idCheckout) {
      const r = await a.crearCobro(o.cred, pedidoPasarela(pedido, c.id, clave, o));
      await E.Cobro.update(resultadoACampos(r), { where: { id: c.id } });
      if (r.cobro) return (await aplicar(c.id, r.cobro, origen)).cobro;
      return E.Cobro.findByPk(c.id);
    }
    if (c.urlPago || c.idCheckout) { await E.Cobro.update({ incierto: false, ultimaConsultaEn: new Date() }, { where: { id: c.id } }); return E.Cobro.findByPk(c.id); }
    await E.Cobro.update({ ultimaConsultaEn: new Date() }, { where: { id: c.id } });
    return E.Cobro.findByPk(c.id);
  } catch (e) {
    if (esIncierto(e)) throw errorIncierto(e, c, 'creó el cobro');
    await marcarCredencial(c.CredencialId, e);
    throw api(e);
  }
}

// ---- operaciones: captura, reintegro, cancelación ----
const METODO = { captura: 'capturar', reintegro: 'reintegrar', cancelacion: 'cancelar' };
const NOMBRE = { captura: 'capturar', reintegro: 'reintegrar', cancelacion: 'cancelar' };
function verificarOperacion(tipo, a, c, importe) {
  const cap = a.capacidades(), no = (m) => new ErrorApi(422, 'operacion_no_soportada', m, { pasarela: a.id });
  if (!PERMITE[tipo].includes(c.estado)) throw new ErrorApi(409, 'estado_no_permite_operacion', `No se puede ${NOMBRE[tipo]} un cobro en estado «${c.estado}». Se puede en: ${PERMITE[tipo].join(', ')}.`, { pasarela: a.id });
  if (importe !== undefined && importe !== null && (typeof importe !== 'number' || !(importe > 0) || Math.abs(importe * 100 - Math.round(importe * 100)) > 1e-6)) throw new ErrorApi(400, 'importe_invalido', '«importe» es un número mayor que cero con hasta 2 decimales. Omitilo para el total.', { campo: 'importe' });
  const total = formato.num(c.importe);
  if (tipo === 'captura') {
    if (!(cap.captura && cap.captura.diferida)) throw no(`${a.nombre} no admite captura.`);
    if (importe != null && importe > total) throw new ErrorApi(400, 'importe_invalido', `No se puede capturar más de lo autorizado (${total}).`, { campo: 'importe' });
    if (importe != null && importe < total && !cap.captura.parcial) throw no(`${a.nombre} no admite captura parcial: omití «importe» para capturar el total.`);
  }
  if (tipo === 'cancelacion' && !cap.cancelacion) throw no(`${a.nombre} no admite cancelación por API.`);
  if (tipo === 'reintegro') {
    const disponible = monto((formato.num(c.importeCapturado) || total) - (formato.num(c.importeReintegrado) || 0));
    if (importe != null && importe > disponible + 0.001) throw new ErrorApi(400, 'importe_invalido', `Se puede reintegrar como máximo ${disponible} (lo cobrado menos lo ya devuelto).`, { campo: 'importe' });
    const parcial = importe != null && importe < disponible;
    if (!(cap.reintegro && cap.reintegro.total)) throw no(`${a.nombre} no admite reintegros por API.`);
    if (parcial && !cap.reintegro.parcial) throw no(`${a.nombre} no admite reintegros parciales: omití «importe» para devolver el total.`);
    if (parcial && c.estado === 'reintegro_parcial' && !cap.reintegro.multiplesParciales) throw no(`${a.nombre} admite un solo reintegro parcial por cobro.`);
  }
}

async function operar(tipo, cobroId, cuerpo, { clave, ambiente, actor = null }) {
  const c = await obtener(cobroId, ambiente);
  const importe = cuerpo && cuerpo.importe !== undefined ? cuerpo.importe : null;
  const claveDerivada = derivar(clave, tipo);
  const a = registro.obtener(c.pasarela);
  let op = await E.Operacion.findOne({ where: { claveIdempotencia: claveDerivada } });
  if (op && (op.CobroId !== c.id || op.tipo !== tipo)) throw new ErrorApi(409, 'idempotencia_conflicto', 'Ya usaste esta Idempotency-Key para otra operación. Generá una clave nueva.', { campo: 'Idempotency-Key' });
  if (op && op.estado === 'confirmada') return formato.cobro(c);
  if (op && op.estado === 'fallida') throw new ErrorApi(409, 'operacion_fallida', 'Esta operación ya falló con esta Idempotency-Key. Revisá el motivo en GET /api/v1/cobros/{id}/eventos y usá una clave nueva para intentarlo otra vez.');
  if (!op) {
    verificarOperacion(tipo, a, c, importe);
    op = await E.Operacion.create({ CobroId: c.id, tipo, importe: importe != null ? monto(importe) : null, estado: 'pendiente', claveIdempotencia: claveDerivada });
    await anotar(c.id, { tipo: 'operacion.solicitada', origen: 'api', actor, importe: op.importe, datosPasarela: json({ operacion: tipo, operacionId: op.id }) });
  }
  // Link de pago todavía sin pago: no hay nada en la pasarela para cancelar. Se cancela en el orquestador (si alguien paga
  // después, el aviso de la pasarela lo aplica igual y queda como transición atípica).
  if (!c.idExterno) {
    if (tipo !== 'cancelacion') throw new ErrorApi(409, 'estado_no_permite_operacion', 'El cobro todavía no tiene un pago en la pasarela.', { pasarela: a.id });
    await op.update({ estado: 'confirmada' });
    return formato.cobro((await aplicar(c.id, { estado: 'cancelado', estadoOriginal: null, detalleOriginal: 'cancelado_en_orquestador', importeReintegrado: 0, crudo: null }, 'api', { actor })).cobro);
  }
  const o = await C.paraOperarPorId(c.CredencialId);
  let r;
  try {
    r = await a[METODO[tipo]](o.cred, c.idExterno, { ...(importe != null ? { importe: monto(importe) } : {}), claveIdempotencia: claveDerivada });
  } catch (e) {
    if (esIncierto(e)) {
      await op.update({ estado: 'incierta' });
      await E.Cobro.update({ incierto: true }, { where: { id: c.id } });
      throw errorIncierto(e, c, `hizo la operación (${tipo})`);
    }
    await op.update({ estado: 'fallida', error: json({ codigo: e.codigo, mensaje: e.mensaje || e.message }) });
    await anotar(c.id, { tipo: 'operacion.fallida', origen: 'api', actor, importe: op.importe, datosPasarela: json({ operacion: tipo, operacionId: op.id, codigo: e.codigo, mensaje: e.mensaje || e.message, detalle: e.detallePasarela }) });
    await marcarCredencial(c.CredencialId, e);
    throw api(e);
  }
  const cp = tipo === 'reintegro' ? r.cobro : r;
  await op.update({ estado: 'confirmada', idExterno: tipo === 'reintegro' && r.idReintegro ? String(r.idReintegro) : op.idExterno || null });
  const imp = tipo === 'reintegro' ? r.importe : tipo === 'captura' ? importe : null;
  return formato.cobro((await aplicar(c.id, cp, 'api', { actor, importe: imp })).cobro);
}

// ---- consulta a la pasarela ----
// Estado actual según la pasarela. En un link de pago puede haber varios intentos: se toma el mejor (§4.1).
async function refrescar(c, origen, extra = {}) {
  if (c.incierto) return resolverIncierto(c, { origen });
  const a = registro.obtener(c.pasarela), o = await C.paraOperarPorId(c.CredencialId);
  try {
    const cp = c.modo === 'checkout' || !c.idExterno ? mejorIntento(await a.buscarPorReferencia(o.cred, c.id, { idCheckout: c.idCheckout || null })) : await a.consultarCobro(o.cred, c.idExterno);
    if (!cp) { await E.Cobro.update({ ultimaConsultaEn: new Date() }, { where: { id: c.id } }); return E.Cobro.findByPk(c.id); }
    return (await aplicar(c.id, cp, origen, extra)).cobro;
  } catch (e) { await marcarCredencial(c.CredencialId, e); throw api(e); }
}
const actualizar = async (id, ambiente) => formato.cobro(await refrescar(await obtener(id, ambiente), 'api'));

// ---- webhooks entrantes (§10, procesamiento) ----
const ESPERAS_WEBHOOK_MIN = [1, 5, 15, 60];
// Procesa un aviso guardado en webhooks_entrantes. Corre en el contexto del suscriptor de la credencial.
async function procesarWebhook(webhookId) {
  const w = await E.WebhookEntrante.findByPk(webhookId);
  if (!w || w.estado !== 'recibido') return null;
  const aviso = formato.leerJson(w.aviso) || {};
  try {
    const a = registro.obtener(w.pasarela), o = await C.paraOperarPorId(w.CredencialId);
    let c = null, cp = null;
    const buscar = (where) => E.Cobro.findOne({ where: { CredencialId: w.CredencialId, ...where } });
    if (aviso.referencia && ES_UUID.test(aviso.referencia)) c = await buscar({ id: aviso.referencia.toLowerCase() });
    if (!c && aviso.idExterno) {
      c = await buscar({ idExterno: String(aviso.idExterno) });
      if (!c) { // primer aviso de un pago: la referencia la da la consulta
        cp = await a.consultarCobro(o.cred, aviso.idExterno);
        if (cp && cp.referencia && ES_UUID.test(cp.referencia)) c = await buscar({ id: cp.referencia.toLowerCase() });
      }
    }
    if (!c) {
      const motivo = aviso.tipoRecurso === 'contracargo' ? 'Contracargo sin pago asociado en el aviso: lo detecta la conciliación diaria' : 'El aviso no corresponde a un cobro de este suscriptor';
      if (aviso.tipoRecurso !== 'contracargo') console.warn(`Webhook ${w.id} de ${w.pasarela}: ${motivo} (posible referencia ajena o cobro creado fuera del orquestador)`);
      await w.update({ estado: 'descartado', intentos: (w.intentos || 0) + 1, proximoIntentoEn: null, error: motivo });
      return w;
    }
    if (c.modo === 'checkout') cp = mejorIntento(await a.buscarPorReferencia(o.cred, c.id, { idCheckout: c.idCheckout || null })) || cp;
    else if (!cp || (c.idExterno && cp.idExterno !== c.idExterno)) cp = await a.consultarCobro(o.cred, c.idExterno || aviso.idExterno);
    if (cp) await aplicar(c.id, cp, 'webhook', { webhookEntranteId: w.id });
    await w.update({ estado: 'procesado', intentos: (w.intentos || 0) + 1, proximoIntentoEn: null, error: null });
  } catch (e) {
    const intentos = (w.intentos || 0) + 1, sigue = intentos <= ESPERAS_WEBHOOK_MIN.length;
    await w.update({ estado: sigue ? 'recibido' : 'error', intentos, proximoIntentoEn: sigue ? new Date(Date.now() + ESPERAS_WEBHOOK_MIN[intentos - 1] * 60e3) : null, error: String(e.mensaje || e.message || e).slice(0, 1000) });
    if (!sigue) console.error(`Webhook ${w.id} de ${w.pasarela}: se agotaron los reintentos (${e.mensaje || e.message}); queda para la conciliación`);
  }
  return w;
}
// Toma el aviso (corre la próxima hora de intento) para que otro proceso no lo procese a la vez
async function tomarYProcesar(w, ahora) {
  const [n] = await E.WebhookEntrante.update({ proximoIntentoEn: new Date(ahora.getTime() + 2 * 60e3) }, { where: { id: w.id, estado: 'recibido', proximoIntentoEn: w.proximoIntentoEn } });
  if (n) await procesarWebhook(w.id);
}
// Proceso de tareas: avisos pendientes o con reintento vencido, de todos los suscriptores
async function procesarWebhooksPendientes({ ahora = new Date(), limite = 50 } = {}) {
  const filas = await tenant.sistema(() => E.WebhookEntrante.findAll({ where: { estado: 'recibido', proximoIntentoEn: { [Op.lte]: ahora } }, order: [['proximoIntentoEn', 'ASC']], limit: limite }));
  for (const w of filas) await tenant.run(w.SuscriptorId, () => tomarYProcesar(w, ahora)).catch((e) => console.error(`Webhook ${w.id}:`, e.message || e));
  return filas.length;
}

// ---- conciliación (§12) ----
// - pendientes, autorizados o inciertos sin consultar hace más de 10 minutos
// - aprobados o con reintegro parcial de los últimos 30 días, una vez por día (reintegros desde la pasarela, disputas, contracargos)
// - un cobro incierto sin rastro en la pasarela después de 24 horas se da por cancelado (nunca se creó)
async function conciliar({ ahora = new Date(), limite = 100 } = {}) {
  const hace = (min) => new Date(ahora.getTime() - min * 60e3);
  const viejo = (min) => ({ [Op.or]: [{ ultimaConsultaEn: { [Op.lt]: hace(min) } }, { ultimaConsultaEn: null, createdAt: { [Op.lt]: hace(min) } }] });
  const filas = await tenant.sistema(async () => [
    ...await E.Cobro.findAll({ where: { [Op.and]: [{ [Op.or]: [{ estado: ['pendiente', 'autorizado'] }, { incierto: true }] }, viejo(10)] }, order: [['ultimaConsultaEn', 'ASC']], limit: limite }),
    ...await E.Cobro.findAll({ where: { estado: ['aprobado', 'reintegro_parcial', 'en_disputa'], createdAt: { [Op.gte]: hace(30 * 24 * 60) }, [Op.and]: [viejo(24 * 60)] }, order: [['ultimaConsultaEn', 'ASC']], limit: limite }),
  ]);
  let revisados = 0;
  for (const f of filas) {
    await tenant.run(f.SuscriptorId, async () => {
      const c = await refrescar(f, 'conciliacion');
      if (c && c.incierto && new Date(c.createdAt) < hace(24 * 60) && !c.idExterno && !c.urlPago && !c.idCheckout) {
        await aplicar(c.id, { estado: 'cancelado', estadoOriginal: null, detalleOriginal: 'sin_confirmacion_de_la_pasarela', importeReintegrado: 0, crudo: null }, 'conciliacion');
      }
      revisados++;
    }).catch((e) => console.error(`Conciliación del cobro ${f.id}:`, e.mensaje || e.message || e));
  }
  return revisados;
}

// Los avisos de /webhooks/{pasarela}/{token} llegan acá (ver src/routes/webhooks.js)
require('../routes/webhooks').alRecibir((ctx) => (ctx.webhookEntranteId ? procesarWebhook(ctx.webhookEntranteId) : null));

module.exports = { crear, ver, listar, eventos, operar, actualizar, aplicar, refrescar, resolverIncierto, procesarWebhook, procesarWebhooksPendientes, conciliar, uuidv5, api };
