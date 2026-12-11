// Panel web: sesión en cookie HttpOnly (con el encabezado Pagos-Panel), cambio de suscriptor, cierre,
// límite de intentos de ingreso, campos de credenciales por pasarela y archivos del panel con sus cabeceras de seguridad
const assert = require('assert');
const bcrypt = require('bcryptjs');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const { crearApp } = require('../src/app');
const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
const intentos = require('../src/middleware/intentos');

const PANEL = { 'pagos-panel': '1' };
const cookieDe = (r) => { const c = r.headers.get('set-cookie') || ''; const m = /pagos_sesion=([^;]*)/.exec(c); return { crudo: c, valor: m ? m[1] : null }; };

correr(async () => {
  console.log('Límite de intentos (unidad)');
  let t = 0;
  const lim = intentos.crear({ porUsuario: 3, porIp: 5, ventanaMs: 60000, ahora: () => t });
  for (let i = 0; i < 3; i++) lim.fallo('1.1.1.1', 'Ana');
  ok(lim.espera('1.1.1.1', 'ana') === 60, 'tras 3 fallas el usuario queda bloqueado desde esa dirección (sin distinguir mayúsculas)');
  ok(lim.espera('2.2.2.2', 'ana') === 0, 'desde otra dirección puede intentar');
  t = 30000; ok(lim.espera('1.1.1.1', 'ana') === 30, 'la espera baja con el tiempo');
  t = 60001; ok(lim.espera('1.1.1.1', 'ana') === 0, 'pasada la ventana, puede volver a intentar');
  lim.fallo('3.3.3.3', 'a'); lim.fallo('3.3.3.3', 'b'); lim.fallo('3.3.3.3', 'c'); lim.fallo('3.3.3.3', 'd'); lim.fallo('3.3.3.3', 'e');
  ok(lim.espera('3.3.3.3', 'otro') > 0, 'muchas fallas desde una dirección bloquean a cualquier usuario desde ahí');
  lim.fallo('4.4.4.4', 'x'); lim.fallo('4.4.4.4', 'x'); lim.exito('4.4.4.4', 'x'); lim.fallo('4.4.4.4', 'x'); lim.fallo('4.4.4.4', 'x');
  ok(lim.espera('4.4.4.4', 'x') === 0, 'un ingreso correcto borra las fallas de ese usuario');

  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  const s2 = (await crearSuscriptor(E, tenant, { nombre: 'Otro SRL', usuario: 'beto', clave: 'clave-de-beto-1' })).suscriptor;
  const ope = await E.Usuario.create({ usuario: 'ope', claveHash: await bcrypt.hash('clave-de-ope-1', 4), nombre: 'Operadora' });
  await tenant.run(s1.id, () => E.UsuarioSuscriptor.create({ UsuarioId: ope.id, rol: 'OPERADOR' }));
  await tenant.run(s2.id, () => E.UsuarioSuscriptor.create({ UsuarioId: ope.id, rol: 'ADMIN' }));
  const { pedir, cerrar } = await servidor(crearApp({ intentos: intentos.crear({ porUsuario: 3, porIp: 50 }) }));

  console.log('Sesión del panel en cookie');
  const ing = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' }, encabezados: PANEL });
  const ck = cookieDe(ing);
  ok(ing.status === 201 && !('token' in ing.json) && ing.json.suscriptor.id === s1.id, 'con Pagos-Panel el token no viaja en el cuerpo');
  ok(ck.valor && /HttpOnly/i.test(ck.crudo) && /SameSite=Strict/i.test(ck.crudo) && /Path=\/api\/v1/i.test(ck.crudo), 'va en una cookie HttpOnly, SameSite=Strict, solo para /api/v1');
  ok(!/Secure/i.test(ck.crudo), 'por HTTP local la cookie no lleva Secure');
  const conCookie = { cookie: `pagos_sesion=${ck.valor}` };
  const yo = await pedir('GET', '/yo', { encabezados: { ...PANEL, ...conCookie } });
  ok(yo.status === 200 && yo.json.tipo === 'usuario' && yo.json.rol === 'ADMIN' && yo.json.usuario.usuario === 'ana' && yo.json.suscriptores.length === 1, 'GET /yo con la cookie: usuario, rol y suscriptores');
  esError(await pedir('GET', '/yo', { encabezados: conCookie }), 401, 'sin_credencial', 'sin el encabezado Pagos-Panel la cookie no sirve (protección contra CSRF)');
  const conBearer = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } });
  ok(conBearer.status === 201 && conBearer.json.token && !conBearer.headers.get('set-cookie'), 'sin Pagos-Panel sigue devolviendo el token (integraciones y scripts)');
  const k = await pedir('POST', '/api-keys', { cuerpo: { nombre: 'Web', ambiente: 'prueba' }, encabezados: { ...PANEL, ...conCookie } });
  ok(k.status === 201 && /^op_prueba_/.test(k.json.clave), 'con la cookie el ADMIN crea API keys');
  esError(await pedir('GET', '/yo', { encabezados: { ...PANEL, cookie: `pagos_sesion=${k.json.clave}` } }), 401, 'credencial_invalida', 'una API key en la cookie no abre el panel');
  const segura = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' }, encabezados: { ...PANEL, 'x-forwarded-proto': 'https' } });
  ok(/;\s*Secure/i.test(cookieDe(segura).crudo), 'detrás de HTTPS (proxy) la cookie lleva Secure');

  console.log('Cambio de suscriptor y cierre');
  const v = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'clave-de-ope-1', suscriptorId: s1.id }, encabezados: PANEL });
  const cOpe = { ...PANEL, cookie: `pagos_sesion=${cookieDe(v).valor}` };
  ok((await pedir('GET', '/yo', { encabezados: cOpe })).json.rol === 'OPERADOR', 'en Comercio SA es operadora');
  esError(await pedir('POST', '/sesiones/cambio', { cuerpo: { suscriptorId: 999 }, encabezados: cOpe }), 403, 'sin_acceso_al_suscriptor', 'no puede pasar a un suscriptor ajeno');
  esError(await pedir('POST', '/sesiones/cambio', { cuerpo: {}, encabezados: cOpe }), 400, 'dato_requerido', 'el cambio exige suscriptorId');
  const cam = await pedir('POST', '/sesiones/cambio', { cuerpo: { suscriptorId: s2.id }, encabezados: cOpe });
  ok(cam.status === 200 && cam.json.suscriptor.id === s2.id && cam.json.suscriptor.rol === 'ADMIN' && !('token' in cam.json), 'pasa a Otro SRL sin volver a escribir la clave');
  const yo2 = await pedir('GET', '/yo', { encabezados: { ...PANEL, cookie: `pagos_sesion=${cookieDe(cam).valor}` } });
  ok(yo2.json.suscriptor.id === s2.id && yo2.json.rol === 'ADMIN', 'la cookie nueva opera en el otro suscriptor con su rol');
  const conK = await pedir('POST', '/sesiones/cambio', { cuerpo: { suscriptorId: s1.id }, token: k.json.clave });
  esError(conK, 403, 'solo_panel', 'una API key no puede cambiar de suscriptor');
  const fin = await pedir('DELETE', '/sesiones', { encabezados: cOpe });
  ok(fin.status === 200 && /pagos_sesion=;/.test(fin.headers.get('set-cookie')) && /Max-Age=0/i.test(fin.headers.get('set-cookie')), 'cerrar sesión borra la cookie');

  console.log('Límite de intentos de ingreso');
  for (let i = 0; i < 3; i++) esError(await pedir('POST', '/sesiones', { cuerpo: { usuario: 'beto', clave: 'mal' } }), 401, 'usuario_o_clave_incorrectos', `intento fallido ${i + 1}`);
  const bloq = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'beto', clave: 'clave-de-beto-1' } });
  esError(bloq, 429, 'demasiados_intentos', 'al cuarto intento queda bloqueado, aun con la clave correcta');
  ok(Number(bloq.headers.get('retry-after')) > 0, 'e indica cuánto esperar en Retry-After');
  ok((await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).status === 201, 'otro usuario desde la misma dirección sigue entrando');

  console.log('Campos de credenciales por pasarela');
  const pas = await pedir('GET', '/pasarelas', { token: conBearer.json.token });
  const mp = pas.json.datos.find((p) => p.id === 'mercadopago');
  ok(mp && Array.isArray(mp.campos) && mp.campos.map((c) => c.campo).join() === 'accessToken,publicKey,secretoWebhook', 'GET /pasarelas informa los campos a cargar, sin los internos');
  const at = mp.campos[0];
  ok(at.etiqueta === 'Access Token' && at.obligatorio && at.secreto && at.ayuda && !('formato' in at), 'cada campo con etiqueta, obligatoriedad, si es secreto y una ayuda');

  await cerrar();

  console.log('Archivos del panel');
  const app = crearApp();
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const raiz = `http://127.0.0.1:${srv.address().port}`;
  const ir = (ruta) => fetch(raiz + ruta, { redirect: 'manual' });
  const r0 = await ir('/'); ok(r0.status === 302 && r0.headers.get('location') === '/panel/', 'la raíz lleva al panel');
  const r1 = await ir('/panel'); ok(r1.status >= 300 && r1.status < 400 && /\/panel\/$/.test(r1.headers.get('location')), '/panel redirige a /panel/ (rutas relativas)');
  const r2 = await ir('/panel/'); const html = await r2.text();
  ok(r2.status === 200 && /<html lang="es">/.test(html) && /src="app.js"/.test(html), '/panel/ sirve el panel');
  const csp = r2.headers.get('content-security-policy') || '';
  ok(/script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp) && !/unsafe-inline/.test(csp), 'con CSP: solo scripts propios, sin código en línea, no se puede incrustar');
  ok(r2.headers.get('x-content-type-options') === 'nosniff' && r2.headers.get('referrer-policy') === 'no-referrer', 'y las demás cabeceras de seguridad');
  ok(!/<script>|style="|\son[a-z]+="/i.test(html), 'el HTML no tiene scripts, estilos ni manejadores en línea (los bloquearía la CSP)');
  const js = await ir('/panel/app.js'); ok(js.status === 200 && /javascript/.test(js.headers.get('content-type')), 'app.js se sirve como JavaScript');
  const src = await js.text();
  ok(/'Pagos-Panel': '1'/.test(src) && /credentials: 'same-origin'/.test(src), 'el panel manda Pagos-Panel y usa la cookie del mismo origen');
  ok(!/\.innerHTML\s*=|localStorage\.setItem\('token/.test(src), 'el panel no usa innerHTML ni guarda el token en el navegador');
  ok((await ir('/panel/no-existe.js')).status === 404, 'archivo inexistente: 404');
  await new Promise((r) => srv.close(r));
});
