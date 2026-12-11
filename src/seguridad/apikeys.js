// API keys de los suscriptores (para sus integraciones).
// Formato: op_<ambiente>_<48 caracteres base62>  (p. ej. op_prueba_3fA9…). El prefijo dice el ambiente a simple vista y permite
// distinguirla de un JWT del panel. Se guarda SOLO el hash SHA-256 y los primeros caracteres (para identificarla en los listados);
// la clave completa se muestra una única vez, al crearla.
const crypto = require('crypto');

const AMBIENTES = ['prueba', 'produccion'];
const PREFIJO = 'op_';
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LARGO = 48;
const VISIBLE = 16; // caracteres que se guardan y muestran para reconocerla: «op_prueba_3fA9xQ…»

const aleatorio = (n) => { let s = ''; while (s.length < n) for (const b of crypto.randomBytes(n)) if (b < 248 && s.length < n) s += ALFABETO[b % 62]; return s; };
const hash = (clave) => crypto.createHash('sha256').update(String(clave)).digest('hex');
const esApiKey = (texto) => typeof texto === 'string' && texto.startsWith(PREFIJO);
const ambienteDe = (clave) => { const m = /^op_([a-z]+)_[A-Za-z0-9]+$/.exec(clave || ''); return m && AMBIENTES.includes(m[1]) ? m[1] : null; };

// Genera una clave nueva: { clave (mostrar una vez), hash (guardar), prefijo (guardar y mostrar) }
function generar(ambiente) {
  if (!AMBIENTES.includes(ambiente)) throw Object.assign(new Error(`Ambiente inválido: usá ${AMBIENTES.join(' o ')}`), { status: 400, codigo: 'ambiente_invalido', campo: 'ambiente' });
  const clave = `${PREFIJO}${ambiente}_${aleatorio(LARGO)}`;
  return { clave, hash: hash(clave), prefijo: clave.slice(0, VISIBLE) };
}
// Comparación en tiempo constante del hash guardado con el de la clave recibida
const coincide = (clave, hashGuardado) => {
  const a = Buffer.from(hash(clave), 'hex'), b = Buffer.from(String(hashGuardado || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
module.exports = { AMBIENTES, generar, hash, coincide, esApiKey, ambienteDe };
