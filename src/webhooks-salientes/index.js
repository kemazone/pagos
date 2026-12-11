// Webhooks salientes al suscriptor (docs/INTERFAZ-PASARELAS.md §11).
// - Cada evento cobro.* genera una entrega por cada destino activo del mismo ambiente que lo escuche. Se encola en la misma
//   transacción que el evento (si el evento existe, la entrega también) y el cuerpo queda fijo desde ese momento.
// - Pedido: POST a la URL del suscriptor con Pagos-Evento-Id y Pagos-Firma: t=<unix>,v1=<hex HMAC-SHA256(secreto, t + "." + cuerpo)>.
// - Entregado con cualquier 2xx en 10 segundos. Reintentos a 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h y 24 h; después, «fallida»
//   (se puede reenviar a mano). El orden no se garantiza: el suscriptor usa cobro.version y el id del evento.
// - El secreto del destino se guarda cifrado y se muestra completo una sola vez, al crearlo.
const crypto = require('crypto');
const net = require('net');
const { Op } = require('sequelize');
const E = require('../entities');
const tenant = require('../tenant');
const formato = require('../cobros/formato');
const { cifrar, descifrar } = require('../seguridad/secretos');
const { ErrorApi } = require('../middleware/errores');

const ESPERAS_MIN = [1, 5, 15, 60, 180, 360, 720, 1440];
const TIEMPO_MS = 10000;
const TIPOS = ['cobro.creado', 'cobro.pendiente', 'cobro.autorizado', 'cobro.aprobado', 'cobro.rechazado', 'cobro.cancelado', 'cobro.reintegro_parcial',
  'cobro.reintegrado', 'cobro.en_disputa', 'cobro.contracargo'];
const AMBIENTES = ['prueba', 'produccion'];

// HTTP inyectable para los tests
let http = (url, o) => fetch(url, { ...o, redirect: 'manual', signal: AbortSignal.timeout(TIEMPO_MS) });
const usarHttp = (fn) => { http = fn; };

const firmar = (secreto, t, cuerpo) => crypto.createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex');
const escucha = (d, tipo) => { const l = formato.leerJson(d.eventos) || []; return l.includes('*') || l.includes(tipo); };

// ---- Destinos ----
// Solo https y a un nombre de host público: no se aceptan direcciones locales ni privadas (la URL la elige el suscriptor).
function validarUrl(url) {
  let u; try { u = new URL(String(url || '')); } catch { u = null; }
  if (!u || u.protocol !== 'https:') throw new ErrorApi(400, 'url_invalida', 'La URL del destino tiene que ser https://… y accesible desde internet.', { campo: 'url' });
  if (u.username || u.password) throw new ErrorApi(400, 'url_invalida', 'La URL no puede llevar usuario ni clave: la autenticidad la da la firma Pagos-Firma.', { campo: 'url' });
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const privada = h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')
    || (net.isIPv4(h) && /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) || (net.isIPv6(h) && /^(::1?$|f[cd]|fe80)/.test(h));
  if (privada) throw new ErrorApi(400, 'url_invalida', 'La URL apunta a una dirección local o privada. Usá una dirección pública de tu sistema.', { campo: 'url' });
  if (String(url).length > 2000) throw new ErrorApi(400, 'url_invalida', 'La URL admite hasta 2000 caracteres.', { campo: 'url' });
  return u.toString();
}
function validarEventos(eventos) {
  if (eventos === undefined || eventos === null) return ['*'];
  if (!Array.isArray(eventos) || !eventos.length) throw new ErrorApi(400, 'dato_invalido', '«eventos» es una lista, por ejemplo ["cobro.aprobado", "cobro.reintegrado"], o ["*"] para todos.', { campo: 'eventos' });
  const malos = eventos.filter((e) => e !== '*' && !TIPOS.includes(e));
  if (malos.length) throw new ErrorApi(400, 'dato_invalido', `Eventos desconocidos: ${malos.join(', ')}. Los válidos son ${TIPOS.join(', ')} o "*".`, { campo: 'eventos' });
  return [...new Set(eventos)];
}
const vistaDestino = (d) => ({ id: d.id, ambiente: d.ambiente, url: d.url, eventos: formato.leerJson(d.eventos), descripcion: d.descripcion || null, activo: !!d.activo, creadoEn: d.createdAt ? new Date(d.createdAt).toISOString() : null });

