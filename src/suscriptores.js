// Altas de suscriptores y de usuarios del panel. Las usan la plataforma (/plataforma/suscriptores), el equipo de cada suscriptor
// (/usuarios) y los comandos crear-suscriptor y crear-superadmin. Todo valida primero y escribe después, para no dejar a medias
// un suscriptor sin administrador por un dato mal cargado.
const bcrypt = require('bcryptjs');
const { ErrorApi } = require('./middleware/errores');

const MIN_CLAVE = 10;
const ROLES = ['ADMIN', 'OPERADOR'];

const requerido = (campo, etiqueta) => new ErrorApi(400, 'dato_requerido', `Completá «${etiqueta}».`, { campo });
// Texto obligatorio u opcional, recortado y con largo máximo. Devuelve undefined si es opcional y no vino.
function texto(v, campo, etiqueta, { obligatorio = true, max = 100 } = {}) {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (obligatorio) throw requerido(campo, etiqueta);
    return v === undefined ? undefined : null;
  }
  if (typeof v !== 'string') throw new ErrorApi(400, 'dato_invalido', `«${etiqueta}» tiene que ser un texto.`, { campo });
  const t = v.trim();
  if (t.length > max) throw new ErrorApi(400, 'dato_invalido', `«${etiqueta}» admite hasta ${max} caracteres.`, { campo });
  return t;
}

// CUIT/CUIL argentino: 11 dígitos con dígito verificador. Se guarda como 30-12345678-9. Vacío = sin CUIT (null).
const PESOS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
function cuit(v, campo = 'cuit') {
  if (v === undefined) return undefined;
  if (v === null || (typeof v === 'string' && !v.trim())) return null;
  const d = String(v).replace(/[\s.-]/g, '');
  const mal = () => new ErrorApi(400, 'cuit_invalido', 'El CUIT no es válido: son 11 números (por ejemplo, 30-71234567-1). Revisá que no falte ni sobre ningún dígito.', { campo });
  if (!/^\d{11}$/.test(d)) throw mal();
  const suma = PESOS.reduce((t, p, i) => t + p * Number(d[i]), 0);
  let dv = 11 - (suma % 11); if (dv === 11) dv = 0; if (dv === 10) dv = 9;
  if (dv !== Number(d[10])) throw mal();
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d[10]}`;
}

function usuarioValido(v, campo) {
  const u = texto(v, campo, 'Usuario');
  if (/\s/.test(u)) throw new ErrorApi(400, 'dato_invalido', 'El usuario no puede tener espacios: usá, por ejemplo, el correo de la persona.', { campo });
  if (u.length < 3) throw new ErrorApi(400, 'dato_invalido', 'El usuario tiene que tener al menos 3 caracteres.', { campo });
  return u;
}
function claveValida(v, campo, etiqueta = 'Clave') {
  if (v === undefined || v === null || v === '') throw requerido(campo, etiqueta);
  if (typeof v !== 'string' || v.length < MIN_CLAVE) throw new ErrorApi(400, 'clave_corta', `La clave tiene que tener al menos ${MIN_CLAVE} caracteres.`, { campo });
  if (v.length > 200) throw new ErrorApi(400, 'dato_invalido', 'La clave admite hasta 200 caracteres.', { campo });
  return v;
}

// Prepara a la persona que se va a sumar: si el usuario ya existe se reutiliza (y la clave se ignora: sigue entrando con la suya);
// si no, se valida la clave inicial. No escribe nada. prefijo: para nombrar los campos anidados («administrador.usuario»).
async function prepararUsuario(E, datos = {}, prefijo = '') {
  const usuario = usuarioValido(datos.usuario, `${prefijo}usuario`);
  const nombre = texto(datos.nombre, `${prefijo}nombre`, 'Nombre', { obligatorio: false });
  const existente = await E.Usuario.findOne({ where: { usuario } }); // Usuario es global (no lleva suscriptor)
  if (existente) return { existente };
  if (datos.clave === undefined || datos.clave === null || datos.clave === '') {
    throw new ErrorApi(400, 'dato_requerido', `«${usuario}» es un usuario nuevo: escribí una clave inicial de al menos ${MIN_CLAVE} caracteres para que pueda entrar.`, { campo: `${prefijo}clave` });
  }
  return { nuevo: { usuario, nombre: nombre || usuario, clave: claveValida(datos.clave, `${prefijo}clave`, 'Clave inicial') } };
}
async function materializarUsuario(E, p) {
  if (p.existente) return p.existente;
  return E.Usuario.create({ usuario: p.nuevo.usuario, nombre: p.nuevo.nombre, claveHash: await bcrypt.hash(p.nuevo.clave, 10), activo: true });
}

// Alta de un suscriptor con su primer administrador. Corre como sistema (crea en otro suscriptor). Devuelve { suscriptor, usuario, existente }.
async function crearSuscriptor(E, tenant, { nombre, cuit: c, administrador = {} }) {
  return tenant.sistema(async () => {
    const datos = { nombre: texto(nombre, 'nombre', 'Nombre'), cuit: cuit(c) ?? null };
    if (datos.cuit && await E.Suscriptor.findOne({ where: { cuit: datos.cuit } })) {
      throw new ErrorApi(409, 'cuit_duplicado', `Ya hay un suscriptor con el CUIT ${datos.cuit}. Buscalo en la lista: si está deshabilitado, habilitalo en lugar de crear otro.`, { campo: 'cuit' });
    }
    const p = await prepararUsuario(E, administrador, 'administrador.');
    const suscriptor = await E.Suscriptor.create({ ...datos, activo: true });
    const usuario = await materializarUsuario(E, p);
    await tenant.run(suscriptor.id, () => E.UsuarioSuscriptor.create({ UsuarioId: usuario.id, rol: 'ADMIN', activo: true }));
    return { suscriptor, usuario, existente: !!p.existente };
  });
}

module.exports = { texto, cuit, usuarioValido, claveValida, prepararUsuario, materializarUsuario, crearSuscriptor, MIN_CLAVE, ROLES };
