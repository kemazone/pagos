// Mi suscripción: los datos del suscriptor de la sesión. Lo ve cualquier persona del equipo; lo cambia un ADMIN.
// Habilitar o deshabilitar la suscripción es de la plataforma (/plataforma/suscriptores).
const express = require('express');
const E = require('../entities');
const { soloRol } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');
const { texto, cuit } = require('../suscriptores');

const r = express.Router();
const vista = (s) => ({ id: s.id, nombre: s.nombre, cuit: s.cuit || null, activo: !!s.activo, creadoEn: s.createdAt });
// Suscriptor es global: se busca siempre por el de la sesión, nunca por un id que venga en el pedido
const propio = (req) => E.Suscriptor.findByPk(req.auth.suscriptorId);

r.get('/', asincrono(async (req, res) => res.json(vista(await propio(req)))));

r.patch('/', soloRol('ADMIN'), asincrono(async (req, res) => {
  const s = await propio(req), b = req.body || {};
  const cambios = {};
  if (b.nombre !== undefined) cambios.nombre = texto(b.nombre, 'nombre', 'Nombre');
  if (b.cuit !== undefined) {
    cambios.cuit = cuit(b.cuit);
    const otro = cambios.cuit && await E.Suscriptor.findOne({ where: { cuit: cambios.cuit } });
    if (otro && otro.id !== s.id) throw new ErrorApi(409, 'cuit_duplicado', `El CUIT ${cambios.cuit} ya está registrado en otra suscripción. Revisá el número o comunicate con la plataforma.`, { campo: 'cuit' });
  }
  if (!Object.keys(cambios).length) throw new ErrorApi(400, 'sin_cambios', 'No hay nada para cambiar: enviá «nombre» o «cuit».');
  await s.update(cambios);
  res.json(vista(s));
}));
module.exports = r;
