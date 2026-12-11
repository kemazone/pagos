// Formato único de error de la API (docs/GUIA-API.md, sección 3):
//   { "error": { "codigo": "…", "mensaje": "…", "campo"?: "…", "pasarela"?: "…", "detallePasarela"?: { }, "opciones"?: [ ] } }
// (opciones: valores entre los que hay que elegir, cuando el error lo pide; p. ej. los suscriptores de un usuario)
// (cobro: { id, estado } cuando la pasarela no respondió y el cobro quedó incierto: se consulta con GET /cobros/{id})
// - codigo: estable, en snake_case, para que el integrador lo programe
// - mensaje: en español, dice QUÉ HACER, no solo qué pasó
class ErrorApi extends Error {
  constructor(status, codigo, mensaje, extra = {}) {
    super(mensaje);
    this.status = status; this.codigo = codigo;
    for (const k of ['campo', 'pasarela', 'detallePasarela', 'opciones', 'cobro']) if (extra[k] !== undefined) this[k] = extra[k];
  }
}
const cuerpo = (e) => ({ error: { codigo: e.codigo, mensaje: e.message, ...(e.campo ? { campo: e.campo } : {}), ...(e.pasarela ? { pasarela: e.pasarela } : {}), ...(e.detallePasarela ? { detallePasarela: e.detallePasarela } : {}), ...(e.opciones ? { opciones: e.opciones } : {}), ...(e.cobro ? { cobro: e.cobro } : {}) } });

// Envuelve un manejador async para que sus errores lleguen al manejador de errores (Express 4 no lo hace solo)
const asincrono = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const noEncontrado = (req, res, next) => next(new ErrorApi(404, 'ruta_inexistente', `No existe ${req.method} ${req.baseUrl}${req.path}. Revisá la ruta en la documentación (GET /api/v1/openapi.yaml).`));

// Traduce cualquier error a la respuesta con formato único. Los errores 500 se registran en el log y no exponen detalles internos.
// eslint-disable-next-line no-unused-vars
const manejador = (e, req, res, next) => {
  let r = e;
  if (e && e.type === 'entity.parse.failed') r = new ErrorApi(400, 'json_invalido', 'El cuerpo del pedido no es un JSON válido: revisá comillas, comas y llaves.');
  else if (e && e.type === 'entity.too.large') r = new ErrorApi(413, 'pedido_muy_grande', 'El cuerpo del pedido es demasiado grande.');
  else if (e && (e.name === 'SequelizeValidationError' || e.name === 'SequelizeUniqueConstraintError')) {
    const d = (e.errors && e.errors[0]) || {};
    r = new ErrorApi(e.name === 'SequelizeUniqueConstraintError' ? 409 : 400, e.name === 'SequelizeUniqueConstraintError' ? 'duplicado' : 'dato_invalido', `Revisá el campo «${d.path || '?'}»: ${d.message || 'valor inválido'}.`, { campo: d.path });
  } else if (!(e instanceof ErrorApi)) {
    const status = Number(e && e.status) || 500;
    r = status < 500 ? new ErrorApi(status, (e && e.codigo) || 'pedido_invalido', (e && e.message) || 'Pedido inválido', e || {})
      : new ErrorApi(500, 'error_interno', 'Ocurrió un error inesperado. Reintentá en unos minutos; si se repite, avisá a soporte con la hora del pedido.');
  }
  if (r.status >= 500) console.error(`Error en ${req.method} ${String(req.originalUrl || '').split('?')[0]}:`, e);
  if (res.headersSent) return;
  res.status(r.status).json(cuerpo(r));
};
module.exports = { ErrorApi, asincrono, noEncontrado, manejador, cuerpo };
