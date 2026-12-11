// Rutas de la versión 1 de la API: /api/v1/…  (docs/GUIA-API.md)
// Un cambio incompatible es una versión nueva (/api/v2) que convive con esta.
const express = require('express');
const fs = require('fs');
const path = require('path');
const E = require('../entities');
const { autenticar } = require('../middleware/auth');
const tenant = require('../tenant');
const { suscriptoresDe } = require('./sesiones');
const { noEncontrado, asincrono } = require('../middleware/errores');

const OPENAPI = path.join(__dirname, '..', '..', 'docs', 'openapi.yaml');
let version = '';
try { version = require('../../package.json').version; } catch { /* sin package.json */ }

const libre = (req, res, next) => next();
function v1({ limite = libre, intentos } = {}) {
  const r = express.Router();
  // Públicas
  r.get('/estado', (req, res) => res.json({ servicio: 'orquestador-pagos', version, hora: new Date().toISOString() }));
  r.get('/openapi.yaml', (req, res) => res.type('application/yaml').send(fs.readFileSync(OPENAPI, 'utf8')));
  r.use('/sesiones', require('./sesiones').crear({ intentos }));
  // Webhooks salientes (destinos y entregas del suscriptor): antes que los de las pasarelas, que son públicos
  const salientes = require('./destinos');
  r.use('/webhooks/destinos', autenticar(), limite, salientes.destinos);
  r.use('/webhooks/entregas', autenticar(), limite, salientes.entregas);
  r.use('/webhooks', require('./webhooks').router); // de las pasarelas: el token de la URL identifica la credencial
  r.get('/pasarelas/:pasarela/oauth/regreso', require('./pasarelas').regresoOAuth); // vuelta del navegador desde la pasarela
  // Con credencial: desde acá todo corre en el contexto del suscriptor
  r.get('/yo', autenticar({ sinSuscriptor: true }), limite, asincrono(async (req, res) => {
    const a = req.auth, s = a.suscriptorId ? await E.Suscriptor.findByPk(a.suscriptorId) : null;
    if (a.tipo === 'apikey') return res.json({ tipo: a.tipo, suscriptor: { id: s.id, nombre: s.nombre }, ambiente: a.ambiente });
    const u = await tenant.sistema(() => E.Usuario.findByPk(a.usuarioId));
    res.json({ tipo: a.tipo, suscriptor: s ? { id: s.id, nombre: s.nombre } : null, usuarioId: a.usuarioId, rol: a.rol,
      usuario: { id: u.id, usuario: u.usuario, nombre: u.nombre }, suscriptores: await suscriptoresDe(a.usuarioId),
      ...(a.esSuperAdmin ? { esSuperAdmin: true, plataforma: !s } : {}) });
  }));
  r.use('/api-keys', autenticar({ soloPanel: true }), limite, require('./apikeys'));
  r.use('/usuarios', autenticar({ soloPanel: true }), limite, require('./usuarios'));
  r.use('/suscriptor', autenticar({ soloPanel: true }), limite, require('./suscriptor'));
  r.use('/plataforma', autenticar({ plataforma: true }), limite, require('./plataforma'));
  r.use('/pasarelas', autenticar(), limite, require('./pasarelas').router);
  r.use('/cobros', autenticar(), limite, require('./cobros'));
  r.use(noEncontrado);
  return r;
}
module.exports = { v1 };
