// Equipo: las personas que entran al panel de esta suscripción y su rol. Lo ve cualquiera del equipo; lo cambia un ADMIN.
// El id de cada persona es el de su usuario. Las pertenencias (UsuarioSuscriptor) están aisladas por suscriptor: la persona de
// otra suscripción no existe acá (404). Los usuarios son globales: el nombre y la clave son de la persona, no de la suscripción,
// así que desde acá no se cambian. Nadie se borra: se desactiva y se puede reactivar.
const express = require('express');
const E = require('../entities');
const tenant = require('../tenant');
const { soloRol } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');
const { pagina } = require('./paginacion');
const { prepararUsuario, materializarUsuario, ROLES } = require('../suscriptores');

const r = express.Router();
const noExiste = () => new ErrorApi(404, 'usuario_inexistente', 'Esa persona no está en tu equipo. Revisá el id en GET /api/v1/usuarios.');
const rolValido = (v) => {
  if (!ROLES.includes(v)) throw new ErrorApi(400, 'rol_invalido', '«rol» debe ser ADMIN (administra todo, incluidas pasarelas y API keys) u OPERADOR (consulta y opera cobros).', { campo: 'rol' });
  return v;
};
const usuarioDe = (m) => tenant.sistema(() => E.Usuario.findByPk(m.UsuarioId));
const vista = (m, u, req) => ({ id: u.id, usuario: u.usuario, nombre: u.nombre, rol: m.rol, activo: !!m.activo && !!u.activo,
  ...(u.activo ? {} : { bloqueado: true }), desde: m.createdAt, vos: u.id === req.auth.usuarioId });

r.get('/', asincrono(async (req, res) => {
  const p = await pagina(E.UsuarioSuscriptor, req.query);
  const datos = [];
  for (const m of p.datos) { const u = await usuarioDe(m); if (u) datos.push(vista(m, u, req)); }
  res.json({ datos, siguiente: p.siguiente });
}));

// Sumar a alguien. Si su usuario ya existe (por ejemplo, trabaja en otra suscripción), entra con su clave de siempre.
r.post('/', soloRol('ADMIN'), asincrono(async (req, res) => {
  const b = req.body || {};
  const rol = rolValido(b.rol);
  const p = await tenant.sistema(() => prepararUsuario(E, b));
  if (p.existente) {
    const m = await E.UsuarioSuscriptor.findOne({ where: { UsuarioId: p.existente.id } });
    if (m) throw new ErrorApi(409, 'ya_es_del_equipo', m.activo ? `«${p.existente.usuario}» ya está en tu equipo.` : `«${p.existente.usuario}» ya está en tu equipo, desactivado: reactivalo desde la lista.`, { campo: 'usuario' });
  }
  const u = await tenant.sistema(() => materializarUsuario(E, p));
  const m = await E.UsuarioSuscriptor.create({ UsuarioId: u.id, rol, activo: true });
  res.status(201).json({ ...vista(m, u, req), existente: !!p.existente });
}));

// Cambiar el rol o desactivar / reactivar. Sobre uno mismo no: así siempre queda al menos un administrador activo.
r.patch('/:id', soloRol('ADMIN'), asincrono(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const m = Number.isInteger(id) ? await E.UsuarioSuscriptor.findOne({ where: { UsuarioId: id } }) : null;
  if (!m) throw noExiste();
  if (id === req.auth.usuarioId) throw new ErrorApi(409, 'sobre_vos_mismo', 'No podés cambiar tu propio rol ni desactivarte: pedíselo a otro administrador de la suscripción.');
  const cambios = {};
  if (b.rol !== undefined) cambios.rol = rolValido(b.rol);
  if (b.activo !== undefined) {
    if (typeof b.activo !== 'boolean') throw new ErrorApi(400, 'dato_invalido', '«activo» debe ser true o false.', { campo: 'activo' });
    cambios.activo = b.activo;
  }
  if (!Object.keys(cambios).length) throw new ErrorApi(400, 'sin_cambios', 'No hay nada para cambiar: enviá «rol» o «activo».');
  await m.update(cambios);
  res.json(vista(m, await usuarioDe(m), req));
}));
module.exports = r;
