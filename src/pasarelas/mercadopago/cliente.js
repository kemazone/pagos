// Llamadas HTTP a la API de Mercado Pago con las credenciales de un suscriptor (ya descifradas).
// fetch se puede inyectar (tests); el token nunca se escribe en el log ni viaja en los errores.
const crypto = require('crypto');
const { err, desdeHttp } = require('./errores');

const BASE = () => process.env.MP_API_BASE || 'https://api.mercadopago.com';
const TIEMPO_MS = () => Number(process.env.MP_TIEMPO_MS) || 15000;
let fetchImpl = (...a) => fetch(...a);
const usarFetch = (f) => { fetchImpl = f || ((...a) => fetch(...a)); };

async function llamar(cred, metodo, ruta, cuerpo, { idempotencia, encabezados } = {}) {
  const token = cred && cred.accessToken;
  if (!token) throw err('credenciales_invalidas', 'Falta el Access Token de Mercado Pago. Cargalo en Pasarelas > Mercado Pago.', { status: 400, campo: 'accessToken' });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', ...(encabezados || {}) };
  if (metodo !== 'GET') headers['X-Idempotency-Key'] = idempotencia || crypto.randomUUID();
  let r;
  try { r = await fetchImpl(`${BASE()}${ruta}`, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined, signal: AbortSignal.timeout(TIEMPO_MS()) }); }
  catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw err('pasarela_tiempo_agotado', 'Mercado Pago no respondió a tiempo. Consultá el cobro antes de reintentar.', { status: 504, reintentable: true });
    throw err('pasarela_no_disponible', `No se pudo conectar con Mercado Pago (${e.message}). Reintentá en unos minutos.`, { status: 502, reintentable: true });
  }
  const txt = await r.text();
  let json; try { json = txt ? JSON.parse(txt) : {}; } catch { json = { crudo: txt.slice(0, 500) }; }
  if (!r.ok) {
    console.error(`Mercado Pago ${metodo} ${ruta.split('?')[0]} -> HTTP ${r.status}: ${txt.slice(0, 500)}`); // sin encabezados: el token no se registra
    throw desdeHttp(r.status, json);
  }
  return json;
}

module.exports = { llamar, usarFetch };
