// Credenciales de pasarela por suscriptor, pasarela y ambiente (docs/ARQUITECTURA.md §6, docs/INTERFAZ-PASARELAS.md §7).
// - Se guardan solo cifradas (AES-256-GCM): todos los campos de la pasarela van juntos en datosCifrados.
// - Hacia afuera salen siempre enmascaradas (publico()); descifradas solo las usa el servidor para llamar a la pasarela (paraUsar()).
// - Cada credencial tiene su token de webhook: la URL /api/v1/webhooks/<pasarela>/<token> identifica suscriptor, pasarela y ambiente.
// Todo corre en el contexto del suscriptor (src/tenant.js), salvo la búsqueda por token de webhook y el regreso de OAuth (sistema).
const crypto = require('crypto');
const E = require('../entities');
const tenant = require('../tenant');
const registro = require('../pasarelas/registro');
const { cifrar, descifrar, enmascarar } = require('../seguridad/secretos');
const { ErrorApi } = require('../middleware/errores');

const AMBIENTES = ['prueba', 'produccion'];
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const baseUrl = () => String(process.env.URL_PUBLICA || '').replace(/\/+$/, '');
const urlWebhook = (pasarela, token) => `${baseUrl()}/api/v1/webhooks/${pasarela}/${token}`;

function ambienteValido(a) {
  if (!AMBIENTES.includes(a)) throw new ErrorApi(400, 'ambiente_invalido', 'Indicá el ambiente: ?ambiente=prueba o ?ambiente=produccion.', { campo: 'ambiente' });
  return a;
}
const buscar = (pasarela, ambiente) => E.CredencialPasarela.findOne({ where: { pasarela, ambiente } });
const datosDe = (fila) => { if (!fila || !fila.datosCifrados) return null; const t = descifrar(fila.datosCifrados); return t ? JSON.parse(t) : null; };

// Lo que se muestra: los secretos enmascarados, el resto tal cual. Nunca un secreto completo.
function publico(fila) {
  const a = registro.obtener(fila.pasarela), datos = datosDe(fila) || {}, campos = {};
  for (const c of a.camposCredenciales ? a.camposCredenciales() : []) {
    if (c.interno) continue;
    const v = datos[c.campo];
    campos[c.campo] = v == null || v === '' ? null : c.secreto ? enmascarar(v) : v;
  }
  const legible = fila.datosCifrados ? !!datosDe(fila) : true;
  return {
    pasarela: fila.pasarela, ambiente: fila.ambiente, estado: !legible ? 'invalida' : fila.estado, origen: fila.origen, pista: fila.pista || null, campos,
    cuenta: fila.idCuentaPasarela ? { idCuenta: fila.idCuentaPasarela, nombre: fila.nombreCuentaPasarela || null } : null,
    urlWebhook: urlWebhook(fila.pasarela, descifrar(fila.tokenWebhookCifrado)),
    ultimaPruebaEn: fila.ultimaPruebaEn ? new Date(fila.ultimaPruebaEn).toISOString() : null,
    ultimoError: !legible ? 'No se pueden leer las credenciales guardadas (¿cambió CLAVE_CIFRADO?). Volvé a cargarlas.' : fila.ultimoError || null,
    actualizadaEn: fila.updatedAt ? new Date(fila.updatedAt).toISOString() : null,
  };
}

