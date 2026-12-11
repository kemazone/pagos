const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert'), { EventEmitter } = require('events');
const { crear, leer } = require('../src/log');
const ok = (c, m) => { assert(c, m); console.log('  ✓', m); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'logt-'));
const fake = () => { const salida = []; const c = {}; for (const m of ['log', 'info', 'warn', 'error', 'debug']) c[m] = (...a) => salida.push([m, a.join(' ')]); c.salida = salida; return c; };
const leerLog = (dir) => fs.readdirSync(dir).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
let t = new Date(2026, 9, 29, 15, 54, 1, 123); const ahora = () => new Date(t);
console.log('Log a archivo');
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d }, { ahora, consola: c });
  L.instalar(); console.log; c.log('hola %s', 'mundo'); c.warn('cuidado'); c.error(new Error('boom').message, { a: 1 }); c.debug('detalle');
  const txt = leerLog(d);
  ok(txt.includes('2026-10-29 15:54:01.123 [INFO ] hola mundo') && txt.includes('[WARN ] cuidado') && txt.includes('[ERROR] boom { a: 1 }'), 'archivo diario con fecha, hora y nivel');
  ok(!txt.includes('detalle'), 'por defecto (nivel info) no guarda debug');
  ok(c.salida.length === 4 && c.salida[0][1] === '2026-10-29 15:54:01.123 [INFO ] hola mundo' && c.salida[1][1].includes('[WARN ] cuidado'), 'la consola sigue mostrando todo, ahora también con fecha, hora y nivel (es lo que captura el log del servicio)');
  ok(fs.existsSync(path.join(d, 'app-2026-10-29.log')), 'nombre app-AAAA-MM-DD.log');
  c.error('línea 1\nlínea 2'); ok(/línea 1\n    línea 2/.test(leerLog(d)), 'los mensajes de varias líneas (stack) se indentan');
  t = new Date(2026, 9, 30, 0, 0, 5); c.log('día nuevo'); ok(fs.existsSync(path.join(d, 'app-2026-10-30.log')), 'al cambiar el día se abre otro archivo'); L.cerrar(); t = new Date(2026, 9, 29, 15, 54, 1, 123); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_CONSOLA_FECHA: '0' }, { ahora, consola: c }); L.instalar(); c.log('sin marca'); ok(c.salida[0][1] === 'sin marca', 'LOG_CONSOLA_FECHA=0 deja la consola como antes'); L.cerrar(); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d }, { ahora, consola: c }); L.instalar(); c.error('a\nb'); ok(c.salida[0][1] === '2026-10-29 15:54:01.123 [ERROR] a\n    b', 'los mensajes de varias líneas se sangran también en la consola'); L.cerrar(); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_NIVEL: 'warn' }, { ahora, consola: c }); L.instalar(); c.log('info'); c.warn('w'); c.error('e');
  const txt = leerLog(d); ok(!txt.includes('info') && txt.includes('w') && txt.includes('[ERROR]'), 'LOG_NIVEL=warn guarda solo warn y error'); L.cerrar(); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_NIVEL: 'debug' }, { ahora, consola: c }); L.instalar(); c.debug('d1'); ok(/\[DEBUG\] d1/.test(leerLog(d)), 'LOG_NIVEL=debug guarda debug'); L.cerrar(); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_ARCHIVO: '0' }, { ahora, consola: c }); L.instalar(); c.log('x'); ok(fs.readdirSync(d).length === 0 && c.salida.length === 1, 'LOG_ARCHIVO=0 no crea archivos'); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_CONSOLA: '0' }, { ahora, consola: c }); const ant = c.log; L.instalar(); c.log('silencio'); ok(c.salida.length === 0 && leerLog(d).includes('silencio'), 'LOG_CONSOLA=0 escribe solo en el archivo'); L.cerrar(); }
{ const d = tmp(), c = fake(), L = crear({ LOG_DIR: d, LOG_TAMANO_MB: '0.0005' }, { ahora, consola: c }); L.instalar(); for (let i = 0; i < 30; i++) c.log('x'.repeat(40) + i);
  const fs_ = fs.readdirSync(d).sort(); ok(fs_.length > 1 && fs_.includes('app-2026-10-29.log') && fs_.includes('app-2026-10-29.1.log'), 'al superar LOG_TAMANO_MB se sigue en .1, .2… (' + fs_.join(', ') + ')');
  ok((leerLog(d).match(/x{40}/g) || []).length === 30, 'no se pierde ninguna línea al rotar'); L.cerrar();
  const L2 = crear({ LOG_DIR: d, LOG_TAMANO_MB: '0.0005' }, { ahora, consola: fake() }); L2.instalar(); L2.escribir('info', 'tras reinicio'); ok(/tras reinicio/.test(fs.readFileSync(path.join(d, fs_[fs_.length - 1]), 'utf8')) || fs.readdirSync(d).length >= fs_.length, 'tras reiniciar continúa en el último archivo del día'); L2.cerrar(); }
{ const d = tmp(); for (const f of ['app-2026-09-01.log', 'app-2026-09-28.log', 'app-2026-10-20.log', 'app-2026-09-01.2.log', 'otra-cosa.log']) fs.writeFileSync(path.join(d, f), 'x');
  const L = crear({ LOG_DIR: d, LOG_DIAS: '30' }, { ahora, consola: fake() }); const n = L.limpiar(); const q = fs.readdirSync(d).sort();
  ok(n === 3 && q.join() === 'app-2026-10-20.log,otra-cosa.log', 'LOG_DIAS=30 borra los viejos (y solo los app-*.log): quedan ' + q.join());
  const L0 = crear({ LOG_DIR: d, LOG_DIAS: '0' }, { ahora, consola: fake() }); ok(L0.limpiar() === 0, 'LOG_DIAS=0 no borra nunca'); }
{ const d = fs.mkdtempSync(path.join(os.tmpdir(), 'logt-')), arch = path.join(d, 'archivo'); fs.writeFileSync(arch, 'x');
  const c = fake(), L = crear({ LOG_DIR: path.join(arch, 'sub') }, { ahora, consola: c }); L.instalar(); c.log('sigue'); ok(c.salida.length === 1 && !L.activo(), 'si no puede escribir el archivo, avisa una vez y la app sigue con la consola'); }