async function crearDestino({ url, ambiente, eventos, descripcion } = {}) {
  if (!AMBIENTES.includes(ambiente)) throw new ErrorApi(400, 'ambiente_invalido', 'Indicá el ambiente del destino: prueba o produccion.', { campo: 'ambiente' });
  if (descripcion !== undefined && (typeof descripcion !== 'string' || descripcion.length > 200)) throw new ErrorApi(400, 'dato_invalido', '«descripcion» es un texto de hasta 200 caracteres.', { campo: 'descripcion' });
  const secreto = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
  const d = await E.DestinoWebhook.create({ url: validarUrl(url), ambiente, eventos: JSON.stringify(validarEventos(eventos)), descripcion: descripcion || null, secretoCifrado: cifrar(secreto), activo: true });
  return { ...vistaDestino(d), secreto, aviso: 'Guardá el secreto ahora: no se vuelve a mostrar. Con él verificás el encabezado Pagos-Firma.' };
}
const listarDestinos = async (where = {}) => (await E.DestinoWebhook.findAll({ where: { activo: true, ...where }, order: [['id', 'ASC']] })).map(vistaDestino);
async function obtenerDestino(id, ambiente) {
  const d = /^\d+$/.test(String(id)) ? await E.DestinoWebhook.findByPk(Number(id)) : null;
  if (!d || !d.activo || (ambiente && d.ambiente !== ambiente)) throw new ErrorApi(404, 'destino_inexistente', 'No existe ese destino de webhooks. Revisá el id en GET /api/v1/webhooks/destinos.');
  return d;
}
// Desactivar (no se borra: sus entregas siguen visibles). Las entregas pendientes se dejan de intentar.
async function desactivarDestino(id, ambiente) {
  const d = await obtenerDestino(id, ambiente);
  await d.update({ activo: false });
  await E.EntregaWebhook.update({ estado: 'fallida', ultimoError: 'Destino desactivado', proximoIntentoEn: null }, { where: { DestinoWebhookId: d.id, estado: 'pendiente' } });
  return { ...vistaDestino(d), activo: false };
}

// ---- Entregas ----
// Encola el evento para cada destino que lo escucha. Corre dentro de la transacción del evento. Devuelve los ids creados.
async function encolar(evento, cobroPlano, { transaction, ahora = new Date() } = {}) {
  if (!String(evento.tipo).startsWith('cobro.')) return [];
  const destinos = (await E.DestinoWebhook.findAll({ where: { ambiente: cobroPlano.ambiente, activo: true }, transaction })).filter((d) => escucha(d, evento.tipo));
  if (!destinos.length) return [];
  const cuerpo = JSON.stringify({ id: String(evento.id), tipo: evento.tipo, creadoEn: new Date(evento.createdAt || ahora).toISOString(), cobro: formato.cobro(cobroPlano) });
  const ids = [];
  for (const d of destinos) ids.push((await E.EntregaWebhook.create({ DestinoWebhookId: d.id, EventoCobroId: evento.id, tipoEvento: evento.tipo, cuerpo, estado: 'pendiente', intentos: 0, proximoIntentoEn: ahora }, { transaction })).id);
  return ids;
}

