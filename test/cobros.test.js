// Servicio de cobros de punta a punta (HTTP real, base en memoria, pasarela simulada): alta con idempotencia, operaciones,
// registro de eventos, cobros inciertos, webhooks entrantes, webhooks salientes firmados y conciliación
const crypto = require('crypto');
const { conBase, servidor, ok, esError, correr } = require('./ayuda');
const E = conBase();
const tenant = require('../src/tenant');
const registro = require('../src/pasarelas/registro');
const { ErrorPasarela } = require('../src/pasarelas/errores');
const apikeys = require('../src/seguridad/apikeys');
const { crear: crearSuscriptor } = require('../src/crear-suscriptor');
const { crearApp } = require('../src/app');
const C = require('../src/credenciales');
const cobros = require('../src/cobros');
const salientes = require('../src/webhooks-salientes');

// ---- pasarela simulada: guarda los pagos en memoria; cada prueba ajusta su comportamiento ----
const pagos = new Map(); // idExterno -> CobroPasarela
const llamadas = [];
let falla = null; // { metodo, error } para la próxima llamada a ese método
const errP = (codigo, mensaje) => new ErrorPasarela({ codigo, mensaje, pasarela: 'simulada' });
const fallar = (metodo) => { if (falla && falla.metodo === metodo) { const e = falla.error; falla = null; throw e; } };
let n = 0;
const nuevoPago = (o) => { const p = { idExterno: `P${++n}`, estadoOriginal: 'x', importeReintegrado: 0, fechaCreacion: new Date().toISOString(), crudo: { token: 'secreto' }, ...o }; pagos.set(p.idExterno, p); return p; };
const SIM = {
  id: 'simulada', nombre: 'Simulada',
  capacidades: () => ({ modos: ['checkout', 'token'], captura: { diferida: true, parcial: true }, reintegro: { total: true, parcial: true, multiplesParciales: true }, cancelacion: true, monedas: ['ARS'], requierePagador: [], dispositivos: { gestion: false } }),
  camposCredenciales: () => [{ campo: 'accessToken', obligatorio: true, secreto: true }],
  validarCredenciales: (d) => ({ valido: !!d.accessToken, errores: d.accessToken ? [] : [{ campo: 'accessToken', mensaje: 'Falta el token.' }] }),
  probarCredenciales: async () => ({ ok: true, cuenta: { idCuenta: '1', nombre: 'x' } }),
  crearCobro: async (cred, p) => {
    llamadas.push(['crearCobro', p]); fallar('crearCobro');
    if (p.modo === 'checkout') return { idCheckout: `PREF-${p.idCobro.slice(0, 8)}`, urlPago: `https://pagar.test/${p.idCobro}`, crudo: {} };
    const c = nuevoPago({ referencia: p.idCobro, estado: p.captura === 'diferida' ? 'autorizado' : 'aprobado', importe: p.importe, importeCapturado: p.captura === 'diferida' ? 0 : p.importe, medioPago: { tipo: 'credito', marca: 'visa', ultimos4: '4242' } });
    return { idExterno: c.idExterno, cobro: { ...c }, crudo: { tarjeta: '4111111111111111' } };
  },
  consultarCobro: async (cred, id) => { llamadas.push(['consultarCobro', id]); fallar('consultarCobro'); const p = pagos.get(id); if (!p) throw errP('cobro_no_encontrado', 'No existe.'); return { ...p }; },
  buscarPorReferencia: async (cred, ref) => { llamadas.push(['buscarPorReferencia', ref]); fallar('buscarPorReferencia'); return [...pagos.values()].filter((p) => p.referencia === ref).map((p) => ({ ...p })); },
  capturar: async (cred, id, { importe, claveIdempotencia }) => { llamadas.push(['capturar', id, claveIdempotencia]); fallar('capturar'); const p = pagos.get(id); Object.assign(p, { estado: 'aprobado', importeCapturado: importe ?? p.importe }); return { ...p }; },
  cancelar: async (cred, id) => { llamadas.push(['cancelar', id]); fallar('cancelar'); const p = pagos.get(id); p.estado = 'cancelado'; return { ...p }; },
  reintegrar: async (cred, id, { importe, claveIdempotencia }) => {
    llamadas.push(['reintegrar', id, claveIdempotencia]); fallar('reintegrar');
    const p = pagos.get(id), monto = importe ?? (p.importe - p.importeReintegrado);
    p.importeReintegrado = Math.round((p.importeReintegrado + monto) * 100) / 100;
    p.estado = p.importeReintegrado >= p.importe ? 'reintegrado' : 'reintegro_parcial';
    return { idReintegro: `R${++n}`, importe: monto, cobro: { ...p }, crudo: {} };
  },
  validarWebhook: (cred, req) => ({ valido: req.headers['x-firma'] === 'buena' }),
  normalizarWebhook: ({ body }) => (body && body.pago ? { tipoRecurso: 'pago', idExterno: body.pago } : null),
};

