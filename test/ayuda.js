// Utilidades comunes de los tests: levantar la app con la base en memoria y hacer pedidos HTTP
const path = require('path');
const assert = require('assert');
const { instalar, entidades } = require('./fakeorm');
const SRC = path.join(__dirname, '..', 'src');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'secreto-de-prueba-de-al-menos-32-caracteres';
process.env.CLAVE_CIFRADO = process.env.CLAVE_CIFRADO || 'clave-de-cifrado-de-prueba-con-32-caracteres';

// Debe llamarse ANTES de requerir cualquier módulo de src que use las entidades
function conBase() {
  const E = entidades();
  instalar({ [path.join(SRC, 'entities')]: E });
  return E;
}
async function servidor(app) {
  const s = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const base = `http://127.0.0.1:${s.address().port}/api/v1`;
  const pedir = async (metodo, ruta, { cuerpo, token, encabezados = {}, crudo } = {}) => {
    const r = await fetch(base + ruta, { method: metodo, headers: { ...(cuerpo !== undefined || crudo ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...encabezados }, body: crudo ?? (cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined) });
    const texto = await r.text();
    let json = null; try { json = JSON.parse(texto); } catch { /* no es JSON */ }
    return { status: r.status, json, texto, headers: r.headers };
  };
  return { pedir, cerrar: () => new Promise((r) => s.close(r)) };
}
const ok = (c, m) => { assert(c, m); console.log('  ✓', m); };
// Verifica el formato único de error
const esError = (r, status, codigo, m) => {
  assert.strictEqual(r.status, status, `${m}: se esperaba HTTP ${status} y llegó ${r.status} ${r.texto}`);
  assert(r.json && r.json.error && r.json.error.codigo === codigo && typeof r.json.error.mensaje === 'string' && r.json.error.mensaje.length > 10, `${m}: error con formato único y código ${codigo} (llegó ${r.texto})`);
  console.log('  ✓', m);
};
const correr = (fn) => fn().then(() => console.log('OK')).catch((e) => { console.error('FALLÓ', e); process.exit(1); });
module.exports = { SRC, conBase, servidor, ok, esError, correr };
