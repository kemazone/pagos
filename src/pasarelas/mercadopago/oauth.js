// Conexión de la cuenta de Mercado Pago del suscriptor con un clic (OAuth). La aplicación es de la plataforma; cada suscriptor autoriza la suya.
// Variables: MP_CLIENT_ID, MP_CLIENT_SECRET, MP_OAUTH_REDIRECT_URI (https://<host>/api/v1/pasarelas/mercadopago/oauth/regreso).
// Sin estado: el servicio de credenciales firma el «state», guarda los tokens (cifrados) y decide cuándo renovar.
const { fabrica, sanear } = require('../errores');
const err = fabrica('mercadopago');
const RENOVAR_ANTES_MS = 10 * 864e5; // los tokens duran ~180 días; se renuevan cuando faltan menos de 10

module.exports = function crearOAuth({ http, reloj, log, config = {} }) {
  const API = () => config.apiBase || process.env.MP_API_BASE || 'https://api.mercadopago.com';
  const AUTH = () => config.authBase || process.env.MP_AUTH_BASE || 'https://auth.mercadopago.com';

  const app = () => ({ clientId: config.clientId || process.env.MP_CLIENT_ID || '', clientSecret: config.clientSecret || process.env.MP_CLIENT_SECRET || '', redirectUri: String(config.redirectUri || process.env.MP_OAUTH_REDIRECT_URI || '').trim() });
  const disponible = () => { const k = app(); return !!(k.clientId && k.clientSecret && /^https:\/\//i.test(k.redirectUri)); };
  function exigir() {
    if (!disponible()) throw err('operacion_no_soportada', 'La conexión con un clic no está configurada en esta instalación: cargá el Access Token a mano o pedí al administrador que configure MP_CLIENT_ID, MP_CLIENT_SECRET y MP_OAUTH_REDIRECT_URI.', {});
    return app();
  }

  // 1) URL a la que se envía al suscriptor para autorizar. state lo firma el servicio (suscriptor, ambiente, vencimiento).
  function urlAutorizacion(state) {
    const k = exigir();
    return `${AUTH()}/authorization?${new URLSearchParams({ client_id: k.clientId, response_type: 'code', platform_id: 'mp', state, redirect_uri: k.redirectUri })}`;
  }

  async function pedirToken(cuerpo) {
    const k = exigir();
    let r;
    try { r = await http(`${API()}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ client_id: k.clientId, client_secret: k.clientSecret, ...cuerpo }), signal: AbortSignal.timeout(15000) }); }
    catch (e) { throw err('pasarela_no_disponible', `No se pudo conectar con Mercado Pago (${e.message}). Reintentá en unos minutos.`, {}); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      log.error(`Mercado Pago OAuth -> HTTP ${r.status}: ${String(j.message || j.error || '').slice(0, 200)}`); // nunca el cuerpo completo: puede traer tokens
      throw err('credenciales_invalidas', `Mercado Pago rechazó la autorización${j.message ? ` (${j.message})` : ''}. Volvé a conectar la cuenta.`, { detallePasarela: sanear({ http: r.status, error: j.error || null, message: j.message || null }) });
    }
    // credenciales en el mismo formato que la carga manual (el servicio las cifra)
    return { accessToken: j.access_token, refreshToken: j.refresh_token || null, publicKey: j.public_key || null, cuentaExterna: j.user_id != null ? String(j.user_id) : null,
      venceEn: new Date(reloj().getTime() + (Number(j.expires_in) || 15552000) * 1000).toISOString(), ambiente: j.live_mode === false ? 'prueba' : 'produccion', origen: 'oauth' };
  }
  // 2) Canje del código que devuelve Mercado Pago en el callback
  const canjearCodigo = (code) => { if (!code) throw err('dato_invalido', 'Mercado Pago no devolvió el código de autorización. Iniciá la conexión de nuevo.', {}); return pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: exigir().redirectUri }); };
  // 3) Renovación
  const renovar = (refreshToken) => pedirToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
  const necesitaRenovar = (cred, ahora = reloj().getTime()) => !!(cred && cred.origen === 'oauth' && cred.refreshToken && cred.venceEn && new Date(cred.venceEn) - ahora < RENOVAR_ANTES_MS);

  return { disponible, urlAutorizacion, canjearCodigo, renovar, necesitaRenovar };
};
