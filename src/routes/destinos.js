// Webhooks salientes: destinos del suscriptor y entregas (docs/INTERFAZ-PASARELAS.md §11 y §13).
// Consultar: cualquier credencial. Crear, desactivar y reenviar: una API key (en su ambiente) o el panel con rol ADMIN.
const express = require('express');
const E = require('../entities');
const S = require('../webhooks-salientes');
const { pagina } = require('./paginacion');
const { soloRol } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');

const AMBIENTES = ['prueba', 'produccion'];
const escribir = (req, res, next) => (req.auth.tipo === 'apikey' ? next() : soloRol('ADMIN')(req, res, next));
const ambiente = (req) => {
  if (req.auth.tipo === 'apikey') return req.auth.ambiente;
  const a = req.query.ambiente;
  if (a !== undefined && !AMBIENTES.includes(a)) throw new ErrorApi(400, 'ambiente_invalido', '«ambiente» debe ser prueba o produccion.', { campo: 'ambiente' });
  return a;
};

const destinos = express.Router();
destinos.get('/', asincrono(async (req, res) => { const a = ambiente(req); res.json({ datos: await S.listarDestinos(a ? { ambiente: a } : {}) }); }));
destinos.post('/', escribir, asincrono(async (req, res) => {
  const b = req.body || {};
  if (req.auth.tipo === 'apikey' && b.ambiente !== undefined && b.ambiente !== req.auth.ambiente) throw new ErrorApi(400, 'ambiente_invalido', `Esta API key es del ambiente ${req.auth.ambiente}.`, { campo: 'ambiente' });
  res.status(201).json(await S.crearDestino({ ...b, ambiente: req.auth.tipo === 'apikey' ? req.auth.ambiente : b.ambiente }));
}));
destinos.delete('/:id', escribir, asincrono(async (req, res) => res.json(await S.desactivarDestino(req.params.id, ambiente(req)))));

const entregas = express.Router();
entregas.get('/', asincrono(async (req, res) => {
  const where = {}, a = ambiente(req);
  if (req.query.estado !== undefined) {
    if (!['pendiente', 'entregada', 'fallida'].includes(req.query.estado)) throw new ErrorApi(400, 'dato_invalido', '«estado» es pendiente, entregada o fallida.', { campo: 'estado' });
    where.estado = req.query.estado;
  }
  if (req.query.destino !== undefined) where.DestinoWebhookId = (await S.obtenerDestino(req.query.destino, a)).id;
  else if (a) where.DestinoWebhookId = (await E.DestinoWebhook.findAll({ where: { ambiente: a } })).map((d) => d.id);
  res.json(await pagina(E.EntregaWebhook, req.query, { where, mapear: S.vistaEntrega }));
}));
entregas.post('/:id/reenvio', escribir, asincrono(async (req, res) => res.json(await S.reenviar(req.params.id, ambiente(req)))));

module.exports = { destinos, entregas };