// Alta o reemplazo. Un secreto vacío o ausente conserva el guardado (así se puede cambiar un dato sin volver a pegar el token).
async function guardar(pasarela, ambiente, entrada = {}, { origen = 'manual', cuenta = null } = {}) {
  const a = registro.obtener(pasarela); ambienteValido(ambiente);
  const fila = await buscar(pasarela, ambiente), previos = (fila && datosDe(fila)) || {};
  const campos = a.camposCredenciales(), permitidos = new Set(campos.map((c) => c.campo)), datos = {};
  for (const c of campos) {
    const v = c.interno && origen === 'manual' ? undefined : entrada[c.campo]; // los tokens de OAuth no se cargan a mano
    if (v === undefined || v === null || String(v).trim() === '') { if ((c.secreto || c.interno) && previos[c.campo] != null) datos[c.campo] = previos[c.campo]; continue; }
    datos[c.campo] = typeof v === 'string' ? v.trim() : v;
  }
  const extra = Object.keys(entrada).filter((k) => !permitidos.has(k) || (origen === 'manual' && campos.find((c) => c.campo === k).interno));
  if (extra.length) throw new ErrorApi(400, 'dato_invalido', `Campos desconocidos para ${a.nombre}: ${extra.join(', ')}. Los válidos son ${campos.filter((c) => !c.interno).map((c) => c.campo).join(', ')}.`, { campo: extra[0] });
  // carga manual sobre una cuenta conectada por OAuth: el token manual reemplaza la vinculación
  const nuevoOrigen = origen !== 'manual' ? origen : entrada.accessToken ? 'manual' : (fila && fila.origen) || 'manual';
  // lo que entregó la conexión con un clic (tokens de renovación, datos de la cuenta) no vale para un token cargado a mano
  if (nuevoOrigen === 'manual') { delete datos.refreshToken; delete datos.venceEn; for (const c of campos) if (c.deConexion) delete datos[c.campo]; }
  // datos que la pasarela genera al guardar (p. ej. usuario y clave de los webhooks de Getnet), conservando los ya guardados
  if (a.completarCredenciales) Object.assign(datos, a.completarCredenciales(datos, previos));
  const v = a.validarCredenciales(datos);
  if (!v.valido) throw new ErrorApi(400, 'credenciales_incompletas', v.errores.map((e) => e.mensaje).join(' '), { campo: v.errores[0].campo, pasarela });
  const primerSecreto = campos.find((c) => c.secreto && datos[c.campo]);
  const valores = { datosCifrados: cifrar(JSON.stringify(datos)), pista: primerSecreto ? enmascarar(datos[primerSecreto.campo]) : null, origen: nuevoOrigen, estado: 'activa', ultimoError: null,
    ...(cuenta ? { idCuentaPasarela: cuenta.idCuenta || null, nombreCuentaPasarela: cuenta.nombre || null } : {}) };
  if (fila) { await fila.update(valores); return publico(fila); }
  const token = crypto.randomBytes(32).toString('base64url');
  return publico(await E.CredencialPasarela.create({ pasarela, ambiente, ...valores, tokenWebhookHash: hash(token), tokenWebhookCifrado: cifrar(token) }));
}

async function obtenerFila(pasarela, ambiente) {
  registro.obtener(pasarela); ambienteValido(ambiente);
  const f = await buscar(pasarela, ambiente);
  if (!f || f.estado === 'revocada') throw new ErrorApi(404, 'credenciales_inexistentes', `No hay credenciales de ${registro.obtener(pasarela).nombre} para el ambiente ${ambiente}. Cargalas con PUT /pasarelas/${pasarela}/credenciales?ambiente=${ambiente}.`, { pasarela });
  return f;
}
const ver = async (pasarela, ambiente) => publico(await obtenerFila(pasarela, ambiente));
const listar = async () => (await E.CredencialPasarela.findAll({ where: {} })).filter((f) => f.estado !== 'revocada').map(publico);

// Revocar: se borran los datos (no se pueden recuperar) y el token de webhook deja de servir
async function revocar(pasarela, ambiente) {
  const f = await obtenerFila(pasarela, ambiente);
  const token = crypto.randomBytes(32).toString('base64url');
  await f.update({ datosCifrados: null, pista: null, estado: 'revocada', idCuentaPasarela: null, nombreCuentaPasarela: null, tokenWebhookHash: hash(token), tokenWebhookCifrado: cifrar(token) });
  return { pasarela, ambiente, estado: 'revocada' };
}

// Credenciales descifradas para operar (solo dentro del servidor). Renueva el token de OAuth si está por vencer.
async function paraUsar(fila) {
  const a = registro.obtener(fila.pasarela), datos = datosDe(fila);
  if (!datos || fila.estado === 'revocada') throw new ErrorApi(422, 'credenciales_invalidas', `Las credenciales de ${a.nombre} no se pueden usar: volvé a cargarlas.`, { pasarela: fila.pasarela });
  const cred = { ...datos, origen: fila.origen, ambiente: fila.ambiente };
  if (a.oauth && a.oauth.necesitaRenovar && a.oauth.necesitaRenovar(cred)) {
    try {
      const nuevas = await a.oauth.renovar(cred.refreshToken);
      const unidas = { ...datos, ...pick(nuevas, a), secretoWebhook: datos.secretoWebhook };
      await fila.update({ datosCifrados: cifrar(JSON.stringify(unidas)), pista: enmascarar(unidas.accessToken) });
      return { ...unidas, origen: fila.origen, ambiente: fila.ambiente };
    } catch (e) {
      console.error(`No se pudo renovar el token de ${a.nombre} (credencial ${fila.id}): ${e.mensaje || e.message}`);
      if (cred.venceEn && new Date(cred.venceEn) < new Date()) { await marcarError(fila, e); throw e; }
    }
  }
  return cred;
}
const pick = (o, a) => Object.fromEntries(a.camposCredenciales().map((c) => c.campo).filter((k) => o[k] != null).map((k) => [k, o[k]]));
async function marcarError(fila, e) {
  const invalida = e && e.codigo === 'credenciales_invalidas';
  await fila.update({ ...(invalida ? { estado: 'invalida' } : {}), ultimoError: (e && (e.mensaje || e.message)) || 'Error desconocido' });
}

