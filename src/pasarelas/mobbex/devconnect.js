// Conexión de la cuenta de Mobbex del suscriptor con un clic (Dev Connect, https://mobbex.dev/dev-connect).
// La aplicación es la del orquestador (MOBBEX_API_KEY); cada comercio aprueba el acceso desde su cuenta de Mobbex.
//   1. POST /p/developer/connect { return_url } → { id, url }: se envía al suscriptor a url.
//   2. Mobbex vuelve a return_url con connectStatus=done (o cancelled).
//   3. GET /p/developer/connect/{id}/credentials → access_token y datos del comercio (entity.name, entity.tax_id).
// Expone la misma forma que el OAuth de Mercado Pago (urlAutorizacion, canjearCodigo) para que el servicio de credenciales no distinga.
// El id de la conexión se recuerda en memoria junto al «state» firmado (15 minutos, como el state); si Mobbex lo devuelve en la URL, se usa ese.
// [A CONFIRMAR EN PRUEBAS] que Mobbex conserve los parámetros propios de return_url (state) al agregar connectStatus.
const { fabrica } = require('../errores');
const err = fabrica('mobbex');
const VIGENCIA_MS = 15 * 60e3;

module.exports = function crearDevConnect({ llamar, reloj, config = {} }) {
  const pendientes = new Map(); // state → { id, vence }
  const regreso = () => String(config.redirectUri || process.env.MOBBEX_CONNECT_REDIRECT_URI || '').trim();
  const disponible = () => !!((config.apiKey || process.env.MOBBEX_API_KEY) && /^https:\/\//i.test(regreso()));
  function exigir() {
    if (!disponible()) throw err('operacion_no_soportada', 'La conexión con un clic de Mobbex no está configurada en esta instalación: cargá el access token a mano o pedí al administrador que configure MOBBEX_API_KEY y MOBBEX_CONNECT_REDIRECT_URI.');
  }
  const limpiar = (ahora) => { for (const [k, v] of pendientes) if (v.vence < ahora) pendientes.delete(k); };

  // 1) Pide la conexión a Mobbex y devuelve la URL a la que se envía al suscriptor (asíncrona: Mobbex arma la URL)
  async function urlAutorizacion(state) {
    exigir();
    const u = new URL(regreso()); u.searchParams.set('state', state);
    const r = await llamar(null, 'POST', '/p/developer/connect', { return_url: u.toString() }, { soloAplicacion: true });
    const d = r.data || {};
    if (!d.id || !d.url) throw err('pasarela_no_disponible', 'Mobbex no devolvió la dirección para conectar la cuenta. Reintentá en unos minutos.');
    const ahora = reloj().getTime(); limpiar(ahora);
    pendientes.set(state, { id: String(d.id), vence: ahora + VIGENCIA_MS });
    return d.url;
  }

  // 2 y 3) Al volver: si el comercio aprobó, se piden sus credenciales
  async function canjearCodigo(_code, { query = {}, state } = {}) {
    exigir();
    const estado = String(query.connectStatus || query.status || '').toLowerCase();
    if (estado !== 'done') throw err('credenciales_invalidas', estado === 'cancelled' ? 'Cancelaste la conexión en Mobbex. Podés intentarlo de nuevo.' : 'Mobbex no confirmó la conexión. Iniciala de nuevo desde Pasarelas > Mobbex.');
    const p = pendientes.get(state), id = query.connectId || query.id || (p && p.vence >= reloj().getTime() ? p.id : null);
    if (!id) throw err('dato_invalido', 'No se encontró la solicitud de conexión (venció o el servidor se reinició). Iniciá la conexión de nuevo.');
    pendientes.delete(state);
    const r = await llamar(null, 'GET', `/p/developer/connect/${encodeURIComponent(id)}/credentials`, undefined, { soloAplicacion: true });
    const d = r.data || {}, e = d.entity || {};
    if (!d.access_token) throw err('credenciales_invalidas', 'Mobbex no entregó el access token del comercio. Iniciá la conexión de nuevo.');
    // credenciales en el mismo formato que la carga manual (el servicio las cifra)
    return { accessToken: d.access_token, cuit: e.tax_id ? String(e.tax_id) : null, nombreComercio: e.name || null,
      cuentaExterna: e.tax_id ? String(e.tax_id) : null, nombreCuenta: e.name || null, origen: 'dev_connect' };
  }

  return { disponible, urlAutorizacion, canjearCodigo, _pendientes: pendientes };
};
