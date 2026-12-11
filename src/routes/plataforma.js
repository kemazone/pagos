// Plataforma: alta, edición y habilitación de suscriptores. Solo superadministradores, desde el panel (autenticar({ plataforma: true })).
// Corre como sistema: cada consulta filtra explícitamente por suscriptor. La plataforma ve los datos de alta de cada suscriptor
// y quiénes lo administran, nunca sus datos de negocio (credenciales, cobros, API keys).
const express = require('express');
const E = require('../entities');
const tenant = require('../tenant');
const { ErrorApi, asincrono } = require('../middleware/errores');
const { pagina } = require('./paginacion');
const { texto, cuit, crearSuscriptor } = require('../suscriptores');

const r = express.Router();
const noExiste = () => new ErrorApi(404, 'suscriptor_inexistente', 'No existe ese suscriptor. Revisá el id en GET /api/v1/plataforma/suscriptores.');

// Administradores activos y cantidad de personas activas de un suscriptor
async function equipo(s) {
  const m = await E.UsuarioSuscriptor.findAll({ where: { [tenant.CAMPO]: s.id, activo: true } });
  const administradores = [];
  for (const x of m.filter((y) => y.rol === 'ADMIN')) {
    const u = await E.Usuario.findByPk(x.UsuarioId);
    if (u) administradores.push({ id: u.id, usuario: u.usuario, nombre: u.nombre });
  }
  return { administradores, usuarios: m.length };
}
const vista = async (s) => ({ id: s.id, nombre: s.nombre, cuit: s.cuit || null, activo: !!s.activo, creadoEn: s.createdAt, ...(await equipo(s)) });

async function buscar(id) {
  const n = Number(id);
  const s = Number.isInteger(n) ? await E.Suscriptor.findByPk(n) : null;
  if (!s) throw noExiste();
  return s;
}
async function cuitLibre(c, id) {
  if (!c) return;
  const otro = await E.Suscriptor.findOne({ where: { cuit: c } });
  if (otro && otro.id !== id) throw new ErrorApi(409, 'cuit_duplicado', `El CUIT ${c} ya es de «${otro.nombre}». Revisá el número.`, { campo: 'cuit' });
}

r.get('/suscriptores', asincrono(async (req, res) => {
  const where = {};
  if (req.query.activo !== undefined) {
    if (!['true', 'false'].includes(req.query.activo)) throw new ErrorApi(400, 'dato_invalido', '«activo» debe ser true o false.', { campo: 'activo' });
    where.activo = req.query.activo === 'true';
  }
  const p = await pagina(E.Suscriptor, req.query, { where });
  const datos = [];
  for (const s of p.datos) datos.push(await vista(s)); // una página (≤100): las consultas por suscriptor son pocas
  res.json({ datos, siguiente: p.siguiente });
}));

r.get('/suscriptores/:id', asincrono(async (req, res) => res.json(await vista(await buscar(req.params.id)))));

// Alta con su primer administrador. Si el usuario ya existe, se lo suma como administrador y sigue entrando con su clave.
r.post('/suscriptores', asincrono(async (req, res) => {
  const b = req.body || {};
  if (b.administrador !== undefined && (typeof b.administrador !== 'object' || b.administrador === null)) {
    throw new ErrorApi(400, 'dato_invalido', '«administrador» tiene que ser un objeto con usuario, nombre y clave.', { campo: 'administrador' });
  }
  const r2 = await crearSuscriptor(E, tenant, { nombre: b.nombre, cuit: b.cuit, administrador: b.administrador || {} });
  res.status(201).json({ ...(await vista(r2.suscriptor)),
    administrador: { id: r2.usuario.id, usuario: r2.usuario.usuario, nombre: r2.usuario.nombre, existente: r2.existente } });
}));

r.patch('/suscriptores/:id', asincrono(async (req, res) => {
  const s = await buscar(req.params.id), b = req.body || {};
  const cambios = {};
  if (b.nombre !== undefined) cambios.nombre = texto(b.nombre, 'nombre', 'Nombre');
  if (b.cuit !== undefined) { cambios.cuit = cuit(b.cuit); await cuitLibre(cambios.cuit, s.id); }
  if (!Object.keys(cambios).length) throw new ErrorApi(400, 'sin_cambios', 'No hay nada para cambiar: enviá «nombre» o «cuit».');
  await s.update(cambios);
  res.json(await vista(s));
}));

// Habilitar / deshabilitar. Deshabilitado: sus API keys y sesiones dejan de funcionar en el acto (403 suscriptor_deshabilitado);
// no se borra nada y se puede volver a habilitar.
const estado = (activo) => asincrono(async (req, res) => {
  const s = await buscar(req.params.id);
  if (!!s.activo !== activo) await s.update({ activo });
  res.json(await vista(s));
});
r.post('/suscriptores/:id/habilitar', estado(true));
r.post('/suscriptores/:id/deshabilitar', estado(false));

module.exports = r;
