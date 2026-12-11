// Alta de un suscriptor con su primer administrador desde la consola. Lo habitual es hacerlo desde el panel
// (Plataforma > Suscriptores, con un usuario superadministrador); este comando queda para emergencias o instalaciones sin panel.
// Uso: npm run crear-suscriptor -- --nombre "Comercio SA" --usuario admin@comercio --clave "…" [--cuit 30-…]
// Si el usuario ya existe, solo se lo agrega como ADMIN del suscriptor nuevo (la clave se ignora).
require('dotenv').config();
const { crearSuscriptor } = require('./suscriptores');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
// Firma anterior ({ nombre, cuit, usuario, clave }), que usan los tests
const crear = (E, tenant, { nombre, cuit, usuario, clave }) => crearSuscriptor(E, tenant, { nombre, cuit, administrador: { usuario, clave } });

if (require.main === module) {
  (async () => {
    const E = require('./entities'), tenant = require('./tenant');
    await E.sequelize.ensureDatabase(); await E.sequelize.sync();
    const r = await crear(E, tenant, { nombre: arg('nombre'), cuit: arg('cuit'), usuario: arg('usuario'), clave: arg('clave') });
    console.log(`Suscriptor «${r.suscriptor.nombre}» creado (id ${r.suscriptor.id}); administrador: ${r.usuario.usuario}`);
    await E.sequelize.close();
  })().catch((e) => { console.error(e.message || e); process.exit(1); });
}
module.exports = { crear };
