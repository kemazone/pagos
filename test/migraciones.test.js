// Runner de migraciones: aplica las pendientes en orden, una sola vez, y --estado solo informa
const fs = require('fs'), os = require('os'), path = require('path');
const { ok, correr } = require('./ayuda');
const { migrar, archivos } = require('../src/migraciones');

correr(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')), corridas = [];
  global.__corridas = corridas;
  for (const n of ['002_b.js', '001_a.js', 'helpers.js', 'index.js']) fs.writeFileSync(path.join(dir, n), `module.exports = { descripcion: '${n}', up: async () => { global.__corridas.push('${n}'); } };`);
  ok(JSON.stringify(archivos(dir)) === '["001_a.js","002_b.js"]', 'solo toma NNN_nombre.js, en orden');
  const filas = [];
  const sequelize = { define: () => ({ sync: async () => {}, findAll: async () => filas.slice(), create: async (f) => { filas.push(f); } }), getQueryInterface: () => ({}) };
  const estado = await migrar(sequelize, { aplicar: false, dir, log: () => {} }); ok(estado.pendientes.length === 2 && !corridas.length, '--estado: informa pendientes sin aplicar');
  const r1 = await migrar(sequelize, { dir, log: () => {} }); ok(JSON.stringify(corridas) === '["001_a.js","002_b.js"]' && r1.aplicadas.length === 2, 'aplica las pendientes en orden');
  const r2 = await migrar(sequelize, { dir, log: () => {} }); ok(r2.aplicadas.length === 0 && corridas.length === 2, 'una migración aplicada no se repite');
  ok(archivos().length === 0, 'el proyecto todavía no tiene migraciones (las tablas nuevas las crea sync())');
});
