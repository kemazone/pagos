// Idempotency-Key: repetir devuelve lo mismo sin ejecutar de nuevo; otro cuerpo da 409; un 5xx libera la clave; las claves son por suscriptor
const express = require('express');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const { idempotencia } = require('../src/middleware/idempotencia');
const { manejador, ErrorApi } = require('../src/middleware/errores');

correr(async () => {
  let ejecuciones = 0, fallarUna = false;
  const app = express(); app.use(express.json());
  const r = express.Router();
  r.use((req, res, next) => tenant.run(Number(req.get('x-suscriptor')), () => next())); // en la API real lo hace autenticar()
  r.post('/cobros', idempotencia({ obligatoria: true }), (req, res, next) => {
    ejecuciones++;
    if (fallarUna) { fallarUna = false; return next(new Error('la pasarela no respondió')); }
    if (req.body.importe <= 0) return next(new ErrorApi(400, 'importe_invalido', 'El importe debe ser mayor que cero.', { campo: 'importe' }));
    res.status(201).json({ id: ejecuciones, importe: req.body.importe });
  });
  r.post('/opcional', idempotencia(), (req, res) => { ejecuciones++; res.json({ ok: true }); });
  app.use('/api/v1', r); app.use(manejador);
  const { pedir, cerrar } = await servidor(app);
  const enc = (k, s = 1) => ({ encabezados: { 'idempotency-key': k, 'x-suscriptor': String(s) } });

  esError(await pedir('POST', '/cobros', { cuerpo: { importe: 10 }, encabezados: { 'x-suscriptor': '1' } }), 400, 'falta_idempotency_key', 'sin Idempotency-Key en una operación que mueve dinero: 400');
  ok(ejecuciones === 0, 'y no se ejecuta');
  const a = await pedir('POST', '/cobros', { cuerpo: { importe: 10 }, ...enc('k1') });
  await new Promise((r) => setTimeout(r, 20));
  const b = await pedir('POST', '/cobros', { cuerpo: { importe: 10 }, ...enc('k1') });
  ok(a.status === 201 && b.status === 201 && a.texto === b.texto && ejecuciones === 1, 'misma clave y mismo cuerpo: misma respuesta, se ejecuta una sola vez');
  ok(b.headers.get('idempotency-replayed') === 'true' && !a.headers.get('idempotency-replayed'), 'la repetición se marca con Idempotency-Replayed');
  esError(await pedir('POST', '/cobros', { cuerpo: { importe: 99 }, ...enc('k1') }), 409, 'idempotencia_conflicto', 'misma clave con otro cuerpo: 409');
  const c = await pedir('POST', '/cobros', { cuerpo: { importe: 10 }, ...enc('k1', 2) });
  ok(c.status === 201 && ejecuciones === 2, 'la misma clave en otro suscriptor es otra operación');
  fallarUna = true;
  const f = await pedir('POST', '/cobros', { cuerpo: { importe: 5 }, ...enc('k2') }); ok(f.status === 500, 'error 5xx');
  await new Promise((r) => setTimeout(r, 20));
  const g = await pedir('POST', '/cobros', { cuerpo: { importe: 5 }, ...enc('k2') }); ok(g.status === 201 && !g.headers.get('idempotency-replayed'), 'tras un 5xx la clave se libera y se puede reintentar');
  const n = ejecuciones;
  esError(await pedir('POST', '/cobros', { cuerpo: { importe: 0 }, ...enc('k3') }), 400, 'importe_invalido', 'error de validación');
  await new Promise((r) => setTimeout(r, 20));
  const h = await pedir('POST', '/cobros', { cuerpo: { importe: 0 }, ...enc('k3') }); ok(h.status === 400 && h.headers.get('idempotency-replayed') === 'true' && ejecuciones === n + 1, 'un error 4xx también queda guardado y se repite igual');
  esError(await pedir('POST', '/cobros', { cuerpo: { importe: 1 }, ...enc('x'.repeat(256)) }), 400, 'idempotency_key_invalida', 'clave de más de 255 caracteres: 400');
  const o = await pedir('POST', '/opcional', { cuerpo: {}, encabezados: { 'x-suscriptor': '1' } }); ok(o.status === 200, 'donde no es obligatoria, sin clave funciona normal');
  ok(E.PedidoIdempotente.filas.every((p) => p.SuscriptorId), 'cada clave guardada queda sellada con su suscriptor');
  await cerrar();
});
