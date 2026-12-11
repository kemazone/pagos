// Entidades reales (sin conectarse a la base): todo lo que no es global pertenece a un suscriptor y queda protegido por src/tenant.js
process.env.DB_DIALECT = process.env.DB_DIALECT || 'mssql';
const { ok, correr } = require('./ayuda');
const E = require('../src/entities');

correr(async () => {
  const GLOBALES = new Set(['Suscriptor', 'Usuario']);
  const modelos = Object.values(E.sequelize.models).filter((m) => m.name !== 'SchemaMigracion');
  for (const M of modelos) {
    if (GLOBALES.has(M.name)) { ok(!M.rawAttributes.SuscriptorId, `${M.name}: global, sin SuscriptorId`); continue; }
    ok(M.rawAttributes.SuscriptorId && M.rawAttributes.SuscriptorId.allowNull === false, `${M.name}: SuscriptorId obligatorio`);
    ok(E.PROTEGIDOS.has(M) && ['beforeFind', 'beforeCount', 'beforeValidate', 'beforeBulkUpdate', 'beforeBulkDestroy', 'beforeUpdate', 'beforeDestroy'].every((h) => M.hasHook(h)), `${M.name}: protegido por los hooks de aislamiento`);
  }
  const k = E.ApiKey.rawAttributes; ok(!k.clave && k.hash && k.prefijo, 'ApiKey guarda hash y prefijo, nunca la clave');
  const tenant = require('../src/tenant');
  let inalterable = null; try { await tenant.sistema(() => E.EventoCobro.update({ tipo: 'x' }, { where: { id: 1 } })); } catch (e) { inalterable = e; }
  ok(inalterable && inalterable.codigo === 'evento_inalterable', 'el registro de eventos no se puede modificar');
  let fallo = null; try { await E.ApiKey.findAll(); } catch (e) { fallo = e; } ok(fallo && fallo.codigo === 'sin_suscriptor', 'consultar sin contexto de suscriptor falla antes de llegar a la base');
});
