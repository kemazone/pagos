// Verificación de la configuración obligatoria al arrancar: sin estas variables el servidor no inicia
const { verificarClave } = require('../seguridad/secretos');
function verificarConfiguracion(env = process.env) {
  verificarClave(env); // CLAVE_CIFRADO: sin ella no se pueden guardar credenciales de pasarelas
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET falta o es demasiado corta (mínimo 32 caracteres): generá una con  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64\'))"');
}
module.exports = { verificarConfiguracion };
