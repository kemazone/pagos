// Llamadas HTTP a la API de Mercado Pago con las credenciales de un suscriptor (ya descifradas).
// http es compatible con fetch (se inyecta en tests). El token nunca se escribe en el log ni viaja en los errores.
const crypto = require('crypto');
const { fabrica, sanear } = require('../errores');
const err = fabrica('mercadopago');

// Traduce una respuesta HTTP con error de Mercado Pago a ErrorPasarela
function desdeHttp(http, json = {}) {
  const e0 = (json.errors && json.errors[0]) || {}, cause = (json.cause && json.cause[0]) || {};
  const motivo = [e0.code || cause.code, e0.message || cause.description || json.message || json.error].filter(Boolean).join(' · ') || 'sin detalle';
  const det = sanear({ http, ...json }), x = { detallePasarela: det };
  if (http === 401 || (http === 403 && /token|unauthorized|invalid/i.test(motivo)))
    return err('credenciales_invalidas', 'Mercado Pago rechazó el Access Token. Volvé a cargarlo o reconectá la cuenta en Pasarelas > Mercado Pago.', { ...x, campo: 'accessToken' });
  if (http === 404) return err('cobro_no_encontrado', 'Mercado Pago no encuentra esa operación. Revisá el identificador.', x);
  if (http === 409) return err('estado_no_permite_operacion', `Mercado Pago no permite la operación en el estado actual (${motivo}).`, x);
  if (http === 429) return err('limite_pasarela', 'Mercado Pago está limitando los pedidos. Reintentá en unos segundos.', x);
  if (http >= 500) return err('pasarela_no_disponible', 'Mercado Pago no está respondiendo bien. Reintentá en unos minutos.', x);
  if (/amount/i.test(motivo)) return err('importe_invalido', `Mercado Pago rechazó el importe: ${motivo}. Revisá que no supere lo disponible.`, { ...x, campo: 'importe' });
  return err('dato_invalido', `Mercado Pago rechazó el pedido: ${motivo}. Revisá los datos enviados.`, x);
}

function crearCliente({ http, log, config }) {
  const base = () => config.apiBase || process.env.MP_API_BASE || 'https://api.mercadopago.com';
  const tiempo = () => Number(config.tiempoMs || process.env.MP_TIEMPO_MS) || 15000;
  return async function llamar(cred, metodo, ruta, cuerpo, { idempotencia, encabezados } = {}) {
    const token = cred && cred.accessToken;
    if (!token) throw err('credenciales_invalidas', 'Falta el Access Token de Mercado Pago. Cargalo en Pasarelas > Mercado Pago.', { campo: 'accessToken' });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', ...(encabezados || {}) };
    if (metodo !== 'GET') headers['X-Idempotency-Key'] = idempotencia || crypto.randomUUID();
    let r;
    try { r = await http(`${base()}${ruta}`, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined, signal: AbortSignal.timeout(tiempo()) }); }
    catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw err('pasarela_tiempo_agotado', 'Mercado Pago no respondió a tiempo: el resultado es incierto. Consultá el cobro antes de reintentar.');
      throw err('pasarela_no_disponible', `No se pudo conectar con Mercado Pago (${e.message}). Reintentá en unos minutos.`);
    }
    const txt = await r.text();
    let json; try { json = txt ? JSON.parse(txt) : {}; } catch { json = { crudo: txt.slice(0, 500) }; }
    if (!r.ok) {
      log.error(`Mercado Pago ${metodo} ${ruta.split('?')[0]} -> HTTP ${r.status}: ${JSON.stringify(sanear(json)).slice(0, 500)}`); // sin encabezados: el token no se registra
      throw desdeHttp(r.status, json);
    }
    return json;
  };
}

module.exports = { crearCliente, desdeHttp };
