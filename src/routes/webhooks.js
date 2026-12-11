// Webhooks entrantes de las pasarelas (docs/INTERFAZ-PASARELAS.md §10): /api/v1/webhooks/<pasarela>/<token>.
// Recepción rápida, sin consultar a la pasarela: se identifica la credencial por el token, se valida la firma y se responde.
// El aviso normalizado (solo una referencia) se entrega a quien se haya suscripto con alRecibir() (el servicio de cobros), en el
// contexto del suscriptor de la credencial; ese servicio confirma siempre el estado con consultarCobro.
const express = require('express');
const registro = require('../pasarelas/registro');
const C = require('../credenciales');
const tenant = require('../tenant');
const { ErrorApi, asincrono } = require('../middleware/errores');

const oyentes = [];
const alRecibir = (fn) => { oyentes.push(fn); return () => oyentes.splice(oyentes.indexOf(fn), 1); };
const noExiste = () => new ErrorApi(404, 'webhook_inexistente', 'URL de notificaciones inexistente. Copiá la URL de Pasarelas > credenciales.');

const r = express.Router();
r.post('/:pasarela/:token', asincrono(async (req, res) => {
  let a; try { a = registro.obtener(req.params.pasarela); } catch { throw noExiste(); }
  const fila = await C.porTokenWebhook(a.id, req.params.token);
  if (!fila) throw noExiste();
  const pedidoHttp = { headers: req.headers, query: req.query, body: req.body || {}, cuerpoCrudo: req.cuerpoCrudo || null };
  // Avisos que no cambian un cobro (merchant_order, mp-connect…): se aceptan y se descartan sin más (algunos llegan sin firma)
  const aviso = a.normalizarWebhook(pedidoHttp);
  if (!aviso) return res.status(200).json({ recibido: true });
  const cred = await tenant.sistema(() => C.paraUsar(fila)).catch(() => null);
  const v = cred ? a.validarWebhook(cred, pedidoHttp) : { valido: false, motivo: 'Credencial inutilizable' };
  if (!v.valido) {
    console.warn(`Webhook ${a.id} rechazado (credencial ${fila.id}): ${v.motivo || 'firma inválida'}`);
    throw new ErrorApi(401, 'firma_invalida', 'La firma del aviso no es válida. Revisá la clave secreta de webhooks cargada en las credenciales.');
  }
  res.status(200).json({ recibido: true });
  const ctx = { pasarela: a.id, ambiente: fila.ambiente, credencialId: fila.id, aviso };
  for (const fn of oyentes) setImmediate(() => tenant.run(fila.SuscriptorId, () => Promise.resolve(fn(ctx))).catch((e) => console.error(`Error al procesar un webhook de ${a.id}:`, e.message || e)));
}));
// Para comprobar a mano que la URL llega al servidor (sin revelar si el token existe)
r.get('/:pasarela/:token', (req, res) => res.json({ mensaje: 'URL de notificaciones del orquestador: solo recibe POST de la pasarela.' }));

module.exports = { router: r, alRecibir };
