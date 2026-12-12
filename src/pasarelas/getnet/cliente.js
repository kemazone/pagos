// Llamadas HTTP a la API de Getnet (Global Getnet, API regional y Web Checkout) con las credenciales de un suscriptor (ya descifradas).
// Autenticación (spec OpenAPI oficial 1.0.4, «Authentication Token»): POST /authentication/oauth2/access_token con
// Authorization: Basic base64(clientId:clientSecret) y grant_type=client_credentials (form-urlencoded). El token dura ~1 hora
// (expires_in) y no tiene refresh: se cachea en memoria por credencial hasta un minuto antes de vencer (§3, la única excepción
// a «el adaptador no guarda nada del suscriptor»). Cada pedido lleva Authorization: Bearer y, si se conoce, x-seller-id.
// Hosts (spec oficial): sandbox api-sbx.globalgetnet.com, preproducción api.pre.globalgetnet.com, producción api.globalgetnet.com.
// Ni los tokens ni el clientSecret se escriben en el log ni viajan en los errores.
const crypto = require('crypto');
const { fabrica, sanear } = require('../errores');
const err = fabrica('getnet');

const HOSTS = { prueba: 'https://api-sbx.globalgetnet.com', produccion: 'https://api.globalgetnet.com' };
const MARGEN_MS = 60e3;

// Getnet responde los errores de dos formas: { message, name, status_code, details: [{ error_code, description, description_detail }] }
// (pagos) y { code, message, details } (webhooks). Se toma el primer detalle que explique algo.
function motivoDe(json = {}) {
  const d = (Array.isArray(json.details) && json.details[0]) || (Array.isArray(json.payments) && json.payments[0]) || {};
  const codigo = String(d.error_code || json.code || json.error || '');
  const texto = d.description_detail || d.description || json.message || json.error_description || json.reason_message || '';
  return { codigo, texto, motivo: [codigo, texto].filter(Boolean).join(' · ') || 'sin detalle' };
}

// Traduce una respuesta con error de Getnet a ErrorPasarela
function desdeHttp(http, json = {}) {
  const { codigo, motivo } = motivoDe(json);
  const x = { detallePasarela: sanear({ http, ...json }) };
  if (http === 401 || /invalid_client|unauthorized|invalid_token/i.test(codigo))
    return err('credenciales_invalidas', 'Getnet rechazó las credenciales (client ID o client secret). Revisalas en Pasarelas > Getnet: se generan en el Portal de Getnet.', { ...x, campo: 'clientSecret' });
  if (http === 403) return err('operacion_no_soportada', `Getnet no tiene habilitada esta operación para tu cuenta (${motivo}). Pedile a Getnet que la habilite, o hacela desde su Portal.`, x);
  if (http === 404) return err('cobro_no_encontrado', 'Getnet no encuentra esa operación. Revisá el identificador.', x);
  if (http === 409) return err('estado_no_permite_operacion', `Getnet no permite la operación en el estado actual (${motivo}).`, x);
  if (http === 429) return err('limite_pasarela', 'Getnet está limitando los pedidos. Reintentá en unos segundos.', x);
  if (http >= 500) return err('pasarela_no_disponible', 'Getnet no está respondiendo bien. Reintentá en unos minutos.', x);
  if (/amount|importe|valor/i.test(motivo)) return err('importe_invalido', `Getnet rechazó el importe: ${motivo}.`, { ...x, campo: 'importe' });
  if (/cancel|refund|capture|status|already/i.test(motivo)) return err('estado_no_permite_operacion', `Getnet no permite la operación en el estado actual (${motivo}).`, x);
  return err('dato_invalido', `Getnet rechazó el pedido: ${motivo}. Revisá los datos enviados.`, x);
}

// Lee los datos del token (es un JWT): Getnet incluye sellerId y el nombre del comercio. Sin verificar la firma: solo informativo.
function datosDelToken(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'));
    return { sellerId: p.sellerId || p.seller_id || null, nombre: p.name || p.description || null, pais: p.country || null };
  } catch { return { sellerId: null, nombre: null, pais: null }; }
}