// Un intento de entrega. Se «toma» la entrega moviendo proximoIntentoEn (si otro proceso ya la tomó, no se hace nada).
async function entregar(id, { ahora = () => new Date() } = {}) {
  const e = await E.EntregaWebhook.findByPk(id);
  if (!e || e.estado !== 'pendiente') return null;
  const antes = e.proximoIntentoEn, t0 = ahora();
  const [tomada] = await E.EntregaWebhook.update({ proximoIntentoEn: new Date(t0.getTime() + 2 * 60e3) }, { where: { id: e.id, estado: 'pendiente', proximoIntentoEn: antes } });
  if (!tomada) return null;
  const d = await E.DestinoWebhook.findByPk(e.DestinoWebhookId);
  if (!d || !d.activo) { await e.update({ estado: 'fallida', ultimoError: 'Destino desactivado', proximoIntentoEn: null }); return e; }
  const secreto = descifrar(d.secretoCifrado), t = Math.floor(t0.getTime() / 1000);
  let codigo = null, error = null;
  try {
    const r = await http(d.url, { method: 'POST', body: e.cuerpo, headers: { 'content-type': 'application/json', 'user-agent': 'orquestador-pagos/webhooks',
      'pagos-evento-id': String(e.EventoCobroId), 'pagos-firma': `t=${t},v1=${firmar(secreto, t, e.cuerpo)}` } });
    codigo = r.status;
    if (!(codigo >= 200 && codigo < 300)) error = `HTTP ${codigo}`;
  } catch (x) { error = (x && x.name === 'TimeoutError') || (x && x.name === 'AbortError') ? 'Sin respuesta en 10 segundos' : `No se pudo conectar: ${(x && x.message) || x}`; }
  const intentos = (e.intentos || 0) + 1;
  if (!error) await e.update({ estado: 'entregada', intentos, ultimoCodigoHttp: codigo, ultimoError: null, entregadaEn: ahora(), proximoIntentoEn: null });
  else if (intentos > ESPERAS_MIN.length) await e.update({ estado: 'fallida', intentos, ultimoCodigoHttp: codigo, ultimoError: error.slice(0, 500), proximoIntentoEn: null });
  else await e.update({ intentos, ultimoCodigoHttp: codigo, ultimoError: error.slice(0, 500), proximoIntentoEn: new Date(t0.getTime() + ESPERAS_MIN[intentos - 1] * 60e3) });
  return e;
}
// Despacha enseguida las entregas recién encoladas (sin esperar al proceso de tareas), en el contexto del suscriptor
const despachar = (suscriptorId, ids) => { for (const id of ids || []) setImmediate(() => tenant.run(suscriptorId, () => entregar(id)).catch((x) => console.error(`Entrega de webhook ${id}:`, x.message || x))); };

// Proceso de tareas: las pendientes que ya vencieron, de todos los suscriptores
async function entregarPendientes({ ahora = () => new Date(), limite = 50 } = {}) {
  const filas = await tenant.sistema(() => E.EntregaWebhook.findAll({ where: { estado: 'pendiente', proximoIntentoEn: { [Op.lte]: ahora() } }, order: [['proximoIntentoEn', 'ASC']], limit: limite }));
  for (const f of filas) await tenant.run(f.SuscriptorId, () => entregar(f.id, { ahora })).catch((x) => console.error(`Entrega de webhook ${f.id}:`, x.message || x));
  return filas.length;
}

const vistaEntrega = (e) => ({ id: e.id, destinoId: e.DestinoWebhookId, eventoId: String(e.EventoCobroId), tipoEvento: e.tipoEvento, estado: e.estado, intentos: e.intentos,
  proximoIntentoEn: e.proximoIntentoEn ? new Date(e.proximoIntentoEn).toISOString() : null, ultimoCodigoHttp: e.ultimoCodigoHttp || null, ultimoError: e.ultimoError || null,
  entregadaEn: e.entregadaEn ? new Date(e.entregadaEn).toISOString() : null, creadaEn: e.createdAt ? new Date(e.createdAt).toISOString() : null });
async function obtenerEntrega(id, ambiente) {
  const e = /^\d+$/.test(String(id)) ? await E.EntregaWebhook.findByPk(Number(id)) : null;
  const d = e && await E.DestinoWebhook.findByPk(e.DestinoWebhookId);
  if (!e || !d || (ambiente && d.ambiente !== ambiente)) throw new ErrorApi(404, 'entrega_inexistente', 'No existe esa entrega. Revisá el id en GET /api/v1/webhooks/entregas.');
  return { e, d };
}
// Reenvío a mano: vuelve a intentar ya, con el mismo cuerpo y el mismo id de evento
async function reenviar(id, ambiente) {
  const { e, d } = await obtenerEntrega(id, ambiente);
  if (!d.activo) throw new ErrorApi(409, 'destino_inactivo', 'El destino de esta entrega está desactivado. Creá uno nuevo y esperá el próximo evento, o consultá el cobro con GET /cobros/{id}.');
  await e.update({ estado: 'pendiente', proximoIntentoEn: new Date(), intentos: e.estado === 'fallida' ? 0 : e.intentos });
  await entregar(e.id);
  return vistaEntrega(await E.EntregaWebhook.findByPk(e.id));
}

module.exports = { TIPOS, ESPERAS_MIN, firmar, usarHttp, validarUrl, crearDestino, listarDestinos, obtenerDestino, desactivarDestino,
  encolar, entregar, despachar, entregarPendientes, vistaEntrega, obtenerEntrega, reenviar };
