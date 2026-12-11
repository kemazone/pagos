// Paginación por cursor (docs/GUIA-API.md, sección 4): ?limite=50&cursor=…  ->  { datos: [...], siguiente: "<cursor>" | null }
// El cursor es opaco para el integrador (hoy codifica el último id entregado).
const { Op } = require('sequelize');
const { ErrorApi } = require('../middleware/errores');

const MAXIMO = 100, PREDETERMINADO = 50;
const codificar = (id) => Buffer.from(`id:${id}`).toString('base64url');
function leer(query) {
  const limite = query.limite === undefined ? PREDETERMINADO : Number(query.limite);
  if (!Number.isInteger(limite) || limite < 1 || limite > MAXIMO) throw new ErrorApi(400, 'limite_invalido', `«limite» debe ser un entero entre 1 y ${MAXIMO}.`, { campo: 'limite' });
  let desde = 0;
  if (query.cursor !== undefined) {
    const m = /^id:(\d+)$/.exec(Buffer.from(String(query.cursor), 'base64url').toString());
    if (!m) throw new ErrorApi(400, 'cursor_invalido', 'El cursor no es válido: usá el valor de «siguiente» de la página anterior tal cual.', { campo: 'cursor' });
    desde = Number(m[1]);
  }
  return { limite, desde };
}
// Busca una página de Model (ordenada por id). where: filtros adicionales
async function pagina(Model, query, { where = {}, mapear = (x) => x } = {}) {
  const { limite, desde } = leer(query);
  const filas = await Model.findAll({ where: { ...where, id: { [Op.gt]: desde } }, order: [['id', 'ASC']], limit: limite + 1 });
  const hay = filas.length > limite, datos = filas.slice(0, limite);
  return { datos: datos.map(mapear), siguiente: hay ? codificar(datos[datos.length - 1].id) : null };
}
module.exports = { pagina, leer, codificar };
