// Crea (o marca) un superadministrador de la plataforma: entra al panel y da de alta, habilita o deshabilita suscriptores.
// Uso: npm run crear-superadmin -- --usuario plataforma@empresa --clave "una-clave-larga" [--nombre "Mesa de ayuda"]
// Si el usuario ya existe, solo se lo marca como superadministrador (la clave se ignora: sigue entrando con la suya).
require('dotenv').config();
const { prepararUsuario, materializarUsuario } = require('./suscriptores');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
async function crear(E, tenant, { usuario, clave, nombre }) {
  return tenant.sistema(async () => {
    const p = await prepararUsuario(E, { usuario, clave, nombre });
    const u = await materializarUsuario(E, p);
    if (!u.esSuperAdmin) await u.update({ esSuperAdmin: true });
    return { usuario: u, existente: !!p.existente };
  });
}
if (require.main === module) {
  (async () => {
    const E = require('./entities'), tenant = require('./tenant');
    await E.sequelize.ensureDatabase(); await E.sequelize.sync();
    const r = await crear(E, tenant, { usuario: arg('usuario'), clave: arg('clave'), nombre: arg('nombre') });
    console.log(`${r.usuario.usuario} es superadministrador${r.existente ? ' (ya existía: entra con su clave de siempre)' : ''}. Entrá al panel en /panel/.`);
    await E.sequelize.close();
  })().catch((e) => { console.error(e.message || e); process.exit(1); });
}
module.exports = { crear };