correr(async () => {
  const s1 = (await crearSuscriptor(E, tenant, { nombre: 'Comercio SA', usuario: 'ana', clave: 'clave-de-ana-1' })).suscriptor;
  const s2 = (await crearSuscriptor(E, tenant, { nombre: 'Otro SRL', usuario: 'beto', clave: 'clave-de-beto-1' })).suscriptor;
  const app = crearApp();
  registro.limpiar(); registro.registrar(SIM);
  const clave = async (s, ambiente) => { const g = apikeys.generar(ambiente); await tenant.run(s.id, () => E.ApiKey.create({ nombre: 'k', ambiente, prefijo: g.prefijo, hash: g.hash })); return g.clave; };
  const k1 = await clave(s1, 'prueba'), k1prod = await clave(s1, 'produccion'), k2 = await clave(s2, 'prueba');
  const cred = await tenant.run(s1.id, () => C.guardar('simulada', 'prueba', { accessToken: 'tok-123456' }));
  await tenant.run(s2.id, () => C.guardar('simulada', 'prueba', { accessToken: 'tok-otro-1' }));
  const enviados = [];
  let respuestaDestino = 200;
  salientes.usarHttp(async (url, o) => { enviados.push({ url, ...o }); if (respuestaDestino instanceof Error) throw respuestaDestino; return { status: respuestaDestino }; });
  const { pedir, cerrar } = await servidor(app);
  const post = (ruta, cuerpo, k = k1, idem = crypto.randomUUID()) => pedir('POST', ruta, { token: k, cuerpo, encabezados: idem ? { 'idempotency-key': idem } : {} });
  const espera = () => new Promise((r) => setTimeout(r, 30));

  console.log('Destino de webhooks salientes');
  esError(await post('/webhooks/destinos', { url: 'http://cliente.test/wh' }), 400, 'url_invalida', 'solo https');
  esError(await post('/webhooks/destinos', { url: 'https://127.0.0.1/wh' }), 400, 'url_invalida', 'no acepta direcciones locales o privadas');
  esError(await post('/webhooks/destinos', { url: 'https://cliente.test/wh', eventos: ['cobro.volado'] }), 400, 'dato_invalido', 'evento desconocido');
  const dest = await post('/webhooks/destinos', { url: 'https://cliente.test/wh', eventos: ['*'] });
  ok(dest.status === 201 && /^whsec_/.test(dest.json.secreto) && dest.json.ambiente === 'prueba', 'crea el destino en el ambiente de la API key y muestra el secreto una vez');
  const secreto = dest.json.secreto;
  const ld = await pedir('GET', '/webhooks/destinos', { token: k1 }); ok(ld.json.datos.length === 1 && !ld.texto.includes(secreto), 'el listado no muestra el secreto');
  ok(!JSON.stringify(E.DestinoWebhook.filas).includes(secreto), 'el secreto se guarda cifrado');

  console.log('Alta de un cobro (link de pago)');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 100 }, k1, null), 400, 'falta_idempotency_key', 'sin Idempotency-Key: 400');
  esError(await post('/cobros', { pasarela: 'simulada', importe: '100' }), 400, 'importe_invalido', 'importe en texto: 400');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 10.005 }), 400, 'importe_invalido', 'más de 2 decimales: 400');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 10, modo: 'qr' }), 422, 'operacion_no_soportada', 'modo que la pasarela no tiene: 422');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 10, numeroTarjeta: '4111111111111111' }), 400, 'dato_invalido', 'rechaza datos de tarjeta');
  esError(await post('/cobros', { pasarela: 'nada', importe: 10 }), 400, 'pasarela_desconocida', 'pasarela desconocida');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 10 }, k1prod), 404, 'credenciales_inexistentes', 'sin credenciales en ese ambiente: 404 que dice cómo cargarlas');
  const idem = crypto.randomUUID();
  const c1 = await post('/cobros', { pasarela: 'simulada', importe: 1500.5, descripcion: 'Pedido 1', referencia: 'PED-1', metadatos: { pedido: 1 } }, k1, idem);
  ok(c1.status === 201 && c1.json.estado === 'pendiente' && c1.json.urlPago.endsWith(c1.json.id) && c1.json.version === 1 && c1.json.importe === 1500.5 && c1.json.ambiente === 'prueba', 'crea el cobro y devuelve el link de pago');
  const p1 = llamadas.find((l) => l[0] === 'crearCobro')[1];
  ok(p1.idCobro === c1.json.id && p1.claveIdempotencia !== idem && /^[0-9a-f-]{36}$/.test(p1.claveIdempotencia) && p1.urlWebhook === cred.urlWebhook, 'a la pasarela va el id como referencia, una clave derivada (no la del suscriptor) y la URL de webhook');
  await espera();
  const rep = await post('/cobros', { pasarela: 'simulada', importe: 1500.5, descripcion: 'Pedido 1', referencia: 'PED-1', metadatos: { pedido: 1 } }, k1, idem);
  ok(rep.texto === c1.texto && rep.headers.get('idempotency-replayed') === 'true' && llamadas.filter((l) => l[0] === 'crearCobro').length === 1, 'repetir con la misma clave devuelve lo mismo sin volver a llamar a la pasarela');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 5, referencia: 'PED-1' }), 409, 'referencia_duplicada', 'referencia repetida: 409');
  const ev1 = await pedir('GET', `/cobros/${c1.json.id}/eventos`, { token: k1 });
  ok(ev1.json.datos.length === 1 && ev1.json.datos[0].tipo === 'cobro.creado' && ev1.json.datos[0].secuencia === 1 && ev1.json.datos[0].actor.startsWith('apikey:'), 'queda el evento cobro.creado con su actor');

  console.log('Aislamiento');
  esError(await pedir('GET', `/cobros/${c1.json.id}`, { token: k2 }), 404, 'cobro_inexistente', 'otro suscriptor recibe 404');
  esError(await pedir('GET', `/cobros/${c1.json.id}`, { token: k1prod }), 404, 'cobro_inexistente', 'una API key de otro ambiente no lo ve');
  esError(await post(`/cobros/${c1.json.id}/cancelacion`, {}, k2), 404, 'cobro_inexistente', 'ni lo puede operar');
  esError(await pedir('GET', '/cobros/no-es-un-id', { token: k1 }), 404, 'cobro_inexistente', 'id con otra forma: 404');

  console.log('Webhook entrante → consulta → evento → webhook saliente');
  await espera();
  const token = cred.urlWebhook.split('/').pop();
  const pago = nuevoPago({ referencia: c1.json.id, estado: 'aprobado', importe: 1500.5, importeCapturado: 1500.5, medioPago: { tipo: 'debito', marca: 'maestro', ultimos4: '1111' } });
  esError(await pedir('POST', `/webhooks/simulada/${token}`, { cuerpo: { pago: pago.idExterno }, encabezados: { 'x-firma': 'mala' } }), 401, 'firma_invalida', 'firma inválida: 401 y no se procesa');
  const enviadosAntes = enviados.length;
  const wh = await pedir('POST', `/webhooks/simulada/${token}`, { cuerpo: { pago: pago.idExterno }, encabezados: { 'x-firma': 'buena', authorization: 'Basic xyz' } });
  ok(wh.status === 200, 'aviso válido: 200');
  await espera();
  const v1 = await pedir('GET', `/cobros/${c1.json.id}`, { token: k1 });
  ok(v1.json.estado === 'aprobado' && v1.json.idExterno === pago.idExterno && v1.json.version === 2 && v1.json.medioPago.ultimos4 === '1111', 'el cobro pasa a aprobado con el estado que dio la consulta');
  const w = E.WebhookEntrante.filas.find((x) => x.estado === 'procesado');
  ok(w && w.SuscriptorId === s1.id && !w.encabezados.includes('Basic xyz'), 'el aviso queda guardado, procesado, sin el encabezado de autorización');
  const ev2 = (await pedir('GET', `/cobros/${c1.json.id}/eventos`, { token: k1 })).json.datos;
  ok(ev2[1].tipo === 'cobro.aprobado' && ev2[1].origen === 'webhook' && ev2[1].estadoAnterior === 'pendiente' && !ev2[1].transicionAtipica, 'evento cobro.aprobado con origen webhook');
  ok(!JSON.stringify(ev2).includes('"secreto"') || !JSON.stringify(E.EventoCobro.filas).includes('secreto"'), 'los datos de la pasarela se guardan saneados');
  await pedir('POST', `/webhooks/simulada/${token}`, { cuerpo: { pago: pago.idExterno }, encabezados: { 'x-firma': 'buena' } });
  await espera();
  ok(E.WebhookEntrante.filas.filter((x) => x.estado !== 'descartado').length === 1 && (await pedir('GET', `/cobros/${c1.json.id}`, { token: k1 })).json.version === 2, 'un aviso repetido no se procesa otra vez');
  const salen = enviados.slice(enviadosAntes);
  const aprob = salen.find((x) => JSON.parse(x.body).tipo === 'cobro.aprobado');
  ok(aprob && aprob.url === 'https://cliente.test/wh', 'se envía el webhook cobro.aprobado al destino');
  const [, t, v] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(aprob.headers['pagos-firma']) || [];
  ok(v === crypto.createHmac('sha256', secreto).update(`${t}.${aprob.body}`).digest('hex'), 'firmado: HMAC-SHA256 del secreto sobre «t.cuerpo»');
  const cuerpoWh = JSON.parse(aprob.body);
  ok(cuerpoWh.cobro.id === c1.json.id && cuerpoWh.cobro.version === 2 && cuerpoWh.id === aprob.headers['pagos-evento-id'], 'lleva el cobro completo con su versión y el id del evento');
  ok(E.EntregaWebhook.filas.every((e) => e.estado === 'entregada'), 'las entregas quedan entregadas');

  console.log('Tarjeta: aprobado al crear, reintegros parciales y total');
  const c2 = await post('/cobros', { pasarela: 'simulada', importe: 1000, modo: 'token', token: 'tok_tarjeta', pagador: { email: 'a@b.c' } });
  ok(c2.status === 201 && c2.json.estado === 'aprobado' && c2.json.version === 2, 'modo token: queda aprobado con su evento');
  ok(!JSON.stringify(E.EventoCobro.filas).includes('4111111111111111'), 'ningún número de tarjeta en el registro de eventos');
  esError(await post(`/cobros/${c2.json.id}/cancelacion`, {}), 409, 'estado_no_permite_operacion', 'cancelar algo aprobado: 409 (se reintegra)');
  esError(await post(`/cobros/${c2.json.id}/reintegros`, { importe: 2000 }), 400, 'importe_invalido', 'reintegrar más de lo cobrado: 400');
  const kr = crypto.randomUUID();
  const r1 = await post(`/cobros/${c2.json.id}/reintegros`, { importe: 300 }, k1, kr);
  ok(r1.status === 200 && r1.json.estado === 'reintegro_parcial' && r1.json.importeReintegrado === 300, 'reintegro parcial');
  await espera();
  const r1b = await post(`/cobros/${c2.json.id}/reintegros`, { importe: 300 }, k1, kr);
  ok(r1b.headers.get('idempotency-replayed') === 'true' && llamadas.filter((l) => l[0] === 'reintegrar').length === 1, 'repetir el reintegro con la misma clave no devuelve dos veces');
  esError(await post(`/cobros/${c2.json.id}/reintegros`, { importe: 800 }), 400, 'importe_invalido', 'no se puede devolver más de lo que queda');
  const r2 = await post(`/cobros/${c2.json.id}/reintegros`, {});
  ok(r2.json.estado === 'reintegrado' && r2.json.importeReintegrado === 1000, 'sin importe: devuelve el resto');
  const ev3 = (await pedir('GET', `/cobros/${c2.json.id}/eventos`, { token: k1 })).json.datos;
  ok(ev3.map((e) => e.tipo).join() === 'cobro.creado,cobro.aprobado,operacion.solicitada,cobro.reintegro_parcial,operacion.solicitada,cobro.reintegrado'
    && ev3.every((e, i) => e.secuencia === i + 1) && ev3[3].importe === 300 && ev3[5].importe === 700, 'el historial tiene cada paso, en secuencia, con los importes');

  console.log('Autorizar y capturar');
  const c3 = await post('/cobros', { pasarela: 'simulada', importe: 500, modo: 'token', captura: 'diferida', token: 't' });
  ok(c3.json.estado === 'autorizado', 'captura diferida: autorizado');
  esError(await post(`/cobros/${c3.json.id}/captura`, { importe: 600 }), 400, 'importe_invalido', 'capturar más de lo autorizado: 400');
  const cap = await post(`/cobros/${c3.json.id}/captura`, { importe: 450 });
  ok(cap.json.estado === 'aprobado' && cap.json.importeCapturado === 450, 'captura parcial');
  const rmax = await post(`/cobros/${c3.json.id}/reintegros`, { importe: 460 }); esError(rmax, 400, 'importe_invalido', 'el reintegro se limita a lo capturado');

  console.log('Error de la pasarela');
  falla = { metodo: 'crearCobro', error: errP('dato_invalido', 'Falta el email del pagador.') };
  const antes = E.Cobro.filas.length;
  const e1 = await post('/cobros', { pasarela: 'simulada', importe: 10, modo: 'token', token: 't' });
  esError(e1, 400, 'dato_invalido', 'un rechazo de la pasarela vuelve con el formato único'); ok(e1.json.error.pasarela === 'simulada' && E.Cobro.filas.length === antes, 'y no deja un cobro a medias');
  falla = { metodo: 'reintegrar', error: errP('estado_no_permite_operacion', 'No se puede reintegrar hoy.') };
  esError(await post(`/cobros/${c3.json.id}/reintegros`, { importe: 10 }), 409, 'estado_no_permite_operacion', 'operación rechazada por la pasarela');
  const ev4 = (await pedir('GET', `/cobros/${c3.json.id}/eventos`, { token: k1 })).json.datos;
  ok(ev4[ev4.length - 1].tipo === 'operacion.fallida' && ev4[ev4.length - 1].datosPasarela.codigo === 'estado_no_permite_operacion', 'queda el evento operacion.fallida con el motivo');

  console.log('Pasarela sin respuesta: cobro incierto');
  falla = { metodo: 'crearCobro', error: errP('pasarela_tiempo_agotado', 'Sin respuesta.') };
  const ki = crypto.randomUUID();
  const inc = await post('/cobros', { pasarela: 'simulada', importe: 77, modo: 'token', token: 't' }, k1, ki);
  esError(inc, 504, 'pasarela_tiempo_agotado', 'tiempo agotado: 504');
  ok(inc.json.error.cobro && inc.json.error.cobro.incierto && /Idempotency-Key/.test(inc.json.error.mensaje), 'con el id del cobro incierto y qué hacer');
  const vi = await pedir('GET', `/cobros/${inc.json.error.cobro.id}`, { token: k1 }); ok(vi.json.incierto && vi.json.estado === 'pendiente', 'el cobro queda registrado como incierto');
  await espera();
  const claves = () => llamadas.filter((l) => l[0] === 'crearCobro' && l[1].idCobro === inc.json.error.cobro.id).map((l) => l[1].claveIdempotencia);
  const rin = await post('/cobros', { pasarela: 'simulada', importe: 77, modo: 'token', token: 't' }, k1, ki);
  ok(rin.status === 200 && rin.json.id === inc.json.error.cobro.id && rin.json.estado === 'aprobado' && !rin.json.incierto, 'reintentar con la misma clave resuelve el mismo cobro (no crea otro)');
  ok(llamadas.some((l) => l[0] === 'buscarPorReferencia' && l[1] === rin.json.id) && claves().length === 2 && claves()[0] === claves()[1], 'primero busca por referencia y recién después reintenta el alta con la misma clave derivada');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 78, modo: 'token', token: 't' }, k1, ki), 409, 'idempotencia_conflicto', 'misma clave con otro cobro: 409');

  console.log('Listado');
  const l1 = await pedir('GET', '/cobros?limite=2', { token: k1 });
  ok(l1.json.datos.length === 2 && l1.json.siguiente, 'página con cursor');
  const l2 = await pedir('GET', `/cobros?limite=2&cursor=${l1.json.siguiente}`, { token: k1 });
  const ids = [...l1.json.datos, ...l2.json.datos].map((x) => x.id);
  ok(new Set(ids).size === 4 && l2.json.siguiente === null, 'recorre todos los cobros sin repetir, del más nuevo al más viejo');
  ok((await pedir('GET', '/cobros?estado=reintegrado', { token: k1 })).json.datos.length === 1, 'filtro por estado');
  ok((await pedir('GET', '/cobros?referencia=PED-1', { token: k1 })).json.datos[0].id === c1.json.id, 'búsqueda por tu referencia');
  ok((await pedir('GET', '/cobros', { token: k2 })).json.datos.length === 0, 'otro suscriptor no ve nada');

  console.log('Webhook saliente que falla, reintento y reenvío');
  respuestaDestino = 500;
  const c4 = await post('/cobros', { pasarela: 'simulada', importe: 20 });
  await espera();
  const ent = E.EntregaWebhook.filas.find((e) => e.estado === 'pendiente');
  ok(ent && ent.intentos === 1 && ent.ultimoCodigoHttp === 500 && ent.proximoIntentoEn > new Date(), 'un 500 del destino deja la entrega pendiente con reintento programado');
  respuestaDestino = 200;
  await salientes.entregarPendientes({ ahora: () => new Date(Date.now() + 61e3) });
  ok(ent.estado === 'entregada' && ent.intentos === 2, 'el proceso de tareas la reintenta al vencer la espera');
  const re = await pedir('POST', `/webhooks/entregas/${ent.id}/reenvio`, { token: k1 });
  ok(re.status === 200 && re.json.estado === 'entregada' && JSON.parse(enviados[enviados.length - 1].body).id === String(ent.EventoCobroId), 'reenvío a mano con el mismo id de evento');
  esError(await pedir('POST', `/webhooks/entregas/${ent.id}/reenvio`, { token: k2 }), 404, 'entrega_inexistente', 'otro suscriptor no puede reenviar');
  const le = await pedir('GET', '/webhooks/entregas?estado=entregada', { token: k1 }); ok(le.json.datos.length >= 3, 'listado de entregas');

  console.log('Cancelación de un link sin pago y conciliación');
  const can = await post(`/cobros/${c4.json.id}/cancelacion`, {});
  ok(can.json.estado === 'cancelado' && can.json.detalleOriginal === 'cancelado_en_orquestador', 'link sin pago: se cancela en el orquestador');
  const c5 = await post('/cobros', { pasarela: 'simulada', importe: 33 });
  nuevoPago({ referencia: c5.json.id, estado: 'rechazado', importe: 33, fechaCreacion: '2026-12-10T10:00:00Z' });
  const bueno = nuevoPago({ referencia: c5.json.id, estado: 'aprobado', importe: 33, importeCapturado: 33, fechaCreacion: '2026-12-10T09:00:00Z' });
  const revisados = await cobros.conciliar({ ahora: new Date(Date.now() + 11 * 60e3) });
  const v5 = await pedir('GET', `/cobros/${c5.json.id}`, { token: k1 });
  ok(revisados >= 1 && v5.json.estado === 'aprobado' && v5.json.idExterno === bueno.idExterno, 'la conciliación toma el mejor intento del link (aprobado sobre rechazado)');
  ok((await pedir('GET', `/cobros/${c5.json.id}/eventos`, { token: k1 })).json.datos.pop().origen === 'conciliacion', 'con origen conciliacion');
  const act = await pedir('GET', `/cobros/${c1.json.id}?actualizar=1`, { token: k1 }); ok(act.status === 200 && act.json.version === 2, '?actualizar=1 consulta a la pasarela; sin cambios no hay evento nuevo');

  console.log('Transición atípica');
  pagos.get(pago.idExterno).estado = 'rechazado';
  const at = await pedir('GET', `/cobros/${c1.json.id}?actualizar=1`, { token: k1 });
  const ult = (await pedir('GET', `/cobros/${c1.json.id}/eventos`, { token: k1 })).json.datos.pop();
  ok(at.json.estado === 'rechazado' && ult.transicionAtipica, 'la pasarela manda: se aplica y queda marcada como atípica');

  console.log('Panel');
  const ana = (await pedir('POST', '/sesiones', { cuerpo: { usuario: 'ana', clave: 'clave-de-ana-1' } })).json.token;
  esError(await post('/cobros', { pasarela: 'simulada', importe: 5 }, ana), 400, 'ambiente_invalido', 'desde el panel hay que indicar el ambiente');
  const cp = await post('/cobros', { pasarela: 'simulada', importe: 5, ambiente: 'prueba' }, ana);
  ok(cp.status === 201 && (await pedir('GET', `/cobros/${cp.json.id}/eventos`, { token: ana })).json.datos[0].actor.startsWith('usuario:'), 'el panel crea cobros indicando el ambiente, con su usuario como actor');
  esError(await post('/cobros', { pasarela: 'simulada', importe: 5, ambiente: 'produccion' }), 400, 'ambiente_invalido', 'una API key no opera en otro ambiente');
  const del = await pedir('DELETE', `/webhooks/destinos/${dest.json.id}`, { token: ana }); ok(del.status === 200 && del.json.activo === false, 'desactivar un destino');

  console.log('Webhooks pendientes');
  const wid = (await tenant.sistema(() => E.WebhookEntrante.create({ SuscriptorId: s1.id, CredencialId: E.CredencialPasarela.filas[0].id, pasarela: 'simulada', recibidoEn: new Date(), hashCuerpo: 'h-1', aviso: JSON.stringify({ tipoRecurso: 'pago', idExterno: 'NO-EXISTE' }), estado: 'recibido', intentos: 0, proximoIntentoEn: new Date(0) }))).id;
  await cobros.procesarWebhooksPendientes();
  const wr = E.WebhookEntrante.filas.find((x) => x.id === wid);
  ok(wr.estado === 'recibido' && wr.intentos === 1 && wr.proximoIntentoEn > new Date(), 'si la consulta falla, el aviso queda para reintentar con espera');
  for (let i = 0; i < 4; i++) { wr.proximoIntentoEn = new Date(0); await cobros.procesarWebhooksPendientes(); }
  ok(wr.estado === 'error' && wr.intentos === 5, 'tras los reintentos queda en error (lo retoma la conciliación)');

  await cerrar();
});
