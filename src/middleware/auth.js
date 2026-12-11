// Autenticación (docs/ARQUITECTURA.md, sección 4). Un solo encabezado: Authorization: Bearer <credencial>
//   - API key del suscriptor (op_<ambiente>_…): para sus integraciones
//   - JWT del panel: usuario y clave -> token con el suscriptor activo
// Tras autenticar, el resto del pedido corre en el contexto del suscriptor (src/tenant.js): ninguna consulta puede ver otro suscriptor.
const jwt = require('jsonwebtoken');
const E = require('../entities');
const tenant = require('../tenant');
const apikeys = require('../seguridad/apikeys');
const { ErrorApi, asincrono } = require('./errores');

const DURACION = process.env.JWT_DURACION || '12h';
const secreto = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('Falta JWT_SECRET en el .env');
  return s;
};
const firmar = (usuarioId, suscriptorId) => jwt.sign({ sub: String(usuarioId), sus: suscriptorId }, secreto(), { expiresIn: DURACION });

const sinCredencial = () => new ErrorApi(401, 'sin_credencial', 'Falta la credencial: enviá  Authorization: Bearer <API key o token de sesión>.');
const credencialInvalida = () => new ErrorApi(401, 'credencial_invalida', 'La credencial no es válida, está revocada o venció. Generá una API key nueva o volvé a iniciar sesión.');
const suscriptorInactivo = () => new ErrorApi(403, 'suscriptor_deshabilitado', 'Tu suscripción está deshabilitada. Comunicate con la plataforma para rehabilitarla.');

const USO_CADA_MS = 60 * 1000; // ultimoUso se actualiza como mucho una vez por minuto por clave

// Todo esto corre como sistema: todavía no hay suscriptor en contexto; las consultas filtran explícitamente.
const porApiKey = (clave) => tenant.sistema(async () => {
  if (!apikeys.ambienteDe(clave)) throw credencialInvalida();
  const k = await E.ApiKey.findOne({ where: { hash: apikeys.hash(clave) } });
  if (!k || k.revocadaEn || !apikeys.coincide(clave, k.hash)) throw credencialInvalida();
  const s = await E.Suscriptor.findByPk(k.SuscriptorId);
  if (!s) throw credencialInvalida();
  if (!s.activo) throw suscriptorInactivo();
  const ahora = new Date();
  if (!k.ultimoUso || ahora - new Date(k.ultimoUso) > USO_CADA_MS) await E.ApiKey.update({ ultimoUso: ahora }, { where: { id: k.id } });
  return { tipo: 'apikey', suscriptorId: s.id, ambiente: k.ambiente, apiKeyId: k.id };
});

// Sesión de la plataforma: la de un superadministrador sin suscriptor activo (sus = null). Solo sirve para /plataforma, /yo y /sesiones.
const deLaPlataforma = (u) => ({ tipo: 'usuario', suscriptorId: null, usuarioId: u.id, rol: null, esSuperAdmin: true });
const soloPlataforma = () => new ErrorApi(403, 'solo_plataforma', 'Esta operación es de la plataforma: la hace un superadministrador. Si necesitás dar de alta o habilitar un suscriptor, pedíselo a la plataforma.');

// plataforma: true -> para las rutas de la plataforma: alcanza con que el usuario sea superadministrador, sea cual sea el suscriptor
// de su sesión (y aunque ese suscriptor esté deshabilitado).
const porJwt = (token, { plataforma = false } = {}) => tenant.sistema(async () => {
  let p;
  try { p = jwt.verify(token, secreto()); } catch { throw credencialInvalida(); }
  const u = await E.Usuario.findByPk(Number(p.sub));
  if (!u || !u.activo) throw credencialInvalida();
  if (plataforma) { if (!u.esSuperAdmin) throw soloPlataforma(); return deLaPlataforma(u); }
  if (p.sus === null || p.sus === undefined) { if (u.esSuperAdmin) return deLaPlataforma(u); throw credencialInvalida(); }
  const m = await E.UsuarioSuscriptor.findOne({ where: { UsuarioId: u.id, SuscriptorId: p.sus, activo: true } });
  if (!m) throw credencialInvalida();
  const s = await E.Suscriptor.findByPk(p.sus);
  if (!s) throw credencialInvalida();
  if (!s.activo) throw suscriptorInactivo();
  return { tipo: 'usuario', suscriptorId: s.id, usuarioId: u.id, rol: m.rol, esSuperAdmin: !!u.esSuperAdmin };
});

