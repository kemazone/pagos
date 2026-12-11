// Secretos cifrados (CLAVE_CIFRADO obligatoria) y API keys (solo el hash, comparación segura)
const assert = require('assert');
const { ok, correr } = require('./ayuda');
const S = require('../src/seguridad/secretos');
const K = require('../src/seguridad/apikeys');

correr(async () => {
  console.log('Secretos');
  assert.throws(() => S.verificarClave({}), /Falta CLAVE_CIFRADO/); console.log('  ✓ sin CLAVE_CIFRADO no se puede cifrar (el servidor no arranca)');
  assert.throws(() => S.verificarClave({ CLAVE_CIFRADO: 'corta' }), /demasiado corta/); console.log('  ✓ CLAVE_CIFRADO corta: rechazada');
  const guardado = S.cifrar('APP_USR-1234567890-a1b2');
  ok(guardado && !guardado.includes('APP_USR') && S.descifrar(guardado) === 'APP_USR-1234567890-a1b2', 'cifra y descifra (AES-256-GCM), sin texto plano en lo guardado');
  ok(S.cifrar('x') !== S.cifrar('x'), 'cada cifrado usa un IV nuevo');
  const otra = process.env.CLAVE_CIFRADO; process.env.CLAVE_CIFRADO = 'otra-clave-de-cifrado-con-mas-de-32-caracteres';
  ok(S.descifrar(guardado) === null, 'con otra clave no se puede leer (y no explota)'); process.env.CLAVE_CIFRADO = otra;
  ok(S.enmascarar('APP_USR-1234567890-a1b2') === 'APP_USR-…a1b2', 'enmascara como APP_USR-…a1b2');
  ok(!S.enmascarar('abc').includes('abc'), 'un secreto corto no se revela al enmascarar');
  const { verificarConfiguracion: real } = require('../src/config/verificar');
  assert.throws(() => real({ CLAVE_CIFRADO: 'x'.repeat(40) }), /JWT_SECRET/); console.log('  ✓ el arranque exige JWT_SECRET');
  assert.throws(() => real({ JWT_SECRET: 'x'.repeat(40) }), /CLAVE_CIFRADO/); console.log('  ✓ el arranque exige CLAVE_CIFRADO');
  real({ JWT_SECRET: 'x'.repeat(40), CLAVE_CIFRADO: 'y'.repeat(40) }); console.log('  ✓ con ambas, arranca');

  console.log('API keys');
  const g = K.generar('prueba');
  ok(/^op_prueba_[A-Za-z0-9]{48}$/.test(g.clave), 'formato op_<ambiente>_<48 caracteres>');
  ok(g.hash.length === 64 && !g.hash.includes(g.clave) && g.prefijo === g.clave.slice(0, 16), 'se guarda el hash SHA-256 y solo el prefijo visible');
  ok(K.coincide(g.clave, g.hash) && !K.coincide(g.clave + 'x', g.hash) && !K.coincide(g.clave, 'zz'), 'comparación del hash en tiempo constante');
  ok(K.ambienteDe(g.clave) === 'prueba' && K.ambienteDe(K.generar('produccion').clave) === 'produccion' && K.ambienteDe('op_otro_abc') === null, 'el ambiente se lee del prefijo');
  ok(K.esApiKey(g.clave) && !K.esApiKey('eyJhbGciOi…'), 'se distingue una API key de un JWT');
  assert.throws(() => K.generar('test'), (e) => e.status === 400 && e.campo === 'ambiente'); console.log('  ✓ ambiente inválido: error 400 sobre «ambiente»');
  const muchas = new Set(Array.from({ length: 200 }, () => K.generar('prueba').clave)); ok(muchas.size === 200, 'claves aleatorias sin repetición');
});
