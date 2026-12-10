// Credenciales de pasarela por suscriptor (HTTP real, base en memoria, Mercado Pago simulado): cifrado, enmascarado, aislamiento,
// permisos, prueba contra la pasarela, conexión por OAuth y recepción de webhooks con token y firma
const crypto = require('crypto');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const registro = require('../src/pasarelas/registro');
const { descifrar } = require('../src/seguridad/secretos');

// Mercado Pago simulado (el adaptador real, con el HTTP inyectado)
let rutas = {}, llamadas = [];
const responder = (status, json) => ({ ok: status < 400, status, text: async () => JSON.stringify(json), json: async () => json });
const http = async (url, o) => { const u = new URL(url), k = `${o.method} ${u.pathname}`; llamadas.push({ k, headers: o.headers, body: o.body && JSON.parse(o.body) }); const r = rutas[k]; if (!r) throw new Error('no simulada ' + k); return typeof r === 'function' ? r(u, o) : responder(200, r); };
const MP = require('../src/pasarelas/mercadopago')({ http, log: { error() {}, warn() {} }, config: { clientId: 'cid', clientSecret: 'csec', redirectUri: 'https://pagos.test/api/v1/pasarelas/mercadopago/oauth/regreso' } });
registro.limpiar(); registro.registrar(MP);
process.env.URL_PUBLICA = 'https://pagos.test';
const { crearApp } = require('../src/app');
const { alRecibir } = require('../src/routes/webhooks');
const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
const C = require('../src/credenciales');

