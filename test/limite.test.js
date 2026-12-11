// Límite de pedidos por credencial, informado en encabezados
const { ok, correr } = require('./ayuda');
const { crear } = require('../src/middleware/limite');

correr(async () => {
  let t = 120000 + 15000; const L = crear({ limite: 2, ahora: () => t });
  const pedido = (auth) => new Promise((r) => { const h = {}; const res = { set: (a, b) => Object.assign(h, typeof a === 'string' ? { [a]: b } : a) }; L({ auth }, res, (e) => r({ e, h })); });
  const k = { apiKeyId: 1 }, u = { usuarioId: 1 };
  const a = await pedido(k); ok(!a.e && a.h['RateLimit-Limit'] === '2' && a.h['RateLimit-Remaining'] === '1' && a.h['RateLimit-Reset'] === '45', 'informa límite, restantes y segundos hasta renovarse');
  await pedido(k); const c = await pedido(k); ok(c.e && c.e.status === 429 && c.e.codigo === 'demasiados_pedidos' && c.h['Retry-After'] === '45', 'superado el límite: 429 con Retry-After');
  const d = await pedido(u); ok(!d.e, 'cada credencial tiene su propio cupo');
  t += 60000; const e = await pedido(k); ok(!e.e, 'al pasar el minuto se renueva el cupo');
  const sin = crear({ limite: 0 }); let paso = false; sin({ auth: k }, {}, () => { paso = true; }); ok(paso, 'LIMITE_PEDIDOS_MINUTO=0 desactiva el límite');
});
