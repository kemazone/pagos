// API keys del suscriptor. Se administran solo desde el panel (sesión de usuario con rol ADMIN), nunca con otra API key.
// La clave completa se devuelve UNA sola vez, en la respuesta de la creación; después solo se ve su prefijo.
const express = require('express');
const E = require('../entities');
const apikeys = require('../seguridad/apikeys');
const { soloRol } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');
const { pagina } = require('./paginacion');

const r = express.Router();
const vista = (k) => ({ id: k.id, nombre: k.nombre, ambiente: k.ambiente, prefijo: k.prefijo, activa: !k.revocadaEn, revocadaEn: k.revocadaEn || null, ultimoUso: k.ultimoUso || null, creadaEn: k.createdAt });
const noExiste = () => new ErrorApi(404, 'api_key_inexistente', 'No existe esa API key. Revisá el id en GET /api/v1/api-keys.');

r.get('/', asincrono(async (req, res) => {
  const where = {};
  if (req.query.ambiente !== undefined) {
    if (!apikeys.AMBIENTES.includes(req.query.ambiente)) throw new ErrorApi(400, 'ambiente_invalido', `«ambiente» debe ser ${apikeys.AMBIENTES.join(' o ')}.`, { campo: 'ambiente' });
    where.ambiente = req.query.ambiente;
  }
  res.json(await pagina(E.ApiKey, req.query, { where, mapear: vista }));
}));

r.post('/', soloRol('ADMIN'), asincrono(async (req, res) => {
  const { nombre, ambiente } = req.body || {};
  if (!nombre || typeof nombre !== 'string' || !nombre.trim()) throw new ErrorApi(400, 'dato_requerido', 'Completá «nombre» (por ejemplo, el sistema que la va a usar).', { campo: 'nombre' });
  if (nombre.length > 100) throw new ErrorApi(400, 'dato_invalido', '«nombre» admite hasta 100 caracteres.', { campo: 'nombre' });
  if (!apikeys.AMBIENTES.includes(ambiente)) throw new ErrorApi(400, 'ambiente_invalido', `«ambiente» debe ser ${apikeys.AMBIENTES.join(' o ')}.`, { campo: 'ambiente' });
  const g = apikeys.generar(ambiente);
  const k = await E.ApiKey.create({ nombre: nombre.trim(), ambiente, prefijo: g.prefijo, hash: g.hash, creadaPorId: req.auth.usuarioId });
  res.status(201).json({ ...vista(k), clave: g.clave, aviso: 'Guardá la clave ahora: no se vuelve a mostrar.' });
}));

// Revocar no borra: la clave queda en el listado como inactiva
r.post('/:id/revocar', soloRol('ADMIN'), asincrono(async (req, res) => {
  const id = Number(req.params.id);
  const k = Number.isInteger(id) ? await E.ApiKey.findOne({ where: { id } }) : null; // findOne respeta el aislamiento: la de otro suscriptor no existe
  if (!k) throw noExiste();
  if (!k.revocadaEn) await k.update({ revocadaEn: new Date() });
  res.json(vista(k));
}));
module.exports = r;
