// Cobros del suscriptor (docs/INTERFAZ-PASARELAS.md §13). Cualquier credencial del suscriptor: API key o panel (ADMIN u OPERADOR).
// Ambiente: con una API key es siempre el de la clave (un cobro de otro ambiente no existe para ella); desde el panel se indica
// en el cuerpo («ambiente») o en ?ambiente= (en los listados es un filtro opcional).
// Todo POST que mueve dinero exige Idempotency-Key (src/middleware/idempotencia.js).
const express = require('express');
const cobros = require('../cobros');
const { idempotencia } = require('../middleware/idempotencia');
const { ErrorApi, asincrono } = require('../middleware/errores');

const AMBIENTES = ['prueba', 'produccion'];
const r = express.Router();
const h = (fn) => asincrono(async (req, res) => { try { await fn(req, res); } catch (e) { throw cobros.api(e); } });
const actor = (req) => (req.auth.tipo === 'apikey' ? `apikey:${req.auth.apiKeyId}` : `usuario:${req.auth.usuarioId}`);

// Ambiente para operar (obligatorio)
function ambienteOperar(req, pedido) {
  if (req.auth.tipo === 'apikey') {
    if (pedido !== undefined && pedido !== req.auth.ambiente) throw new ErrorApi(400, 'ambiente_invalido', `Esta API key es del ambiente ${req.auth.ambiente}: no puede operar en ${pedido}. Usá una API key de ${pedido}.`, { campo: 'ambiente' });
    return req.auth.ambiente;
  }
  if (!AMBIENTES.includes(pedido)) throw new ErrorApi(400, 'ambiente_invalido', 'Indicá el ambiente: "ambiente": "prueba" o "produccion".', { campo: 'ambiente' });
  return pedido;
}
// Ambiente para consultar: el de la API key, o el filtro opcional del panel
function ambienteConsultar(req) {
  if (req.auth.tipo === 'apikey') return req.auth.ambiente;
  const a = req.query.ambiente;
  if (a !== undefined && !AMBIENTES.includes(a)) throw new ErrorApi(400, 'ambiente_invalido', '«ambiente» debe ser prueba o produccion.', { campo: 'ambiente' });
  return a;
}

r.post('/', idempotencia({ obligatoria: true }), h(async (req, res) => {
  const cuerpo = req.body || {};
  const { ambiente: pedido, ...datos } = cuerpo;
  const ambiente = ambienteOperar(req, pedido ?? req.query.ambiente);
  const { cobro, nuevo } = await cobros.crear(datos, { clave: req.get('Idempotency-Key'), ambiente, actor: actor(req) });
  res.status(nuevo ? 201 : 200).json(cobro);
}));
r.get('/', h(async (req, res) => res.json(await cobros.listar(req.query, ambienteConsultar(req)))));
r.get('/:id', h(async (req, res) => {
  const a = ambienteConsultar(req);
  res.json(req.query.actualizar === '1' || req.query.actualizar === 'true' ? await cobros.actualizar(req.params.id, a) : await cobros.ver(req.params.id, a));
}));
r.get('/:id/eventos', h(async (req, res) => res.json({ datos: await cobros.eventos(req.params.id, ambienteConsultar(req)) })));

const operacion = (tipo) => [idempotencia({ obligatoria: true }), h(async (req, res) => {
  const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
  res.json(await cobros.operar(tipo, req.params.id, cuerpo, { clave: req.get('Idempotency-Key'), ambiente: ambienteConsultar(req), actor: actor(req) }));
})];
r.post('/:id/captura', ...operacion('captura'));
r.post('/:id/reintegros', ...operacion('reintegro'));
r.post('/:id/cancelacion', ...operacion('cancelacion'));

module.exports = r;
