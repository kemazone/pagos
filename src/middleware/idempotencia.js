// Idempotency-Key (docs/ARQUITECTURA.md, sección 7; docs/GUIA-API.md, sección 4).
// - Misma clave y mismo pedido: devuelve la respuesta guardada (con el encabezado Idempotency-Replayed: true), sin volver a ejecutar.
// - Misma clave con otro cuerpo u otra ruta: 409 idempotencia_conflicto.
// - Misma clave mientras el primer pedido sigue en curso: 409 idempotencia_en_curso.
// - Si la respuesta fue un error 5xx, la clave se libera para poder reintentar.
// Las claves son por suscriptor (la tabla está protegida por src/tenant.js). Usar DESPUÉS de autenticar().
const crypto = require('crypto');
const E = require('../entities');
const { ErrorApi, asincrono } = require('./errores');

const huella = (req) => crypto.createHash('sha256').update(JSON.stringify([req.method, req.baseUrl + req.path, req.body ?? null])).digest('hex');

// idempotencia({ obligatoria: true }) en todo POST que mueve dinero
const idempotencia = ({ obligatoria = false } = {}) => asincrono(async (req, res, next) => {
  const clave = req.get('Idempotency-Key');
  if (!clave) {
    if (obligatoria) throw new ErrorApi(400, 'falta_idempotency_key', 'Esta operación mueve dinero: enviá el encabezado Idempotency-Key con un valor único por operación (por ejemplo un UUID) y reutilizalo si reintentás.', { campo: 'Idempotency-Key' });
    return next();
  }
  if (clave.length > 255) throw new ErrorApi(400, 'idempotency_key_invalida', 'Idempotency-Key admite hasta 255 caracteres.', { campo: 'Idempotency-Key' });
  const h = huella(req), ruta = req.baseUrl + req.path;
  const previo = await E.PedidoIdempotente.findOne({ where: { clave } });
  if (previo) {
    if (previo.huella !== h) throw new ErrorApi(409, 'idempotencia_conflicto', 'Ya usaste esta Idempotency-Key con otro pedido. Generá una clave nueva para una operación distinta.', { campo: 'Idempotency-Key' });
    if (previo.estado === null || previo.estado === undefined) throw new ErrorApi(409, 'idempotencia_en_curso', 'El pedido original con esta Idempotency-Key todavía se está procesando. Reintentá en unos segundos.');
    res.set('Idempotency-Replayed', 'true');
    return res.status(previo.estado).type('application/json').send(previo.respuesta);
  }
  let registro;
  try { registro = await E.PedidoIdempotente.create({ clave, ruta, huella: h, estado: null }); } catch (e) {
    if (e && e.name === 'SequelizeUniqueConstraintError') throw new ErrorApi(409, 'idempotencia_en_curso', 'El pedido original con esta Idempotency-Key todavía se está procesando. Reintentá en unos segundos.');
    throw e;
  }
  const json = res.json.bind(res);
  res.json = (cuerpo) => {
    const estado = res.statusCode;
    const guardar = estado >= 500 ? registro.destroy() : registro.update({ estado, respuesta: JSON.stringify(cuerpo) });
    Promise.resolve(guardar).catch((e) => console.error('No se pudo guardar la respuesta idempotente:', e));
    return json(cuerpo);
  };
  next();
});
module.exports = { idempotencia, huella };