function crearCliente({ http, log, reloj, config }) {
  const base = (ambiente) => {
    const propia = ambiente === 'produccion' ? config.apiBaseProduccion || process.env.GETNET_API_BASE_PRODUCCION : config.apiBasePrueba || process.env.GETNET_API_BASE_PRUEBA;
    return String(propia || config.apiBase || HOSTS[ambiente === 'produccion' ? 'produccion' : 'prueba']).replace(/\/+$/, '');
  };
  const tiempo = () => Number(config.tiempoMs || process.env.GETNET_TIEMPO_MS) || 15000;
  const tokens = new Map(); // huella de la credencial → { token, vence }
  const huella = (cred) => crypto.createHash('sha256').update(`${cred.ambiente}:${cred.clientId}:${cred.clientSecret}`).digest('hex');

  async function pedido(url, opciones, que) {
    try { return await http(url, { ...opciones, signal: AbortSignal.timeout(tiempo()) }); }
    catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw err('pasarela_tiempo_agotado', `Getnet no respondió a tiempo${que ? ` (${que})` : ''}: el resultado es incierto. Consultá el cobro antes de reintentar.`);
      throw err('pasarela_no_disponible', `No se pudo conectar con Getnet (${e.message}). Reintentá en unos minutos.`);
    }
  }
  const leerJson = async (r) => { const txt = await r.text(); try { return txt ? JSON.parse(txt) : {}; } catch { return { crudo: txt.slice(0, 500) }; } };

  // Token OAuth de la credencial (cacheado hasta un minuto antes de vencer)
  async function token(cred, { renovar = false } = {}) {
    if (!cred || !cred.clientId || !cred.clientSecret) throw err('credenciales_invalidas', 'Faltan el client ID o el client secret de Getnet. Cargalos en Pasarelas > Getnet.', { campo: !cred || !cred.clientId ? 'clientId' : 'clientSecret' });
    const k = huella(cred), ahora = reloj().getTime(), c = tokens.get(k);
    if (c && !renovar && c.vence - MARGEN_MS > ahora) return c.token;
    const r = await pedido(`${base(cred.ambiente)}/authentication/oauth2/access_token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${cred.clientId}:${cred.clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
    }, 'autenticación');
    const json = await leerJson(r);
    if (!r.ok || !json.access_token) {
      log.error(`Getnet autenticación -> HTTP ${r.status}: ${JSON.stringify(sanear(json)).slice(0, 300)}`);
      if (r.status === 400 || r.status === 401 || r.status === 403 || (r.ok && !json.access_token))
        throw err('credenciales_invalidas', 'Getnet rechazó las credenciales (client ID o client secret). Revisá que sean las del ambiente elegido (sandbox o producción).', { campo: 'clientSecret', detallePasarela: sanear({ http: r.status, ...json }) });
      throw desdeHttp(r.status, json);
    }
    tokens.set(k, { token: json.access_token, vence: ahora + (Number(json.expires_in) || 3599) * 1000 });
    return json.access_token;
  }

  // Pedido autenticado. Si Getnet responde 401 con un token cacheado (lo revocó antes de tiempo), se renueva una vez.
  async function llamar(cred, metodo, ruta, cuerpo, { reintento = false } = {}) {
    const t = await token(cred, { renovar: reintento });
    const sellerId = cred.sellerId || datosDelToken(t).sellerId;
    const headers = { Authorization: `Bearer ${t}`, Accept: 'application/json', ...(cuerpo ? { 'Content-Type': 'application/json' } : {}), ...(sellerId ? { 'x-seller-id': sellerId } : {}) };
    const r = await pedido(`${base(cred.ambiente)}${ruta}`, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    if (r.status === 401 && !reintento) return llamar(cred, metodo, ruta, cuerpo, { reintento: true });
    const json = await leerJson(r);
    if (!r.ok) {
      log.error(`Getnet ${metodo} ${ruta.split('?')[0]} -> HTTP ${r.status}: ${JSON.stringify(sanear(json)).slice(0, 500)}`); // sin encabezados: el token no se registra
      throw desdeHttp(r.status, json);
    }
    return json;
  }

  return { llamar, token, datosDelToken, olvidar: (cred) => tokens.delete(huella(cred)), _tokens: tokens };
}

module.exports = { crearCliente, desdeHttp, datosDelToken, HOSTS };
