// Llamadas HTTP a la API de Mobbex con las credenciales de un suscriptor (ya descifradas).
// Encabezados: x-api-key (la de la aplicación del orquestador, MOBBEX_API_KEY, o la propia del suscriptor) y x-access-token (el del comercio).
// Mobbex no tiene clave de idempotencia: la protección es la reference única (§8). Mobbex puede responder HTTP 200 con result: false;
// eso también es un error. Ni los tokens ni los encabezados se escriben en el log ni viajan en los errores.
const { fabrica, sanear } = require('../errores');
const err = fabrica('mobbex');

// Traduce una respuesta con error de Mobbex a ErrorPasarela
function desdeHttp(http, json = {}) {
  const codigo = String(json.code || json.error_code || (json.data && json.data.code) || '');
  const motivo = [codigo, json.error || json.message || json.status_message || (json.data && json.data.message)].filter(Boolean).join(' · ') || 'sin detalle';
  const x = { detallePasarela: sanear({ http, ...json }) };
  if (http === 401 || http === 403 || /UNAUTHORIZED|FORBIDDEN|INVALID_(API_KEY|ACCESS_TOKEN|TOKEN|CREDENTIALS)|ACCESS_TOKEN/i.test(codigo))
    return err('credenciales_invalidas', 'Mobbex rechazó las credenciales (access token o API key). Volvé a conectar la cuenta en Pasarelas > Mobbex.', { ...x, campo: 'accessToken' });
  if (http === 404 || /NOT_FOUND/i.test(codigo)) return err('cobro_no_encontrado', 'Mobbex no encuentra esa operación. Revisá el identificador.', x);
  if (http === 429) return err('limite_pasarela', 'Mobbex está limitando los pedidos. Reintentá en unos segundos.', x);
  if (http >= 500) return err('pasarela_no_disponible', 'Mobbex no está respondiendo bien. Reintentá en unos minutos.', x);
  if (/^POS:/i.test(codigo)) return err('estado_no_permite_operacion', `Mobbex pide completar la operación en la terminal (${motivo}).`, x);
  if (/REFUND|CAPTURE|STATUS|ALREADY|NOT_ALLOWED/i.test(codigo)) return err('estado_no_permite_operacion', `Mobbex no permite la operación en el estado actual (${motivo}).`, x);
  if (/total|amount|importe/i.test(motivo)) return err('importe_invalido', `Mobbex rechazó el importe: ${motivo}.`, { ...x, campo: 'importe' });
  return err('dato_invalido', `Mobbex rechazó el pedido: ${motivo}. Revisá los datos enviados.`, x);
}

function crearCliente({ http, log, config }) {
  const base = () => config.apiBase || process.env.MOBBEX_API_BASE || 'https://api.mobbex.com';
  const tiempo = () => Number(config.tiempoMs || process.env.MOBBEX_TIEMPO_MS) || 15000;
  const apiKeyAplicacion = () => config.apiKey || process.env.MOBBEX_API_KEY || '';
  // { soloAplicacion: true } para Dev Connect, que se hace antes de tener el token del comercio
  return async function llamar(cred, metodo, ruta, cuerpo, { soloAplicacion = false } = {}) {
    const apiKey = (cred && cred.apiKey) || apiKeyAplicacion();
    if (!apiKey) throw err('credenciales_invalidas', 'Falta la API key de Mobbex: el administrador del orquestador tiene que configurar MOBBEX_API_KEY, o el suscriptor cargar la de su propia aplicación.', { campo: 'apiKey' });
    const headers = { 'x-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' };
    if (!soloAplicacion) {
      if (!cred || !cred.accessToken) throw err('credenciales_invalidas', 'Falta el access token de Mobbex. Conectá la cuenta en Pasarelas > Mobbex.', { campo: 'accessToken' });
      headers['x-access-token'] = cred.accessToken;
    }
    let r;
    try { r = await http(`${base()}${ruta}`, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined, signal: AbortSignal.timeout(tiempo()) }); }
    catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw err('pasarela_tiempo_agotado', 'Mobbex no respondió a tiempo: el resultado es incierto. Consultá el cobro antes de reintentar.');
      throw err('pasarela_no_disponible', `No se pudo conectar con Mobbex (${e.message}). Reintentá en unos minutos.`);
    }
    const txt = await r.text();
    let json; try { json = txt ? JSON.parse(txt) : {}; } catch { json = { crudo: txt.slice(0, 500) }; }
    if (!r.ok || json.result === false) {
      log.error(`Mobbex ${metodo} ${ruta.split('?')[0]} -> HTTP ${r.status}: ${JSON.stringify(sanear(json)).slice(0, 500)}`); // sin encabezados: los tokens no se registran
      throw desdeHttp(r.ok ? 400 : r.status, json);
    }
    return json;
  };
}

module.exports = { crearCliente, desdeHttp };
