// Cifrado de secretos en la base (AES-256-GCM), tomado de gestión de bienes.
// Cambio respecto de gestión de bienes: CLAVE_CIFRADO es OBLIGATORIA (no se usa JWT_SECRET como reemplazo). El servidor no arranca sin ella
// (ver verificarClave() en src/server.js).
// Si se cambia la clave, los secretos guardados no se pueden leer y hay que volver a cargarlos.
const crypto = require('crypto');

const MINIMO = 32; // caracteres
function verificarClave(env = process.env) {
  const v = env.CLAVE_CIFRADO || '';
  if (!v) throw new Error('Falta CLAVE_CIFRADO en el .env: generá una con  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"  y guardala en un lugar seguro');
  if (v.length < MINIMO) throw new Error(`CLAVE_CIFRADO es demasiado corta (${v.length} caracteres; mínimo ${MINIMO})`);
}
const clave = () => { verificarClave(); return crypto.createHash('sha256').update(process.env.CLAVE_CIFRADO).digest(); };

const cifrar = (texto) => {
  if (!texto) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', clave(), iv);
  const enc = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
};
const descifrar = (valor) => {
  if (!valor) return null;
  try {
    const [iv, tag, enc] = valor.split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', clave(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch { return null; }
};
// Para mostrar un secreto sin revelarlo: «APP_USR-…a1b2»
const enmascarar = (texto, visibles = 4) => {
  if (!texto) return null;
  const s = String(texto), guion = s.indexOf('-');
  const prefijo = guion > 0 && guion <= 10 ? s.slice(0, guion + 1) : '';
  return s.length <= visibles + prefijo.length + 4 ? '…' + s.slice(-Math.min(visibles, 2)) : `${prefijo}…${s.slice(-visibles)}`;
};
module.exports = { cifrar, descifrar, enmascarar, verificarClave };
