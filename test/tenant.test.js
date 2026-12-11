// Aislamiento por suscriptor: los hooks de src/tenant.js sobre un modelo simulado que guarda sus hooks
const assert = require('assert');
const { Op } = require('sequelize');
const tenant = require('../src/tenant');
const { ok, correr } = require('./ayuda');

const conteos = new Map(); // id -> SuscriptorId de los registros de Destino (para validar referencias)
const modelo = (name, asociaciones = {}) => { const hooks = {}; return { name, primaryKeyAttribute: 'id', associations: asociaciones, hooks, addHook: (h, f) => { hooks[h] = f; } }; };
const Destino = modelo('Destino');
Destino.count = async ({ where }) => { const c = tenant.contexto(); const id = where.id ?? where[Op.and]?.[0]?.id; return conteos.has(id) && (!c.suscriptorId || conteos.get(id) === c.suscriptorId) ? 1 : 0; };
const Cobro = modelo('Cobro', { Destino: { associationType: 'BelongsTo', foreignKey: 'DestinoId', target: Destino } });
const protegidos = new Set();
tenant.proteger(Destino, protegidos); tenant.proteger(Cobro, protegidos);
const inst = (datos, nuevo = true, cambiados = []) => ({ ...datos, dataValues: datos, isNewRecord: nuevo, changed: (k) => (k ? cambiados.includes(k) : cambiados), get: (k) => datos[k] });
const falla = async (fn, status, m) => { try { await fn(); } catch (e) { assert.strictEqual(e.status, status, `${m}: status ${e.status} ${e.message}`); console.log('  ✓', m); return; } assert.fail(m + ': no falló'); };

correr(async () => {
  await falla(() => Cobro.hooks.beforeFind({}), 500, 'sin contexto de suscriptor, la consulta FALLA (no devuelve todo)');
  await tenant.run(7, async () => {
    const o = { where: { estado: 'aprobado' } }; Cobro.hooks.beforeFind(o);
    ok(JSON.stringify(o.where[Op.and]) === JSON.stringify([{ estado: 'aprobado' }, { SuscriptorId: 7 }]), 'lectura: se agrega SuscriptorId del contexto al filtro');
    const c = {}; Cobro.hooks.beforeCount(c); ok(c.where.SuscriptorId === 7, 'conteo: también se filtra');
    const d = { where: { id: 1 } }; Cobro.hooks.beforeBulkDestroy(d); ok(d.where[Op.and][1].SuscriptorId === 7, 'borrado masivo: solo lo propio');
    const u = { where: { id: 1 }, attributes: { estado: 'x' } }; await Cobro.hooks.beforeBulkUpdate(u); ok(u.where[Op.and][1].SuscriptorId === 7, 'actualización masiva: solo lo propio');
    await falla(() => Cobro.hooks.beforeBulkUpdate({ where: {}, attributes: { SuscriptorId: 8 } }), 403, 'actualización masiva: no se puede cambiar el suscriptor');
    const n = inst({ importe: 10 }); await Cobro.hooks.beforeValidate(n, {}); ok(n.SuscriptorId === 7, 'alta: se sella el suscriptor del contexto');
    await falla(() => Cobro.hooks.beforeValidate(inst({ SuscriptorId: 8 }), {}), 403, 'alta: no se pueden crear datos para otro suscriptor');
    await falla(() => Cobro.hooks.beforeValidate(inst({ SuscriptorId: 7 }, false, ['SuscriptorId']), {}), 403, 'modificación: no se puede cambiar el suscriptor');
    await falla(() => Cobro.hooks.beforeUpdate({ SuscriptorId: 8 }), 403, 'modificar un registro de otro suscriptor: rechazado');
    await falla(() => Cobro.hooks.beforeDestroy({ SuscriptorId: 8 }), 403, 'borrar un registro de otro suscriptor: rechazado');
    conteos.set(50, 7); conteos.set(60, 8);
    await Cobro.hooks.beforeValidate(inst({ DestinoId: 50 }), {}); console.log('  ✓ referencia a un registro propio: aceptada');
    await falla(() => Cobro.hooks.beforeValidate(inst({ DestinoId: 60 }), {}), 400, 'referencia a un registro de otro suscriptor: rechazada');
    const bulk = [inst({}), inst({})]; await Cobro.hooks.beforeBulkCreate(bulk, {}); ok(bulk.every((b) => b.SuscriptorId === 7), 'alta masiva: se sella cada registro');
    ok(tenant.suscriptorActual() === 7, 'suscriptorActual() devuelve el del contexto');
  });
  await tenant.sistema(async () => {
    const o = { where: { id: 1 } }; Cobro.hooks.beforeFind(o); ok(o.where.id === 1 && !o.where[Op.and], 'sistema(): sin filtro, para tareas del sistema');
    ok(tenant.suscriptorActual() === null, 'sistema(): no hay suscriptor actual');
  });
  await falla(async () => tenant.run('abc', () => 1), 500, 'run() con un suscriptor inválido falla');
});
