// Plataforma (alta y habilitación de suscriptores), equipo, mi suscripción, cambio de clave y sesión del superadministrador
const bcrypt = require('bcryptjs');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const { crearApp } = require('../src/app');
const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
const { crear: crearSuperadmin } = require('../src/crear-superadmin');
const { cuit } = require('../src/suscriptores');
const intentos = require('../src/middleware/intentos');

const PANEL = { 'pagos-panel': '1' };
const cookie = (r) => { const m = /pagos_sesion=([^;]*)/.exec(r.headers.get('set-cookie') || ''); return { ...PANEL, cookie: `pagos_sesion=${m && m[1]}` }; };

correr(async () => {
  console.log('CUIT');
  ok(cuit('30-71234567-1') === '30-71234567-1' && cuit('30712345671') === '30-71234567-1', 'acepta un CUIT válido con o sin guiones y lo normaliza');
  ok(cuit('') === null && cuit(undefined) === undefined, 'vacío = sin CUIT');
  for (const malo of ['30-71234567-2', '3071234567', 'abc']) { let e; try { cuit(malo); } catch (x) { e = x; } ok(e && e.codigo === 'cuit_invalido', `rechaza «${malo}»`); }

  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  const { usuario: sa } = await crearSuperadmin(E, tenant, { usuario: 'plataforma', clave: 'clave-de-plataforma-1' });
  ok(sa.esSuperAdmin === true, 'crear-superadmin crea un usuario superadministrador');
  const again = await crearSuperadmin(E, tenant, { usuario: 'plataforma' });
  ok(again.existente && again.usuario.id === sa.id, 'repetirlo con un usuario existente no pide clave ni lo duplica');
  const { pedir, cerrar } = await servidor(crearApp({ intentos: intentos.crear({ porUsuario: 3, porIp: 50 }) }));

  console.log('Sesión de la plataforma');
  const ingSa = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'plataforma', clave: 'clave-de-plataforma-1' }, encabezados: PANEL });
  ok(ingSa.status === 201 && ingSa.json.suscriptor === null && ingSa.json.plataforma === true && ingSa.json.esSuperAdmin, 'un superadministrador sin suscripciones entra a la sesión de la plataforma');
  const cSa = cookie(ingSa);
  const yoSa = await pedir('GET', '/yo', { encabezados: cSa });
  ok(yoSa.status === 200 && yoSa.json.plataforma === true && yoSa.json.suscriptor === null && yoSa.json.rol === null, 'GET /yo informa la sesión de la plataforma');
  esError(await pedir('GET', '/pasarelas', { encabezados: cSa }), 403, 'sesion_de_plataforma', 'la sesión de la plataforma no opera en ninguna suscripción');
  esError(await pedir('GET', '/api-keys', { encabezados: cSa }), 403, 'sesion_de_plataforma', 'ni ve API keys');

  console.log('Plataforma: permisos');
  const ana = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).json.token;
  esError(await pedir('GET', '/plataforma/suscriptores'), 401, 'sin_credencial', 'sin credencial: 401');
  esError(await pedir('GET', '/plataforma/suscriptores', { token: ana }), 403, 'solo_plataforma', 'un ADMIN de suscriptor no entra a la plataforma');
  const k = await pedir('POST', '/api-keys', { token: ana, cuerpo: { nombre: 'Web', ambiente: 'prueba' } });
  esError(await pedir('GET', '/plataforma/suscriptores', { token: k.json.clave }), 403, 'solo_panel', 'con API key tampoco');

  console.log('Plataforma: alta de suscriptor');
  esError(await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { administrador: { usuario: 'x', clave: 'clave-larga-1' } } }), 400, 'dato_requerido', 'sin nombre: 400');
  esError(await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Nuevo', cuit: '30-71234567-2' } }), 400, 'cuit_invalido', 'CUIT con dígito verificador mal: 400');
  const sinClave = await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Nuevo', administrador: { usuario: 'carla' } } });
  esError(sinClave, 400, 'dato_requerido', 'usuario nuevo sin clave inicial: 400');
  ok(sinClave.json.error.campo === 'administrador.clave', 'el error señala el campo anidado');
  esError(await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Nuevo', administrador: { usuario: 'carla', clave: 'corta' } } }), 400, 'clave_corta', 'clave inicial corta: 400');
  esError(await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Nuevo', administrador: { usuario: 'con espacio', clave: 'clave-larga-1' } } }), 400, 'dato_invalido', 'usuario con espacios: 400');
  ok((await E.Suscriptor.findAll()).length === 1, 'un alta rechazada no deja un suscriptor a medias');
  const alta = await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: '  Nuevo SRL ', cuit: '30712345671', administrador: { usuario: 'carla', nombre: 'Carla', clave: 'clave-de-carla-1' } } });
  ok(alta.status === 201 && alta.json.nombre === 'Nuevo SRL' && alta.json.cuit === '30-71234567-1' && alta.json.activo === true, 'crea el suscriptor con el CUIT normalizado');
  ok(alta.json.administrador.usuario === 'carla' && alta.json.administrador.existente === false && alta.json.administradores.length === 1 && !('claveHash' in alta.json.administrador), 'con su primer administrador, sin exponer la clave');
  const s3 = alta.json.id;
  const ingCarla = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'carla', clave: 'clave-de-carla-1' } });
  ok(ingCarla.status === 201 && ingCarla.json.suscriptor.id === s3 && ingCarla.json.suscriptor.rol === 'ADMIN', 'el administrador nuevo entra a su suscripción');
  esError(await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Copia', cuit: '30-71234567-1', administrador: { usuario: 'otra', clave: 'clave-larga-1' } } }), 409, 'cuit_duplicado', 'CUIT repetido: 409');
  const conAna = await pedir('POST', '/plataforma/suscriptores', { encabezados: cSa, cuerpo: { nombre: 'Sucursal de Ana', administrador: { usuario: 'ana', clave: 'se-ignora' } } });
  ok(conAna.status === 201 && conAna.json.administrador.existente === true, 'con un usuario existente lo suma como administrador (la clave se ignora)');
  ok((await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).json.error.codigo === 'elegir_suscriptor', 'y Ana ahora elige entre sus dos suscripciones, con su clave de siempre');

  console.log('Plataforma: listado, edición y habilitación');
  const lista = await pedir('GET', '/plataforma/suscriptores', { encabezados: cSa });
  ok(lista.status === 200 && lista.json.datos.length === 3 && lista.json.datos[0].administradores[0].usuario === 'ana' && lista.json.siguiente === null, 'lista todos los suscriptores con sus administradores');
  ok(!JSON.stringify(lista.json).includes('claveHash'), 'sin datos sensibles');
  const pag = await pedir('GET', '/plataforma/suscriptores?limite=2', { encabezados: cSa });
  ok(pag.json.datos.length === 2 && pag.json.siguiente, 'paginado por cursor');
  esError(await pedir('GET', '/plataforma/suscriptores?activo=quizas', { encabezados: cSa }), 400, 'dato_invalido', 'filtro activo inválido: 400');
  esError(await pedir('GET', '/plataforma/suscriptores/999', { encabezados: cSa }), 404, 'suscriptor_inexistente', 'suscriptor inexistente: 404');
  const ed = await pedir('PATCH', `/plataforma/suscriptores/${s3}`, { encabezados: cSa, cuerpo: { nombre: 'Nuevo SRL (Rosario)', cuit: '' } });
  ok(ed.status === 200 && ed.json.nombre === 'Nuevo SRL (Rosario)' && ed.json.cuit === null, 'edita nombre y quita el CUIT');
  esError(await pedir('PATCH', `/plataforma/suscriptores/${s3}`, { encabezados: cSa, cuerpo: {} }), 400, 'sin_cambios', 'sin cambios: 400');
  const kCarla = (await pedir('POST', '/api-keys', { token: ingCarla.json.token, cuerpo: { nombre: 'Caja', ambiente: 'prueba' } })).json.clave;
  const des = await pedir('POST', `/plataforma/suscriptores/${s3}/deshabilitar`, { encabezados: cSa });
  ok(des.status === 200 && des.json.activo === false, 'deshabilita el suscriptor');
  esError(await pedir('GET', '/yo', { token: kCarla }), 403, 'suscriptor_deshabilitado', 'sus API keys dejan de funcionar en el acto');
  esError(await pedir('GET', '/yo', { token: ingCarla.json.token }), 403, 'suscriptor_deshabilitado', 'y sus sesiones también');
  ok((await pedir('GET', '/plataforma/suscriptores?activo=false', { encabezados: cSa })).json.datos.map((s) => s.id).join() === String(s3), 'el filtro muestra los deshabilitados');
  ok((await pedir('POST', `/plataforma/suscriptores/${s3}/habilitar`, { encabezados: cSa })).json.activo === true, 'se puede volver a habilitar');
  ok((await pedir('GET', '/yo', { token: kCarla })).status === 200, 'y la API key vuelve a funcionar');

  console.log('Superadministrador que también trabaja en una suscripción');
  await tenant.run(s1.id, () => E.UsuarioSuscriptor.create({ UsuarioId: sa.id, rol: 'OPERADOR' }));
  const ingSa2 = await pedir('POST', '/sesiones', { cuerpo: { usuario: 'plataforma', clave: 'clave-de-plataforma-1' }, encabezados: PANEL });
  ok(ingSa2.json.suscriptor.id === s1.id && ingSa2.json.plataforma === false, 'entra a su suscripción');
  const cSa2 = cookie(ingSa2);
  ok((await pedir('GET', '/plataforma/suscriptores', { encabezados: cSa2 })).status === 200, 'y desde ahí también administra la plataforma');
  const aPlat = await pedir('POST', '/sesiones/cambio', { cuerpo: { plataforma: true }, encabezados: cSa2 });
  ok(aPlat.status === 200 && aPlat.json.suscriptor === null && aPlat.json.plataforma, 'puede pasar a la sesión de la plataforma');
  const vuelta = await pedir('POST', '/sesiones/cambio', { cuerpo: { suscriptorId: s1.id }, encabezados: cookie(aPlat) });
  ok(vuelta.status === 200 && vuelta.json.suscriptor.id === s1.id, 'y volver a la suscripción');
  esError(await pedir('POST', '/sesiones/cambio', { cuerpo: { plataforma: true }, token: ana }), 403, 'solo_plataforma', 'quien no es superadministrador no puede pasar a la plataforma');

  console.log('Mi suscripción');
  const anaS1 = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1', suscriptorId: s1.id } })).json.token;
  const mia = await pedir('GET', '/suscriptor', { token: anaS1 });
  ok(mia.status === 200 && mia.json.id === s1.id && mia.json.nombre === 'Comercio SA' && mia.json.activo, 'GET /suscriptor: los datos de la propia suscripción');
  const ope = await E.Usuario.create({ usuario: 'ope', claveHash: await bcrypt.hash('clave-de-ope-1', 4), nombre: 'Operadora' });
  await tenant.run(s1.id, () => E.UsuarioSuscriptor.create({ UsuarioId: ope.id, rol: 'OPERADOR' }));
  const tOpe = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'clave-de-ope-1' } })).json.token;
  esError(await pedir('PATCH', '/suscriptor', { token: tOpe, cuerpo: { nombre: 'X' } }), 403, 'sin_permiso', 'un OPERADOR no cambia los datos');
  await pedir('PATCH', `/plataforma/suscriptores/${s3}`, { encabezados: cSa, cuerpo: { cuit: '30-71234567-1' } });
  esError(await pedir('PATCH', '/suscriptor', { token: anaS1, cuerpo: { cuit: '30-71234567-1' } }), 409, 'cuit_duplicado', 'no puede tomar el CUIT de otra suscripción');
  const cam = await pedir('PATCH', '/suscriptor', { token: anaS1, cuerpo: { nombre: 'Comercio Sociedad Anónima', cuit: '20-12345678-6' } });
  ok(cam.status === 200 && cam.json.nombre === 'Comercio Sociedad Anónima' && cam.json.cuit === '20-12345678-6', 'un ADMIN cambia nombre y CUIT');
  esError(await pedir('GET', '/suscriptor', { token: k.json.clave }), 403, 'solo_panel', 'con API key no');

  console.log('Equipo');
  const eq = await pedir('GET', '/usuarios', { token: anaS1 });
  ok(eq.status === 200 && eq.json.datos.map((u) => u.usuario).sort().join() === 'ana,ope,plataforma', 'lista solo a las personas de esta suscripción');
  ok(eq.json.datos.find((u) => u.usuario === 'ana').vos === true && !JSON.stringify(eq.json).includes('claveHash'), 'marca a quien consulta y no expone claves');
  esError(await pedir('POST', '/usuarios', { token: tOpe, cuerpo: { usuario: 'dani', rol: 'OPERADOR', clave: 'clave-de-dani-1' } }), 403, 'sin_permiso', 'un OPERADOR no suma personas');
  esError(await pedir('POST', '/usuarios', { token: anaS1, cuerpo: { usuario: 'dani', rol: 'JEFE', clave: 'clave-de-dani-1' } }), 400, 'rol_invalido', 'rol inválido: 400');
  const dani = await pedir('POST', '/usuarios', { token: anaS1, cuerpo: { usuario: 'dani', nombre: 'Dani', rol: 'OPERADOR', clave: 'clave-de-dani-1' } });
  ok(dani.status === 201 && dani.json.rol === 'OPERADOR' && dani.json.existente === false && dani.json.activo, 'un ADMIN suma a alguien nuevo');
  ok((await pedir('POST', '/sesiones', { cuerpo: { usuario: 'dani', clave: 'clave-de-dani-1' } })).status === 201, 'y esa persona ya puede entrar');
  esError(await pedir('POST', '/usuarios', { token: anaS1, cuerpo: { usuario: 'dani', rol: 'ADMIN' } }), 409, 'ya_es_del_equipo', 'no se suma dos veces');
  const carlaAca = await pedir('POST', '/usuarios', { token: anaS1, cuerpo: { usuario: 'carla', rol: 'OPERADOR' } });
  ok(carlaAca.status === 201 && carlaAca.json.existente === true, 'suma a una persona que ya tiene usuario en otra suscripción, sin clave');
  esError(await pedir('PATCH', `/usuarios/${eq.json.datos.find((u) => u.vos).id}`, { token: anaS1, cuerpo: { rol: 'OPERADOR' } }), 409, 'sobre_vos_mismo', 'no puede cambiarse el rol a sí misma');
  const tCarla = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'carla', clave: 'clave-de-carla-1', suscriptorId: s3 } })).json.token;
  esError(await pedir('PATCH', `/usuarios/${dani.json.id}`, { token: tCarla, cuerpo: { activo: false } }), 404, 'usuario_inexistente', 'el ADMIN de otra suscripción no ve a esa persona (404)');
  const desD = await pedir('PATCH', `/usuarios/${dani.json.id}`, { token: anaS1, cuerpo: { activo: false } });
  ok(desD.status === 200 && desD.json.activo === false, 'desactiva a una persona');
  esError(await pedir('POST', '/sesiones', { cuerpo: { usuario: 'dani', clave: 'clave-de-dani-1' } }), 403, 'sin_suscriptor', 'y ya no puede entrar');
  const subir = await pedir('PATCH', `/usuarios/${dani.json.id}`, { token: anaS1, cuerpo: { activo: true, rol: 'ADMIN' } });
  ok(subir.json.activo === true && subir.json.rol === 'ADMIN', 'la reactiva como administradora');
  esError(await pedir('PATCH', `/usuarios/${dani.json.id}`, { token: anaS1, cuerpo: { activo: 'no' } }), 400, 'dato_invalido', 'activo no booleano: 400');

  console.log('Cambio de clave');
  esError(await pedir('POST', '/sesiones/clave', { token: tOpe, cuerpo: { claveActual: 'mala', claveNueva: 'una-clave-nueva-1' } }), 400, 'clave_actual_incorrecta', 'con la clave actual equivocada: 400');
  esError(await pedir('POST', '/sesiones/clave', { token: tOpe, cuerpo: { claveActual: 'clave-de-ope-1', claveNueva: 'corta' } }), 400, 'clave_corta', 'clave nueva corta: 400');
  esError(await pedir('POST', '/sesiones/clave', { token: tOpe, cuerpo: { claveActual: 'clave-de-ope-1', claveNueva: 'clave-de-ope-1' } }), 400, 'clave_repetida', 'igual a la actual: 400');
  ok((await pedir('POST', '/sesiones/clave', { token: tOpe, cuerpo: { claveActual: 'clave-de-ope-1', claveNueva: 'una-clave-nueva-1' } })).json.cambiada === true, 'cambia la clave');
  esError(await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'clave-de-ope-1' } }), 401, 'usuario_o_clave_incorrectos', 'la vieja ya no sirve');
  ok((await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ope', clave: 'una-clave-nueva-1' } })).status === 201, 'la nueva sí');
  ok((await pedir('POST', '/sesiones/clave', { encabezados: cSa, cuerpo: { claveActual: 'clave-de-plataforma-1', claveNueva: 'otra-clave-de-plataforma' } })).status === 200, 'la sesión de la plataforma también cambia su clave');
  for (let i = 0; i < 2; i++) await pedir('POST', '/sesiones/clave', { token: anaS1, cuerpo: { claveActual: 'mala', claveNueva: 'una-clave-nueva-1' } });
  await pedir('POST', '/sesiones/clave', { token: anaS1, cuerpo: { claveActual: 'mala', claveNueva: 'una-clave-nueva-1' } });
  esError(await pedir('POST', '/sesiones/clave', { token: anaS1, cuerpo: { claveActual: 'clave-de-ana-1', claveNueva: 'una-clave-nueva-1' } }), 429, 'demasiados_intentos', 'los errores cuentan en el límite de intentos');

  await cerrar();
});
