// Webhooks entrantes de las pasarelas (docs/INTERFAZ-PASARELAS.md §10): /api/v1/webhooks/<pasarela>/<token>.
// Recepción rápida, sin consultar a la pasarela: se identifica la credencial por el token, se valida la firma, se guarda el aviso
// en webhooks_entrantes (que hace de cola, con reintentos) y se responde. Un aviso idéntico a uno ya recibido se responde 200 y
// no se procesa otra vez. El aviso normalizado (solo una referencia) se entrega a quien se haya suscripto con alRecibir() (el
// servicio de cobros), en el contexto del suscriptor de la credencial; ese servicio confirma siempre el estado consultando a la pasarela.
const crypto = require('crypto');
const express = require('express');
const E = require('../entities');
const registro = require('../pasarelas/registro');
const C = require('../credenciales');
const tenant = require('../tenant');
const { ErrorApi, asincrono } = require('../middleware/errores');

const { sanear } = require('../pasarelas/errores');

// Huella del aviso (consulta y cuerpo tal como llegaron) para descartar repeticiones idénticas
const huella = (req) => crypto.createHash('sha256').update(JSON.stringify(req.query || {}) + '\n' + (req.cuerpoCrudo ?? JSON.stringify(req.body ?? null))).digest('hex');
// Encabezados que se guardan: sin credenciales ni cookies
const encabezados = (h) => Object.fromEntries(Object.entries(h || {}).filter(([k]) => !/^(authorization|cookie|proxy-authorization)$/i.test(k)));

const oyentes = [];
const alRecibir = (fn) => { oyentes.push(fn); return () => oyentes.splice(oyentes.indexOf(fn), 1); };
const noExiste = () => new ErrorApi(404, 'webhook_inexistente', 'URL de notificaciones inexistente. Copiá la URL de Pasarelas > credenciales.');

const r = express.Router();
r.post('/:pasarela/:token', asincrono(async (req, res) => {
  let a; try { a = registro.obtener(req.params.pasarela); } catch { throw noExiste(); }
  const fila = await C.porTokenWebhook(a.id, req.params.token);
  if (!fila) throw noExiste();
  const pedidoHttp = { headers: req.headers, query: req.query, body: req.body || {}, cuerpoCrudo: req.cuerpoCrudo || null };
  // Avisos que no cambian un cobro (merchant_order, mp-connect…): se aceptan y se guardan como descartados (algunos llegan sin firma)
  const aviso = a.normalizarWebhook(pedidoHttp);
  const guardar = (extra) => tenant.sistema(() => E.WebhookEntrante.create({
    SuscriptorId: fila.SuscriptorId, CredencialId: fila.id, pasarela: a.id, recibidoEn: new Date(), encabezados: JSON.stringify(encabezados(req.headers)),
    cuerpo: JSON.stringify(sanear({ query: req.query, body: req.body || null })), hashCuerpo: huella(req), firmaValida: true, intentos: 0, ...extra,
  })).catch((e) => { if (e && e.name === 'SequelizeUniqueConstraintError') return null; throw e; });
  // Getnet espera 204 (sin cuerpo); las demás, 200
  const recibido = () => (a.codigoRespuestaWebhook === 204 ? res.status(204).end() : res.status(a.codigoRespuestaWebhook || 200).json({ recibido: true }));
  if (!aviso) { await guardar({ estado: 'descartado', aviso: null }); return recibido(); }
  const cred = await tenant.sistema(() => C.paraUsar(fila)).catch(() => null);
  const v = cred ? a.validarWebhook(cred, pedidoHttp) : { valido: false, motivo: 'Credencial inutilizable' };
  if (!v.valido) {
    console.warn(`Webhook ${a.id} rechazado (credencial ${fila.id}): ${v.motivo || 'firma inválida'}`);
    throw new ErrorApi(401, 'firma_invalida', 'La firma o la autenticación del aviso no es válida. Revisá la clave secreta de webhooks (o el usuario y la clave de notificaciones) cargada en las credenciales.');
  }
  // proximoIntentoEn en 2 minutos: si el procesamiento inmediato se corta, el proceso de tareas lo retoma
  const w = await guardar({ estado: 'recibido', aviso: JSON.stringify(aviso), proximoIntentoEn: new Date(Date.now() + 2 * 60e3) });
  recibido();
  if (!w) return; // repetido: ya se recibió (y se procesó o se está procesando)
  const ctx = { pasarela: a.id, ambiente: fila.ambiente, credencialId: fila.id, aviso, webhookEntranteId: w.id };
  for (const fn of oyentes) setImmediate(() => tenant.run(fila.SuscriptorId, () => Promise.resolve(fn(ctx))).catch((e) => console.error(`Error al procesar un webhook de ${a.id}:`, e.message || e)));
}));
// Para comprobar a mano que la URL llega al servidor (sin revelar si el token existe)
r.get('/:pasarela/:token', (req, res) => res.json({ mensaje: 'URL de notificaciones del orquestador: solo recibe POST de la pasarela.' }));

module.exports = { router: r, alRecibir };
