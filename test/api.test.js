// API v1 de punta a punta (HTTP real, base en memoria): sesiones, API keys, aislamiento entre suscriptores, errores con formato único
const bcrypt = require('bcryptjs');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const { crearApp } = require('../src/app');
const { crear: crearSuscriptor } = require('../src/crear-suscriptor');

correr(async () => {
  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  const s2 = (await crearSuscriptor(E, tenant, { nombre: 'Otro SRL', usuario: 'beto', clave: 'clave-de-beto-1' })).suscriptor;
  const operador = await E.Usuario.create({ usuario: 'ope', claveHash: await bcrypt.hash('clave-de-ope-1', 4) });
  await tenant.run(s1.id, () => E.UsuarioSuscriptor.create({ UsuarioId: operador.id, rol: 'OPERADOR' }));
  await tenant.run(s2.id, () => E.UsuarioSuscriptor.create({ UsuarioId: operador.id, rol: 'OPERADOR' }));
  const { pedir, cerrar } = await servidor(crearApp());

  console.log('Públicas y errores');
  const est = await pedir('GET', '/estado'); ok(est.status === 200 && est.json.version === require('../package.json').version, 'GET /estado responde con la versión, sin credencial');
  const oa = await pedir('GET', '/openapi.yaml'); ok(oa.status === 200 && oa.texto.startsWith('openapi: 3'), 'GET /openapi.yaml publica la documentación');
  esError(await pedir('GET', '/no-existe'), 404, 'ruta_inexistente', 'ruta inexistente: 404 con formato único');
  esError(await pedir('POST', '/sesiones', { crudo: '{"usuario":' }), 400, 'json_invalido', 'JSON mal formado: 400 json_invalido');
  esError(await pedir('GET', '/yo'), 401, 'sin_credencial', 'sin credencial: 401 sin_credencial');
  esError(await pedir('GET', '/yo', { token: 'basura' }), 401, 'credencial_invalida', 'JWT inválido: 401');
  esError(await pedir('GET', '/yo', { token: 'op_prueba_noexiste' }), 401, 'credencial_invalida', 'API key inexistente: 401');

  console.log('Sesiones');
  const malas = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'otra' } }); esError(malas, 401, 'usuario_o_clave_incorrectos', 'clave incorrecta: 401');
  const falta = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana' } }); esError(falta, 400, 'dato_requerido', 'falta la clave: 400'); ok(falta.json.error.campo === 'clave', 'el error indica el campo');
  const sAna = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } });
  ok(sAna.status === 201 && sAna.json.token && sAna.json.suscriptor.id === s1.id && sAna.json.suscriptor.rol === 'ADMIN', 'inicio de sesión: token con el único suscriptor del usuario');
  const ana = sAna.json.token;
  const varios = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'clave-de-ope-1' } });
  esError(varios, 409, 'elegir_suscriptor', 'usuario con varios suscriptores: pide elegir'); ok(varios.json.error.opciones.length === 2, 'y devuelve las opciones');
  const sOpe = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'clave-de-ope-1', suscriptorId: s2.id } }); ok(sOpe.status === 201 && sOpe.json.suscriptor.id === s2.id, 'eligiendo suscriptor: token para ese suscriptor');
  esError(await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1', suscriptorId: s2.id } }), 403, 'sin_acceso_al_suscriptor', 'no puede elegir un suscriptor al que no pertenece');
  const yo = await pedir('GET', '/yo', { token: ana }); ok(yo.json.tipo === 'usuario' && yo.json.rol === 'ADMIN' && yo.json.suscriptor.nombre === 'Comercio SA', 'GET /yo con sesión del panel');

  console.log('API keys');
  esError(await pedir('POST', '/api-keys', { token: ana, cuerpo: { nombre: 'Web', ambiente: 'test' } }), 400, 'ambiente_invalido', 'ambiente inválido: 400');
  esError(await pedir('POST', '/api-keys', { token: ana, cuerpo: { ambiente: 'prueba' } }), 400, 'dato_requerido', 'sin nombre: 400');
  const nueva = await pedir('POST', '/api-keys', { token: ana, cuerpo: { nombre: 'Tienda web', ambiente: 'prueba' } });
  ok(nueva.status === 201 && /^op_prueba_/.test(nueva.json.clave) && nueva.json.activa, 'ADMIN crea una API key y recibe la clave completa una vez');
  const clave = nueva.json.clave;
  const guardada = E.ApiKey.filas[0]; ok(guardada.SuscriptorId === s1.id && !JSON.stringify(guardada).includes(clave), 'en la base queda el hash, nunca la clave');
  const lista = await pedir('GET', '/api-keys', { token: ana }); ok(lista.json.datos.length === 1 && !lista.texto.includes(clave) && !('hash' in lista.json.datos[0]), 'el listado no devuelve la clave ni el hash');
  const yoK = await pedir('GET', '/yo', { token: clave }); ok(yoK.status === 200 && yoK.json.tipo === 'apikey' && yoK.json.ambiente === 'prueba' && yoK.json.suscriptor.id === s1.id, 'la API key autentica al suscriptor y su ambiente');
  ok(yoK.headers.get('ratelimit-limit') && yoK.headers.get('ratelimit-remaining'), 'informa el límite de pedidos en los encabezados');
  ok(guardada.ultimoUso, 'se registra el último uso');
  esError(await pedir('GET', '/api-keys', { token: clave }), 403, 'solo_panel', 'una API key no puede administrar API keys');
  esError(await pedir('POST', '/api-keys', { token: sOpe.json.token, cuerpo: { nombre: 'X', ambiente: 'prueba' } }), 403, 'sin_permiso', 'un OPERADOR no puede crear API keys');

  console.log('Aislamiento entre suscriptores');
  const beto = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'beto', clave: 'clave-de-beto-1' } })).json.token;
  const listaBeto = await pedir('GET', '/api-keys', { token: beto }); ok(listaBeto.json.datos.length === 0, 'otro suscriptor no ve las API keys ajenas');
  esError(await pedir('POST', `/api-keys/${guardada.id}/revocar`, { token: beto }), 404, 'api_key_inexistente', 'otro suscriptor recibe 404 al revocar una API key ajena');
  ok(!guardada.revocadaEn, 'y la API key ajena sigue activa');

  console.log('Paginación');
  for (let i = 0; i < 4; i++) await pedir('POST', '/api-keys', { token: ana, cuerpo: { nombre: `K${i}`, ambiente: 'produccion' } });
  const p1 = await pedir('GET', '/api-keys?limite=2', { token: ana }); ok(p1.json.datos.length === 2 && p1.json.siguiente, 'primera página con cursor «siguiente»');
  const p2 = await pedir('GET', `/api-keys?limite=2&cursor=${p1.json.siguiente}`, { token: ana }); ok(p2.json.datos[0].id > p1.json.datos[1].id, 'el cursor sigue donde terminó la página anterior');
  const p3 = await pedir('GET', `/api-keys?limite=2&cursor=${p2.json.siguiente}`, { token: ana }); ok(p3.json.datos.length === 1 && p3.json.siguiente === null, 'última página: siguiente = null');
  const prod = await pedir('GET', '/api-keys?ambiente=produccion', { token: ana }); ok(prod.json.datos.length === 4, 'filtro por ambiente');
  esError(await pedir('GET', '/api-keys?limite=500', { token: ana }), 400, 'limite_invalido', 'límite fuera de rango: 400');
  esError(await pedir('GET', '/api-keys?cursor=xx', { token: ana }), 400, 'cursor_invalido', 'cursor inválido: 400');

  console.log('Revocación y suscriptor deshabilitado');
  const rev = await pedir('POST', `/api-keys/${guardada.id}/revocar`, { token: ana }); ok(rev.status === 200 && rev.json.activa === false && E.ApiKey.filas.includes(guardada), 'revocar no borra: queda inactiva');
  esError(await pedir('GET', '/yo', { token: clave }), 401, 'credencial_invalida', 'una API key revocada deja de autenticar en el acto');
  s1.activo = false;
  esError(await pedir('GET', '/yo', { token: ana }), 403, 'suscriptor_deshabilitado', 'suscriptor deshabilitado: su sesión deja de operar');
  s1.activo = true;
  await cerrar();
});