// Credenciales descifradas del suscriptor actual para una pasarela y ambiente (con el id de la cuenta, si se conoce)
async function usar(pasarela, ambiente) {
  const f = await obtenerFila(pasarela, ambiente);
  try { return { ...(await paraUsar(f)), idCuenta: f.idCuentaPasarela || undefined }; } catch (e) { await marcarError(f, e); throw e; }
}

// Para el servicio de cobros: credenciales descifradas, id de la credencial y URL de webhook que se manda a la pasarela.
// Por pasarela y ambiente (cobro nuevo) o por id (operaciones, webhooks y conciliación sobre un cobro existente).
async function paraOperar(pasarela, ambiente) { return operar(await obtenerFila(pasarela, ambiente)); }
async function paraOperarPorId(id) {
  const f = await E.CredencialPasarela.findByPk(id);
  if (!f || f.estado === 'revocada') throw new ErrorApi(422, 'credenciales_invalidas', 'Las credenciales con las que se creó este cobro ya no están: volvé a cargarlas en Pasarelas para poder operarlo.', { pasarela: f ? f.pasarela : undefined });
  return operar(f);
}
async function operar(f) {
  try {
    const cred = { ...(await paraUsar(f)), idCuenta: f.idCuentaPasarela || undefined };
    return { cred, credencialId: f.id, pasarela: f.pasarela, ambiente: f.ambiente, urlWebhook: urlWebhook(f.pasarela, descifrar(f.tokenWebhookCifrado)) };
  } catch (e) { await marcarError(f, e); throw e; }
}

// Prueba contra la pasarela: guarda la cuenta, la hora y el resultado
async function probar(pasarela, ambiente) {
  const f = await obtenerFila(pasarela, ambiente), a = registro.obtener(pasarela);
  try {
    const cred = await paraUsar(f);
    const r = await a.probarCredenciales(cred);
    await f.update({ estado: 'activa', ultimaPruebaEn: new Date(), ultimoError: null, idCuentaPasarela: r.cuenta && r.cuenta.idCuenta, nombreCuentaPasarela: r.cuenta && r.cuenta.nombre });
    const webhooks = a.configurarWebhooks ? await configurarWebhooks(a, f, cred) : undefined;
    return { ok: true, cuenta: r.cuenta, detalle: (r.detalle || webhooks) ? { ...(r.detalle || {}), ...(webhooks ? { webhooks } : {}) } : null, credencial: publico(f) };
  } catch (e) {
    await f.update({ ultimaPruebaEn: new Date() }); await marcarError(f, e);
    throw e;
  }
}

// Pasarelas que suscriben sus webhooks por API (Getnet): se hace después de una prueba exitosa. Si falla, la prueba sigue siendo
// válida (las credenciales sirven para cobrar) y el detalle dice qué pasó con las notificaciones.
async function configurarWebhooks(a, f, cred) {
  try {
    const w = await a.configurarWebhooks(cred, { urlWebhook: urlWebhook(f.pasarela, descifrar(f.tokenWebhookCifrado)) });
    if (w && w.datos) await f.update({ datosCifrados: cifrar(JSON.stringify({ ...datosDe(f), ...w.datos })) });
    return { configurado: !!(w && w.configurado), mensaje: (w && w.mensaje) || null };
  } catch (e) {
    console.warn(`No se pudieron suscribir los webhooks de ${a.nombre} (credencial ${f.id}): ${e.mensaje || e.message}`);
    return { configurado: false, mensaje: `No se pudieron suscribir las notificaciones en ${a.nombre}: ${e.mensaje || e.message}` };
  }
}