const bearer = (req) => { const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || ''); return m ? m[1] : null; };

// Sesión del panel web: el JWT viaja en una cookie HttpOnly (el JavaScript de la página no la puede leer) y SameSite=Strict.
// Además, la cookie solo se acepta si el pedido trae el encabezado «Pagos-Panel: 1»: otro sitio no puede agregar ese
// encabezado sin una autorización CORS que la API no da, así que no puede usar la sesión de quien visita (CSRF).
const COOKIE = 'pagos_sesion';
const ENCABEZADO_PANEL = 'pagos-panel';
const esPanel = (req) => req.headers[ENCABEZADO_PANEL] === '1';
const leerCookie = (req) => {
  for (const parte of String(req.headers.cookie || '').split(';')) {
    const i = parte.indexOf('='); if (i < 0) continue;
    if (parte.slice(0, i).trim() === COOKIE) return decodeURIComponent(parte.slice(i + 1).trim()) || null;
  }
  return null;
};
// Cookie de sesión del navegador (sin Max-Age: se borra al cerrarlo; el JWT vence igual a las JWT_DURACION). Secure detrás de HTTPS.
const atributos = (req) => `Path=/api/v1; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}`;
const ponerCookie = (req, res, token) => res.append('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; ${atributos(req)}`);
const borrarCookie = (req, res) => res.append('Set-Cookie', `${COOKIE}=; ${atributos(req)}; Max-Age=0`);

const soloPanelError = () => new ErrorApi(403, 'solo_panel', 'Esta operación se hace desde el panel, con usuario y clave, no con una API key.');
const sesionDePlataforma = () => new ErrorApi(403, 'sesion_de_plataforma', 'Estás en la sesión de la plataforma, que no opera en ninguna suscripción. Elegí una suscripción para trabajar en ella.');

// autenticar(): acepta API key y sesión del panel, y corre el resto del pedido en el contexto del suscriptor.
//   { soloPanel: true }: solo sesión del panel (p. ej. administrar API keys)
//   { plataforma: true }: solo un superadministrador, desde el panel; corre como sistema (filtra explícitamente por suscriptor)
//   { sinSuscriptor: true }: además acepta la sesión de la plataforma (sin suscriptor); en ese caso no hay contexto de suscriptor
//     y cualquier consulta a datos de un suscriptor falla
const autenticar = ({ soloPanel = false, plataforma = false, sinSuscriptor = false } = {}) => asincrono(async (req, res, next) => {
  let c = bearer(req), via = 'bearer';
  if (!c && esPanel(req)) { c = leerCookie(req); via = 'cookie'; }
  if (!c) throw sinCredencial();
  if (via === 'cookie' && apikeys.esApiKey(c)) throw credencialInvalida();
  if ((soloPanel || plataforma) && apikeys.esApiKey(c)) { await porApiKey(c); throw soloPanelError(); }
  const auth = { ...(apikeys.esApiKey(c) ? await porApiKey(c) : await porJwt(c, { plataforma })), via };
  req.auth = auth;
  if (plataforma) return tenant.sistema(() => next());
  if (auth.suscriptorId === null) { if (sinSuscriptor) return next(); throw sesionDePlataforma(); }
  tenant.run(auth.suscriptorId, () => next());
});

// Rol mínimo de un usuario del panel dentro del suscriptor
const soloRol = (...roles) => (req, res, next) => (req.auth && req.auth.tipo === 'usuario' && roles.includes(req.auth.rol) ? next()
  : next(new ErrorApi(403, 'sin_permiso', `Hace falta el rol ${roles.join(' o ')} para esta operación. Pedíselo a un administrador de tu suscripción.`)));

module.exports = { autenticar, soloRol, firmar, porApiKey, porJwt, esPanel, ponerCookie, borrarCookie, COOKIE };
