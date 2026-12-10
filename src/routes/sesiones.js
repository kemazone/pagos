// Inicio de sesión del panel: usuario y clave -> JWT con el suscriptor activo
const express = require('express');
const bcrypt = require('bcryptjs');
const E = require('../entities');
const tenant = require('../tenant');
const { firmar } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');

const r = express.Router();
const invalidas = () => new ErrorApi(401, 'usuario_o_clave_incorrectos', 'Usuario o clave incorrectos. Revisalos y reintentá.');

r.post('/', asincrono(async (req, res) => {
  const { usuario, clave, suscriptorId } = req.body || {};
  if (!usuario || typeof usuario !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Completá «usuario».', { campo: 'usuario' });
  if (!clave || typeof clave !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Completá «clave».', { campo: 'clave' });
  const resultado = await tenant.sistema(async () => {
    const u = await E.Usuario.findOne({ where: { usuario } });
    if (!u || !u.activo || !(await bcrypt.compare(clave, u.claveHash))) throw invalidas();
    const membresias = await E.UsuarioSuscriptor.findAll({ where: { UsuarioId: u.id, activo: true } });
    const suscriptores = [];
    for (const m of membresias) { const s = await E.Suscriptor.findByPk(m.SuscriptorId); if (s && s.activo) suscriptores.push({ id: s.id, nombre: s.nombre, rol: m.rol }); }
    if (!suscriptores.length) throw new ErrorApi(403, 'sin_suscriptor', 'Tu usuario no tiene ninguna suscripción activa. Pedile acceso a un administrador.');
    let elegido;
    if (suscriptorId !== undefined) {
      elegido = suscriptores.find((s) => s.id === Number(suscriptorId));
      if (!elegido) throw new ErrorApi(403, 'sin_acceso_al_suscriptor', 'No tenés acceso a ese suscriptor: elegí uno de «opciones».', { campo: 'suscriptorId', opciones: suscriptores });
    } else if (suscriptores.length === 1) elegido = suscriptores[0];
    else throw new ErrorApi(409, 'elegir_suscriptor', 'Tu usuario opera en varios suscriptores: repetí el pedido indicando «suscriptorId» (uno de «opciones»).', { campo: 'suscriptorId', opciones: suscriptores });
    return { u, elegido, suscriptores };
  });
  const { u, elegido, suscriptores } = resultado;
  res.status(201).json({ token: firmar(u.id, elegido.id), suscriptor: elegido, suscriptores, usuario: { id: u.id, usuario: u.usuario, nombre: u.nombre } });
}));
module.exports = r;
