// La documentación OpenAPI y el código no se separan: cada operación documentada existe en la API y responde con el formato único
const fs = require('fs'), path = require('path');
const { conBase, servidor, ok, correr } = require('./ayuda');
conBase();
const { crearApp } = require('../src/app');

const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'openapi.yaml'), 'utf8');
// Lector mínimo (sin dependencias): rutas bajo «paths:» (2 espacios) y sus métodos (4 espacios)
function operaciones() {
  const lineas = doc.split('\n'), i = lineas.indexOf('paths:'), ops = [];
  let ruta = null;
  for (const l of lineas.slice(i + 1)) {
    if (/^\S/.test(l)) break;
    let m = /^ {2}(\/\S*):\s*$/.exec(l); if (m) { ruta = m[1]; continue; }
    m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(l); if (m && ruta) ops.push([m[1].toUpperCase(), ruta]);
  }
  return ops;
}
correr(async () => {
  const ops = operaciones();
  ok(ops.length >= 6, `se leyeron ${ops.length} operaciones de docs/openapi.yaml`);
  const v = require('../package.json').version;
  ok(new RegExp(`^  version: ${v.replace(/\./g, '\\.')}$`, 'm').test(doc), 'la versión de openapi.yaml coincide con package.json');
  const { pedir, cerrar } = await servidor(crearApp());
  for (const [metodo, ruta] of ops) {
    const r = await pedir(metodo, ruta.replace(/\{[^}]+\}/g, '1'), { cuerpo: metodo === 'GET' ? undefined : {} });
    ok(r.status !== 404 || (r.json && r.json.error.codigo !== 'ruta_inexistente'), `${metodo} ${ruta} existe en la API`);
    if (r.status >= 400) ok(r.json && r.json.error && r.json.error.codigo && r.json.error.mensaje, `${metodo} ${ruta}: sus errores tienen el formato único`);
    ok(new RegExp(`${ruta.replace(/[{}/.]/g, '\\$&')}:[\\s\\S]*?responses:[\\s\\S]*?example`).test(doc), `${metodo} ${ruta}: documentado con ejemplo`);
  }
  await cerrar();
});
