// Aislamiento por suscriptor (multisuscriptor). Tomado de src/tenant.js de gestión de bienes («empresa» pasa a ser «suscriptor»).
//
// Cada pedido autenticado corre dentro de un "contexto de suscriptor" (AsyncLocalStorage). Todos los modelos con datos de un suscriptor
// se protegen con hooks de Sequelize, de modo que NINGUNA consulta pueda ver o tocar datos de otro suscriptor aunque el código que la
// escribe se olvide del filtro:
//   - lecturas, conteos, actualizaciones y borrados masivos: se agrega automáticamente  SuscriptorId = <suscriptor del contexto>
//   - altas: se sella SuscriptorId; si el dato trae otro suscriptor, se rechaza
//   - modificaciones: no se puede cambiar el suscriptor de un registro
//   - referencias (claves foráneas): deben apuntar a registros del mismo suscriptor
//   - sin contexto de suscriptor se FALLA (no se devuelve todo): las tareas del sistema (inicio de sesión, migraciones, webhooks
//     entrantes, tareas programadas) se declaran con sistema() y resuelven el suscriptor explícitamente
// A diferencia de gestión de bienes no hay catálogo global: todo dato de negocio pertenece a un suscriptor.
const { AsyncLocalStorage } = require('async_hooks');
const { Op } = require('sequelize');

const CAMPO = 'SuscriptorId';
const als = new AsyncLocalStorage();
const error = (status, codigo, m) => Object.assign(new Error(m), { status, codigo });
const prohibido = (m) => error(403, 'otro_suscriptor', m);

const contexto = () => als.getStore() || null;
// Ejecuta fn en el contexto de un suscriptor
const run = (suscriptorId, fn) => {
  const id = Number(suscriptorId);
  if (!Number.isInteger(id) || id <= 0) throw error(500, 'sin_suscriptor', 'Contexto de suscriptor inválido');
  return als.run({ suscriptorId: id }, fn);
};
// Ejecuta fn sin filtro por suscriptor: SOLO para tareas del sistema
const sistema = (fn) => als.run({ sistema: true }, fn);
const suscriptorActual = () => { const c = contexto(); return c && !c.sistema && c.suscriptorId ? c.suscriptorId : null; };

// Suscriptor del contexto; null = sistema (sin filtro). Sin contexto: error.
function exigir(Model) {
  const c = contexto();
  if (c && c.sistema) return null;
  if (c && c.suscriptorId) return c.suscriptorId;
  throw error(500, 'sin_suscriptor', `Operación sin suscriptor activo sobre ${Model.name}`);
}
const filtrar = (where, cond) => (where ? { [Op.and]: [where, cond] } : cond);

// Valida que las claves foráneas apunten a registros del mismo suscriptor. valores: { campo: valor }
async function validarRefs(Model, valores, transaction, protegidos, cache = new Map()) {
  for (const a of Object.values(Model.associations || {})) {
    if (a.associationType !== 'BelongsTo') continue;
    const fk = a.foreignKey;
    if (fk === CAMPO || fk === Model.primaryKeyAttribute || !(fk in valores) || !protegidos.has(a.target)) continue;
    const v = valores[fk];
    if (v === null || v === undefined || v === '') continue;
    const clave = `${a.target.name}:${v}`;
    if (!cache.has(clave)) cache.set(clave, (await a.target.count({ where: { [a.target.primaryKeyAttribute]: v }, transaction })) > 0); // el conteo ya respeta el contexto
    if (!cache.get(clave)) throw error(400, 'referencia_invalida', `Referencia inválida en "${fk}": no existe o es de otro suscriptor`);
  }
}

// Registra los hooks de protección en un modelo con datos de un suscriptor. protegidos: Set con todos los modelos protegidos.
function proteger(Model, protegidos) {
  protegidos.add(Model);
  const lectura = (options) => { const id = exigir(Model); if (id) options.where = filtrar(options.where, { [CAMPO]: id }); };
  Model.addHook('beforeFind', lectura);
  Model.addHook('beforeCount', lectura);
  Model.addHook('beforeBulkDestroy', (options) => { const id = exigir(Model); if (id) options.where = filtrar(options.where, { [CAMPO]: id }); });
  Model.addHook('beforeBulkUpdate', async (options) => {
    const id = exigir(Model);
    if (!id) return;
    const v = options.attributes || {};
    if (CAMPO in v && Number(v[CAMPO]) !== id) throw prohibido('No se puede cambiar el suscriptor de un registro');
    options.where = filtrar(options.where, { [CAMPO]: id });
    await validarRefs(Model, v, options.transaction, protegidos);
  });
  const sellar = (inst, id) => {
    if (inst[CAMPO] === null || inst[CAMPO] === undefined) inst[CAMPO] = id;
    else if (Number(inst[CAMPO]) !== id) throw prohibido('No se pueden crear datos para otro suscriptor');
  };
  Model.addHook('beforeValidate', async (inst, options) => {
    const id = exigir(Model);
    if (!id) return;
    if (inst.isNewRecord) {
      sellar(inst, id);
      await validarRefs(Model, inst.dataValues, options && options.transaction, protegidos);
    } else {
      if (inst.changed(CAMPO)) throw prohibido('No se puede cambiar el suscriptor de un registro');
      const cambios = inst.changed() || [];
      await validarRefs(Model, Object.fromEntries(cambios.map((k) => [k, inst.get(k)])), options && options.transaction, protegidos);
    }
  });
  Model.addHook('beforeBulkCreate', async (instancias, options) => {
    const id = exigir(Model);
    if (!id) return;
    const cache = new Map();
    for (const inst of instancias) { sellar(inst, id); await validarRefs(Model, inst.dataValues, options && options.transaction, protegidos, cache); }
  });
  const propio = (inst) => {
    const id = exigir(Model);
    if (id && Number(inst[CAMPO]) !== id) throw prohibido('El registro pertenece a otro suscriptor');
  };
  Model.addHook('beforeUpdate', propio);
  Model.addHook('beforeDestroy', propio);
}

module.exports = { CAMPO, run, sistema, contexto, suscriptorActual, proteger, validarRefs };
