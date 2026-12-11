// Alta de un suscriptor con su primer usuario administrador (hasta que exista la pantalla de la plataforma).
// Uso: npm run crear-suscriptor -- --nombre "Comercio SA" --usuario admin@comercio --clave "…" [--cuit 30-…]
// Si el usuario ya existe, solo se lo agrega como ADMIN del suscriptor nuevo (la clave se ignora).
require('dotenv').config();
const bcrypt = require('bcryptjs');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
async function crear(E, tenant, { nombre, cuit, usuario, clave }) {
  if (!nombre || !usuario) throw new Error('Faltan --nombre y --usuario');
  const s = await tenant.sistema(() => E.Suscriptor.create({ nombre, cuit: cuit || null, activo: true }));
  let u = await tenant.sistema(() => E.Usuario.findOne({ where: { usuario } }));
  if (!u) {
    if (!clave || clave.length < 10) throw new Error('El usuario es nuevo: indicá --clave con al menos 10 caracteres');
    u = await tenant.sistema(async () => E.Usuario.create({ usuario, claveHash: await bcrypt.hash(clave, 10), nombre: usuario, activo: true }));
  }
  await tenant.run(s.id, () => E.UsuarioSuscriptor.create({ UsuarioId: u.id, rol: 'ADMIN', activo: true }));
  return { suscriptor: s, usuario: u };
}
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
