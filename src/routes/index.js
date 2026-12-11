// Rutas de la versión 1 de la API: /api/v1/…  (docs/GUIA-API.md)
// Un cambio incompatible es una versión nueva (/api/v2) que convive con esta.
const express = require('express');
const fs = require('fs');
const path = require('path');
const E = require('../entities');
const { autenticar } = require('../middleware/auth');
const { noEncontrado, asincrono } = require('../middleware/errores');

const OPENAPI = path.join(__dirname, '..', '..', 'docs', 'openapi.yaml');
let version = '';
try { version = require('../../package.json').version; } catch { /* sin package.json */ }

const libre = (req, res, next) => next();
function v1({ limite = libre } = {}) {
  const r = express.Router();
  // Públicas
  r.get('/estado', (req, res) => res.json({ servicio: 'orquestador-pagos', version, hora: new Date().toISOString() }));
  r.get('/openapi.yaml', (req, res) => res.type('application/yaml').send(fs.readFileSync(OPENAPI, 'utf8')));
  r.use('/sesiones', require('./sesiones'));
  r.use('/webhooks', require('./webhooks').router); // de las pasarelas: el token de la URL identifica la credencial
  r.get('/pasarelas/:pasarela/oauth/regreso', require('./pasarelas').regresoOAuth); // vuelta del navegador desde la pasarela
  // Con credencial: desde acá todo corre en el contexto del suscriptor
  r.get('/yo', autenticar(), limite, asincrono(async (req, res) => {
    const a = req.auth, s = await E.Suscriptor.findByPk(a.suscriptorId);
    res.json({ tipo: a.tipo, suscriptor: { id: s.id, nombre: s.nombre }, ...(a.tipo === 'apikey' ? { ambiente: a.ambiente } : { usuarioId: a.usuarioId, rol: a.rol }) });
  }));
  r.use('/api-keys', autenticar({ soloPanel: true }), limite, require('./apikeys'));
  r.use('/pasarelas', autenticar(), limite, require('./pasarelas').router);
  r.use(noEncontrado);
  return r;
}
module.exports = { v1 };