// Webhooks entrantes: la credencial que corresponde a un token (sin contexto de suscriptor: el token lo define)
const porTokenWebhook = (pasarela, token) => tenant.sistema(async () => {
  if (!token || String(token).length < 20) return null;
  const f = await E.CredencialPasarela.findOne({ where: { pasarela, tokenWebhookHash: hash(token) } });
  return f && f.estado !== 'revocada' ? f : null;
});

// ---- OAuth (conexión con un clic) ----
// state firmado con una clave derivada de CLAVE_CIFRADO: suscriptor, pasarela, ambiente y vencimiento (15 minutos)
const claveState = () => crypto.createHash('sha256').update('oauth-state:' + process.env.CLAVE_CIFRADO).digest();
function firmarState(datos) {
  const cuerpo = Buffer.from(JSON.stringify({ ...datos, exp: Date.now() + 15 * 60e3, n: crypto.randomBytes(6).toString('hex') })).toString('base64url');
  return `${cuerpo}.${crypto.createHmac('sha256', claveState()).update(cuerpo).digest('base64url')}`;
}
function leerState(state) {
  const [cuerpo, firma] = String(state || '').split('.');
  const esperada = cuerpo ? crypto.createHmac('sha256', claveState()).update(cuerpo).digest('base64url') : '';
  if (!firma || firma.length !== esperada.length || !crypto.timingSafeEqual(Buffer.from(firma), Buffer.from(esperada))) throw new ErrorApi(400, 'oauth_invalido', 'La solicitud de conexión no es válida. Iniciá la conexión de nuevo desde Pasarelas.');
  const d = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
  if (!(d.exp > Date.now())) throw new ErrorApi(400, 'oauth_vencido', 'La solicitud de conexión venció (dura 15 minutos). Iniciá la conexión de nuevo.');
  return d;
}
// La URL puede armarla la pasarela (Dev Connect de Mobbex la pide por API): por eso es asíncrona
async function iniciarOAuth(pasarela, ambiente) {
  const a = registro.obtener(pasarela); ambienteValido(ambiente);
  if (!a.oauth || !a.capacidades().conexionConUnClic) throw new ErrorApi(422, 'operacion_no_soportada', `${a.nombre} no tiene conexión con un clic: cargá las credenciales a mano.`, { pasarela });
  return { url: await a.oauth.urlAutorizacion(firmarState({ s: tenant.suscriptorActual(), p: pasarela, a: ambiente })) };
}
// Regreso desde la pasarela. Mercado Pago devuelve ?code=…; Mobbex (Dev Connect) ?connectStatus=done: el adaptador recibe también la consulta completa.
async function completarOAuth(pasarela, query = {}) {
  const { code, state, error, error_description: desc } = query;
  if (error) throw new ErrorApi(400, 'oauth_cancelado', `La pasarela no autorizó la conexión${desc ? ` (${desc})` : ''}. Podés intentarlo de nuevo.`);
  const st = leerState(state);
  if (st.p !== pasarela) throw new ErrorApi(400, 'oauth_invalido', 'La solicitud de conexión no corresponde a esta pasarela. Iniciá la conexión de nuevo.');
  const a = registro.obtener(pasarela), k = await a.oauth.canjearCodigo(code, { query, state });
  return tenant.run(st.s, async () => {
    const datos = pick(k, a), previo = datosDe(await buscar(pasarela, st.a)) || {};
    if (previo.secretoWebhook && !datos.secretoWebhook) datos.secretoWebhook = previo.secretoWebhook;
    if (k.ambiente && k.ambiente !== st.a) console.warn(`OAuth ${pasarela}: la cuenta conectada es de ${k.ambiente} y se guardó en ${st.a} (suscriptor ${st.s})`);
    const r = await guardar(pasarela, st.a, datos, { origen: k.origen || 'oauth', cuenta: k.cuentaExterna ? { idCuenta: k.cuentaExterna, nombre: k.nombreCuenta || null } : null });
    try { await probar(pasarela, st.a); } catch { /* las credenciales ya quedaron guardadas; la prueba se puede repetir */ }
    return r;
  });
}

module.exports = { AMBIENTES, guardar, ver, listar, revocar, probar, paraUsar, usar, paraOperar, paraOperarPorId, marcarError, porTokenWebhook, iniciarOAuth, completarOAuth, publico, urlWebhook, _state: { firmarState, leerState } };
