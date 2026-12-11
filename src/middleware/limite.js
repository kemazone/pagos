// Límite de pedidos por credencial (docs/GUIA-API.md, sección 4), en ventanas de un minuto y en memoria del proceso.
// LIMITE_PEDIDOS_MINUTO (por defecto 600; 0 = sin límite). Informa el estado en los encabezados RateLimit-Limit, RateLimit-Remaining y RateLimit-Reset.
const { ErrorApi } = require('./errores');

function crear({ limite = Number(process.env.LIMITE_PEDIDOS_MINUTO ?? 600), ahora = () => Date.now() } = {}) {
  const ventanas = new Map();
  return (req, res, next) => {
    if (!limite || !req.auth) return next();
    const clave = req.auth.apiKeyId ? `k${req.auth.apiKeyId}` : `u${req.auth.usuarioId}`, t = ahora(), inicio = t - (t % 60000);
    let v = ventanas.get(clave);
    if (!v || v.inicio !== inicio) { v = { inicio, usados: 0 }; ventanas.set(clave, v); }
    if (ventanas.size > 10000) for (const [k, x] of ventanas) if (x.inicio !== inicio) ventanas.delete(k); // limpieza de ventanas viejas
    v.usados++;
    const reset = Math.ceil((inicio + 60000 - t) / 1000);
    res.set({ 'RateLimit-Limit': String(limite), 'RateLimit-Remaining': String(Math.max(0, limite - v.usados)), 'RateLimit-Reset': String(reset) });
    if (v.usados > limite) { res.set('Retry-After', String(reset)); return next(new ErrorApi(429, 'demasiados_pedidos', `Superaste los ${limite} pedidos por minuto. Esperá ${reset} segundos y reintentá.`)); }
    next();
  };
}
module.exports = { crear };