const TOKEN = 'APP_USR-1234567890123456-121010-abcdefabcdefabcdef-a1b2';
correr(async () => {
  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  await crearSuscriptor(E, tenant, { nombre: 'Otro SRL', usuario: 'beto', clave: 'clave-de-beto-1' });
  const ope = await E.Usuario.create({ usuario: 'ope', claveHash: await require('bcryptjs').hash('clave-de-ope-1', 4), activo: true });
  await tenant.run(s1.id, () => E.UsuarioSuscriptor.create({ UsuarioId: ope.id, rol: 'OPERADOR', activo: true }));
  const { pedir, cerrar } = await servidor(crearApp());
  const sesion = async (usuario, clave) => (await pedir('POST', '/sesiones', { cuerpo: { usuario, clave } })).json.token;
  const ana = await sesion('ana', 'clave-de-ana-1'), beto = await sesion('beto', 'clave-de-beto-1'), oper = await sesion('ope', 'clave-de-ope-1');
  const key = (await pedir('POST', '/api-keys', { token: ana, cuerpo: { nombre: 'Tienda', ambiente: 'prueba' } })).json.clave;
  const RUTA = '/pasarelas/mercadopago/credenciales?ambiente=prueba';

  console.log('Pasarelas');
  const lp = await pedir('GET', '/pasarelas', { token: key });
  ok(lp.status === 200 && lp.json.datos[0].id === 'mercadopago' && lp.json.datos[0].capacidades.captura.diferida && lp.json.datos[0].credenciales.length === 0, 'GET /pasarelas: capacidades y sin credenciales cargadas');
  esError(await pedir('GET', '/pasarelas/pagofacil/credenciales?ambiente=prueba', { token: ana }), 400, 'pasarela_desconocida', 'pasarela desconocida');
  esError(await pedir('GET', '/pasarelas/mercadopago/credenciales', { token: ana }), 400, 'ambiente_invalido', 'desde el panel hay que indicar el ambiente');
  esError(await pedir('GET', RUTA, { token: ana }), 404, 'credenciales_inexistentes', 'sin credenciales: 404 que dice cómo cargarlas');

  console.log('Carga');
  esError(await pedir('PUT', RUTA, { token: key, cuerpo: { accessToken: TOKEN } }), 403, 'solo_panel', 'con API key no se cargan credenciales');
  esError(await pedir('PUT', RUTA, { token: oper, cuerpo: { accessToken: TOKEN } }), 403, 'sin_permiso', 'un OPERADOR no carga credenciales');
  const mal = await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: 'cualquiera' } }); esError(mal, 400, 'credenciales_incompletas', 'formato inválido: 400'); ok(mal.json.error.campo === 'accessToken', 'indica el campo');
  esError(await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: TOKEN, cvv: '123' } }), 400, 'dato_invalido', 'rechaza campos que no son de la pasarela');
  esError(await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: TOKEN, refreshToken: 'TG-x' } }), 400, 'dato_invalido', 'el refresh token no se carga a mano');
  const put = await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: TOKEN, publicKey: 'APP_USR-pk-123456789', secretoWebhook: 'secreto-de-webhooks-123' } });
  ok(put.status === 201 && put.json.estado === 'activa' && put.json.origen === 'manual', 'primera carga: 201');
  ok(put.json.campos.accessToken === 'APP_USR-…a1b2' && put.json.pista === 'APP_USR-…a1b2' && put.json.campos.publicKey === 'APP_USR-pk-123456789', 'devuelve el token enmascarado y la public key completa');
  ok(!put.texto.includes(TOKEN) && !put.texto.includes('secreto-de-webhooks-123'), 'ningún secreto completo en la respuesta');
  ok(/^https:\/\/pagos\.test\/api\/v1\/webhooks\/mercadopago\/[\w-]{40,}$/.test(put.json.urlWebhook), 'devuelve la URL de webhook a configurar, con su token');
  const fila = E.CredencialPasarela.filas[0];
  ok(fila.SuscriptorId === s1.id && !fila.datosCifrados.includes('APP_USR') && JSON.parse(descifrar(fila.datosCifrados)).accessToken === TOKEN, 'en la base queda solo cifrado (y se puede descifrar)');
  ok(!JSON.stringify(fila).includes(put.json.urlWebhook.split('/').pop()) || fila.tokenWebhookHash.length === 64, 'el token de webhook se busca por su hash');
  const put2 = await pedir('PUT', RUTA, { token: ana, cuerpo: { publicKey: 'APP_USR-pk-nueva-12345' } });
  ok(put2.status === 200 && JSON.parse(descifrar(fila.datosCifrados)).accessToken === TOKEN && put2.json.campos.publicKey === 'APP_USR-pk-nueva-12345', 'cambiar un dato sin reenviar el token lo conserva');
  ok(put2.json.urlWebhook === put.json.urlWebhook, 'la URL de webhook no cambia al editar');
  const ver = await pedir('GET', RUTA, { token: key }); ok(ver.status === 200 && ver.json.campos.accessToken === 'APP_USR-…a1b2', 'con API key del mismo ambiente se pueden ver (enmascaradas)');
  const sinAmb = await pedir('GET', '/pasarelas/mercadopago/credenciales', { token: key }); ok(sinAmb.status === 200 && sinAmb.json.ambiente === 'prueba', 'con API key el ambiente sale de la clave');

  console.log('Aislamiento');
  esError(await pedir('GET', RUTA, { token: beto }), 404, 'credenciales_inexistentes', 'otro suscriptor no las ve: 404');
  esError(await pedir('DELETE', RUTA, { token: beto }), 404, 'credenciales_inexistentes', 'ni las puede revocar');
  ok((await pedir('GET', '/pasarelas', { token: beto })).json.datos[0].credenciales.length === 0, 'su listado está vacío');
  let fallo = null; try { await C.ver('mercadopago', 'prueba'); } catch (e) { fallo = e; }
  ok(fallo && fallo.codigo === 'sin_suscriptor', 'sin contexto de suscriptor la consulta falla');

  console.log('Prueba contra la pasarela');
  rutas = { 'GET /users/me': { id: 77, nickname: 'TESTUSER77', site_id: 'MLA' } };
  const pr = await pedir('POST', '/pasarelas/mercadopago/prueba?ambiente=prueba', { token: key });
  ok(pr.status === 200 && pr.json.ok && pr.json.cuenta.idCuenta === '77' && pr.json.credencial.cuenta.nombre === 'TESTUSER77' && pr.json.credencial.ultimaPruebaEn, 'prueba OK: guarda la cuenta y la hora');
  ok(llamadas[0].headers.Authorization === `Bearer ${TOKEN}`, 'usa el token descifrado');
  rutas = { 'GET /users/me': () => responder(401, { message: 'invalid access token' }) };
  const pr2 = await pedir('POST', '/pasarelas/mercadopago/prueba?ambiente=prueba', { token: ana });
  esError(pr2, 422, 'credenciales_invalidas', 'token rechazado por la pasarela: 422'); ok(pr2.json.error.pasarela === 'mercadopago' && pr2.json.error.campo === 'accessToken', 'con la pasarela y el campo');
  const tras = await pedir('GET', RUTA, { token: ana }); ok(tras.json.estado === 'invalida' && /rechazó/.test(tras.json.ultimoError), 'la credencial queda marcada inválida, con el motivo');
  rutas = { 'GET /users/me': () => responder(503, {}) };
  esError(await pedir('POST', '/pasarelas/mercadopago/prueba?ambiente=prueba', { token: ana }), 502, 'pasarela_no_disponible', 'pasarela caída: 502');
  ok((await pedir('GET', RUTA, { token: ana })).json.estado === 'invalida', 'un error de red no cambia el estado');
  await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: TOKEN } });
  ok((await pedir('GET', RUTA, { token: ana })).json.estado === 'activa', 'volver a cargar el token la reactiva');

  console.log('Sucursales, cajas y terminales');
  rutas = { 'GET /users/me': { id: 77 }, 'GET /pos': { results: [{ id: 10, name: 'Caja 1', external_id: 'CAJA1', store_id: 5 }], paging: { total: 1 } }, 'POST /pos': { id: 11, name: 'Caja 2', external_id: 'CAJA2', store_id: 5 },
    'GET /terminals/v1/list': { data: { terminals: [{ id: 'PAX__1', operating_mode: 'STANDALONE' }] } }, 'PATCH /terminals/v1/setup': {}, 'GET /users/77/stores/search': { results: [] } };
  const cj = await pedir('GET', '/pasarelas/mercadopago/cajas', { token: key }); ok(cj.status === 200 && cj.json.datos[0].caja === 'CAJA1', 'lista las cajas con la API key');
  ok((await pedir('GET', '/pasarelas/mercadopago/sucursales', { token: key })).json.datos.length === 0, 'lista sucursales');
  esError(await pedir('POST', '/pasarelas/mercadopago/cajas?ambiente=prueba', { token: oper, cuerpo: { nombre: 'Caja 2', caja: 'CAJA2', sucursalId: '5' } }), 403, 'sin_permiso', 'un OPERADOR no crea cajas');
  const nc = await pedir('POST', '/pasarelas/mercadopago/cajas?ambiente=prueba', { token: ana, cuerpo: { nombre: 'Caja 2', caja: 'CAJA2', sucursalId: '5' } }); ok(nc.status === 201 && nc.json.caja === 'CAJA2', 'un ADMIN crea una caja');
  esError(await pedir('POST', '/pasarelas/mercadopago/cajas?ambiente=prueba', { token: ana, cuerpo: { nombre: 'X' } }), 400, 'dato_invalido', 'caja sin datos: 400 con el campo');
  ok((await pedir('GET', '/pasarelas/mercadopago/terminales', { token: key })).json.datos[0].modo === 'autonomo', 'lista terminales');
  const tm = await pedir('PUT', '/pasarelas/mercadopago/terminales/PAX__1?ambiente=prueba', { token: ana, cuerpo: { modo: 'pdv' } }); ok(tm.status === 200 && tm.json.modo === 'pdv', 'pasa una terminal a modo PDV');
  esError(await pedir('GET', '/pasarelas/mercadopago/cajas', { token: beto, encabezados: {} }), 400, 'ambiente_invalido', 'desde el panel pide el ambiente');
  esError(await pedir('GET', '/pasarelas/mercadopago/cajas?ambiente=prueba', { token: beto }), 404, 'credenciales_inexistentes', 'otro suscriptor no usa estas credenciales');

  console.log('Webhooks entrantes');
  const urlWh = put.json.urlWebhook.replace('https://pagos.test/api/v1', ''), avisos = [];
  const quitar = alRecibir(async (x) => avisos.push({ ...x, suscriptor: tenant.suscriptorActual() }));
  const ts = Math.floor(Date.now() / 1000), firma = (id, s = 'secreto-de-webhooks-123') => `ts=${ts},v1=${crypto.createHmac('sha256', s).update(`id:${id};request-id:req-1;ts:${ts};`).digest('hex')}`;
  const cuerpo = { id: 555, type: 'payment', action: 'payment.updated', data: { id: '900' } };
  const w1 = await pedir('POST', `${urlWh}?data.id=900&type=payment`, { cuerpo, encabezados: { 'x-signature': firma('900'), 'x-request-id': 'req-1' } });
  await new Promise((r) => setTimeout(r, 20));
  ok(w1.status === 200 && avisos.length === 1 && avisos[0].aviso.idExterno === '900' && avisos[0].suscriptor === s1.id && avisos[0].ambiente === 'prueba', 'firma válida: 200 y el aviso llega en el contexto del suscriptor');
  esError(await pedir('POST', `${urlWh}?data.id=900&type=payment`, { cuerpo, encabezados: { 'x-signature': firma('900', 'otra'), 'x-request-id': 'req-1' } }), 401, 'firma_invalida', 'firma inválida: 401');
  esError(await pedir('POST', '/webhooks/mercadopago/token-que-no-existe-0000000000000', { cuerpo }), 404, 'webhook_inexistente', 'token inexistente: 404 sin detalle');
  esError(await pedir('POST', `/webhooks/getnet/${urlWh.split('/').pop()}`, { cuerpo }), 404, 'webhook_inexistente', 'token de otra pasarela: 404');
  await new Promise((r) => setTimeout(r, 20)); ok(avisos.length === 1, 'los rechazados no se procesan');
  const mo = await pedir('POST', `${urlWh}?topic=merchant_order&id=1`, { cuerpo: { topic: 'merchant_order' } });
  await new Promise((r) => setTimeout(r, 20)); ok(mo.status === 200 && avisos.length === 1, 'merchant_order (sin firma) se acepta y se descarta');
  quitar();

  console.log('OAuth');
  esError(await pedir('POST', '/pasarelas/mercadopago/oauth?ambiente=produccion', { token: key }), 403, 'solo_panel', 'con API key no se conecta');
  const ini = await pedir('POST', '/pasarelas/mercadopago/oauth?ambiente=produccion', { token: ana });
  const url = new URL(ini.json.url), state = url.searchParams.get('state');
  ok(ini.status === 200 && url.hostname === 'auth.mercadopago.com' && state, 'devuelve la URL de autorización con el state firmado');
  rutas = { 'POST /oauth/token': { access_token: 'APP_USR-oauth-9999999999-zz99', refresh_token: 'TG-refresh', public_key: 'APP_USR-pk-oauth-1', user_id: 4242, expires_in: 15552000, live_mode: true }, 'GET /users/me': { id: 4242, nickname: 'COMERCIO' } };
  const html = { encabezados: { accept: 'text/html' } };
  const reg = await pedir('GET', `/pasarelas/mercadopago/oauth/regreso?code=COD&state=${encodeURIComponent(state)}`, html);
  ok(reg.status === 200 && /conectada/.test(reg.texto), 'el regreso guarda la conexión y lo informa');
  const vo = await pedir('GET', '/pasarelas/mercadopago/credenciales?ambiente=produccion', { token: ana });
  ok(vo.json.origen === 'oauth' && vo.json.cuenta.idCuenta === '4242' && vo.json.campos.accessToken === 'APP_USR-…zz99' && !('refreshToken' in vo.json.campos), 'credencial por OAuth: enmascarada, sin mostrar el refresh token');
  ok(E.CredencialPasarela.filas.find((f) => f.ambiente === 'produccion').SuscriptorId === s1.id, 'quedó en el suscriptor del state');
  const falsificado = state.split('.')[0] + '.firma-falsa';
  const rf = await pedir('GET', `/pasarelas/mercadopago/oauth/regreso?code=COD&state=${falsificado}`, html);
  esError(await pedir('GET', `/pasarelas/mercadopago/oauth/regreso?code=COD&state=${falsificado}`), 400, 'oauth_invalido', 'sin navegador responde JSON con el formato único'); ok(rf.status === 400 && /no es válida/.test(rf.texto), 'state alterado: rechazado');
  const { firmarState } = C._state, viejo = firmarState({ s: s1.id, p: 'mercadopago', a: 'prueba' });
  const realNow = Date.now; Date.now = () => realNow() + 16 * 60e3;
  const rv = await pedir('GET', `/pasarelas/mercadopago/oauth/regreso?code=COD&state=${encodeURIComponent(viejo)}`, html); Date.now = realNow;
  ok(rv.status === 400 && /venció/.test(rv.texto), 'state vencido: rechazado');
  ok((await pedir('GET', '/pasarelas/mercadopago/oauth/regreso?error=access_denied', html)).status === 400, 'si el comercio cancela, lo dice');

  console.log('Renovación del token de OAuth');
  const fo = E.CredencialPasarela.filas.find((f) => f.ambiente === 'produccion'), d = JSON.parse(descifrar(fo.datosCifrados));
  d.venceEn = new Date(Date.now() + 3 * 864e5).toISOString(); fo.datosCifrados = require('../src/seguridad/secretos').cifrar(JSON.stringify(d));
  llamadas = []; rutas = { 'POST /oauth/token': { access_token: 'APP_USR-renovado-1111111111-rr11', refresh_token: 'TG-2', expires_in: 15552000 }, 'GET /users/me': { id: 4242, nickname: 'COMERCIO' } };
  await pedir('POST', '/pasarelas/mercadopago/prueba?ambiente=produccion', { token: ana });
  ok(llamadas[0].k === 'POST /oauth/token' && llamadas[0].body.grant_type === 'refresh_token' && llamadas[1].headers.Authorization === 'Bearer APP_USR-renovado-1111111111-rr11', 'a menos de 10 días del vencimiento renueva antes de llamar');
  ok(JSON.parse(descifrar(fo.datosCifrados)).refreshToken === 'TG-2', 'y guarda los tokens nuevos, cifrados');

  console.log('Revocación');
  esError(await pedir('DELETE', RUTA, { token: oper }), 403, 'sin_permiso', 'un OPERADOR no revoca');
  const rev = await pedir('DELETE', RUTA, { token: ana }); ok(rev.status === 200 && rev.json.estado === 'revocada', 'revoca');
  ok(E.CredencialPasarela.filas.find((f) => f.ambiente === 'prueba').datosCifrados === null, 'borra los datos cifrados');
  esError(await pedir('POST', `${urlWh}?data.id=900&type=payment`, { cuerpo, encabezados: { 'x-signature': firma('900'), 'x-request-id': 'req-1' } }), 404, 'webhook_inexistente', 'la URL de webhook vieja deja de servir');
  esError(await pedir('GET', RUTA, { token: ana }), 404, 'credenciales_inexistentes', 'ya no se ve');
  const otra = await pedir('PUT', RUTA, { token: ana, cuerpo: { accessToken: TOKEN } }); ok(otra.status === 201 && otra.json.urlWebhook !== put.json.urlWebhook, 'se puede volver a cargar, con una URL de webhook nueva');
  await cerrar();
});