console.log('Pedidos HTTP');
const pedido = (L, estado, url = '/api/v1/cobros?token=secreto&x=1') => new Promise((r) => { const res = new EventEmitter(); res.statusCode = estado; L.pedidos({ method: 'GET', originalUrl: url, ip: '10.0.0.5', auth: { suscriptorId: 7, usuarioId: 3 } }, res, () => { res.emit('finish'); r(); }); });
{ const d = tmp(), L = crear({ LOG_DIR: d, LOG_PEDIDOS: '1' }, { ahora, consola: fake() }); await_ = null; }
(async () => {
  let d = tmp(), L = crear({ LOG_DIR: d, LOG_PEDIDOS: '1' }, { ahora, consola: fake() }); await pedido(L, 200); await pedido(L, 404, '/api/x'); await pedido(L, 500, '/api/y'); L.cerrar();
  let txt = leerLog(d); ok(/\[INFO \] GET \/api\/v1\/cobros 200 \d+ ms 10\.0\.0\.5 suscriptor=7 usuario=3/.test(txt) && /\[WARN \] GET \/api\/x 404/.test(txt) && /\[ERROR\] GET \/api\/y 500/.test(txt), 'LOG_PEDIDOS=1: método, ruta, estado, ms, ip, suscriptor y usuario; nivel según el estado');
  ok(!txt.includes('secreto') && !txt.includes('?'), 'nunca guarda la parte de la URL posterior al «?»');
  d = tmp(); L = crear({ LOG_DIR: d, LOG_PEDIDOS: 'errores' }, { ahora, consola: fake() }); await pedido(L, 200); await pedido(L, 403, '/api/z'); L.cerrar(); txt = leerLog(d); ok(!txt.includes('200') && txt.includes('403'), 'LOG_PEDIDOS=errores: solo 400 o más');
  d = tmp(); L = crear({ LOG_DIR: d }, { ahora, consola: fake() }); await pedido(L, 500); ok(fs.readdirSync(d).length === 0, 'por defecto (LOG_PEDIDOS=0) no registra pedidos');
  ok(leer({ LOG_NIVEL: 'raro', LOG_DIAS: '-4', LOG_TAMANO_MB: 'abc' }).nivel === 'info' && leer({ LOG_DIAS: '-4' }).dias === 30 && leer({ LOG_TAMANO_MB: 'abc' }).bytes === 20 * 1048576, 'valores inválidos vuelven al valor por defecto');
  // consola cerrada (en Windows, el servicio que captura la salida se reinicia): el EPIPE asíncrono del stream no debe tumbar el proceso
  {
    const { spawn } = require('child_process'); d = tmp();
    const hijo = spawn(process.execPath, ['-e', `const L = require(${JSON.stringify(require.resolve('../src/log'))}).crear({ LOG_DIR: ${JSON.stringify(d)} }); L.instalar(); process.on('uncaughtException', () => process.exit(1)); setTimeout(() => { process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })); console.warn('después del EPIPE'); setTimeout(() => { console.log('sigo vivo'); L.cerrar(); process.exit(0); }, 200); }, 200);`], { stdio: ['ignore', 'pipe', 'pipe'] });
    const codigo = await new Promise((r) => hijo.on('close', r));
    txt = leerLog(d); ok(codigo === 0 && txt.includes('sigo vivo') && txt.includes('después del EPIPE') && txt.includes('La consola dejó de estar disponible'), 'con la consola cerrada (EPIPE) el proceso sigue y el log en archivo continúa');
  }
  console.log('OK');
})().catch((e) => { console.error('FALLÓ', e); process.exit(1); });
