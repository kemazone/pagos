// Panel del suscriptor (ingreso, pasarelas, API keys, equipo, mi suscripción, mi cuenta) y de la plataforma (suscriptores). Sin framework (docs/ARQUITECTURA.md); norma de interfaz: docs/GUIA-UI.md.
// La sesión vive en una cookie HttpOnly: este código nunca ve el token. Todo pedido lleva «Pagos-Panel: 1».

// ---------- Utilidades de DOM (sin innerHTML: todo texto entra como texto) ----------
function h(etiqueta, atributos = {}, ...hijos) {
  const el = document.createElement(etiqueta);
  for (const [k, v] of Object.entries(atributos || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of hijos.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const $ = (sel) => document.querySelector(sel);
const principal = () => $('#principal');
let contadorIds = 0;
const nuevoId = (base) => `${base}-${++contadorIds}`; // ids únicos por pantalla (GUIA-UI §4)

const fechaHora = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short' });
const fecha = (v) => (v ? fechaHora.format(new Date(v)) : '—');
const NOMBRE_AMBIENTE = { prueba: 'Prueba', produccion: 'Producción' };

// ---------- API ----------
class ErrorPanel extends Error {
  constructor(status, e = {}) { super(e.mensaje || 'No se pudo completar la operación. Reintentá en unos minutos.'); Object.assign(this, { status, codigo: e.codigo, campo: e.campo, opciones: e.opciones }); }
}
async function api(metodo, ruta, cuerpo) {
  let r;
  try {
    r = await fetch(`/api/v1${ruta}`, { method: metodo, credentials: 'same-origin',
      headers: { 'Pagos-Panel': '1', ...(cuerpo !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined });
  } catch { throw new ErrorPanel(0, { codigo: 'sin_conexion', mensaje: 'No hay conexión con el servidor. Revisá tu conexión y reintentá.' }); }
  const json = await r.json().catch(() => null);
  if (r.ok) return json;
  const e = new ErrorPanel(r.status, json && json.error);
  if (r.status === 401 && sesion.yo && ruta !== '/sesiones') { sesion.yo = null; avisar('Tu sesión venció: volvé a ingresar.', true); ir('#/ingreso'); }
  throw e;
}

// ---------- Estado de la sesión ----------
const sesion = {
  yo: null, // GET /yo
  get ambiente() { return localStorage.getItem('ambiente') === 'produccion' ? 'produccion' : 'prueba'; },
  set ambiente(v) { localStorage.setItem('ambiente', v); },
  get esAdmin() { return !!this.yo && this.yo.rol === 'ADMIN'; },
  get esSuperAdmin() { return !!this.yo && !!this.yo.esSuperAdmin; },
  get plataforma() { return !!this.yo && !!this.yo.plataforma; }, // sesión de la plataforma: sin suscripción activa
};

// ---------- Avisos, confirmación, botones ocupados ----------
function avisar(texto, error = false) {
  const a = h('div', { class: `aviso${error ? ' error' : ''}` }, error ? '✕ ' : '✓ ', texto);
  $('#avisos').append(a);
  setTimeout(() => a.remove(), error ? 8000 : 4000);
}
function confirmar({ titulo, texto, boton }) {
  const d = $('#confirmacion');
  $('#confirmacion-titulo').textContent = titulo;
  $('#confirmacion-texto').textContent = texto;
  $('#confirmacion-si').textContent = boton;
  d.returnValue = '';
  d.showModal();
  $('#confirmacion-no').focus();
  return new Promise((r) => d.addEventListener('close', () => r(d.returnValue === 'si'), { once: true }));
}
async function ocupado(boton, texto, fn) {
  const antes = boton.textContent;
  boton.disabled = true; boton.setAttribute('aria-busy', 'true'); boton.textContent = texto;
  try { return await fn(); } finally { boton.disabled = false; boton.removeAttribute('aria-busy'); boton.textContent = antes; }
}
async function copiar(texto, que) {
  try { await navigator.clipboard.writeText(texto); avisar(`${que} copiada.`); } catch { avisar('No se pudo copiar: seleccioná el texto y copialo a mano.', true); }
}
function campoCopiable(id, valor, etiqueta, que) {
  const input = h('input', { id, type: 'text', value: valor, readonly: true, class: 'mono', onfocus: (e) => e.target.select() });
  return h('div', { class: 'copiar' }, input, h('button', { type: 'button', class: 'boton secundario', 'aria-label': `Copiar ${etiqueta}`, onclick: () => copiar(valor, que) }, 'Copiar'));
}

// Errores de un formulario: junto al campo si el servidor lo indica; si no, arriba del formulario
function mostrarError(form, e) {
  for (const x of form.querySelectorAll('.error-campo, .error-general')) x.remove();
  for (const x of form.querySelectorAll('[aria-invalid]')) { x.removeAttribute('aria-invalid'); x.removeAttribute('aria-errormessage'); }
  if (!e) return;
  const input = e.campo && form.querySelector(`[name="${CSS.escape(e.campo)}"]`);
  if (input) {
    const id = nuevoId('error');
    input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-errormessage', id);
    input.closest('.campo').append(h('span', { class: 'error-campo', id, role: 'alert' }, e.message));
    input.focus();
  } else form.prepend(h('div', { class: 'error-general', role: 'alert' }, e.message));
}

// ---------- Navegación ----------
const ir = (hash) => { if (location.hash === hash) mostrar(); else location.hash = hash; };
// ambiente: la pantalla depende del ambiente (prueba / producción) elegido en la cabecera
// donde: 'suscripcion' (necesita una suscripción activa), 'plataforma' (solo superadministradores) o 'cuenta' (cualquier sesión)
const RUTAS = [
  { re: /^#\/pasarelas$/, vista: () => vistaPasarelas(), ambiente: true, donde: 'suscripcion' },
  { re: /^#\/pasarelas\/([\w-]+)$/, vista: (m) => vistaPasarela(m[1]), ambiente: true, donde: 'suscripcion' },
  { re: /^#\/api-keys$/, vista: () => vistaApiKeys(), ambiente: true, donde: 'suscripcion' },
  { re: /^#\/equipo$/, vista: () => vistaEquipo(), donde: 'suscripcion' },
  { re: /^#\/suscripcion$/, vista: () => vistaSuscripcion(), donde: 'suscripcion' },
  { re: /^#\/plataforma$/, vista: () => vistaPlataforma(), donde: 'plataforma' },
  { re: /^#\/plataforma\/nuevo$/, vista: () => vistaNuevoSuscriptor(), donde: 'plataforma' },
  { re: /^#\/plataforma\/(\d+)$/, vista: (m) => vistaSuscriptor(Number(m[1])), donde: 'plataforma' },
  { re: /^#\/cuenta$/, vista: () => vistaCuenta(), donde: 'cuenta' },
];
const inicio = () => (sesion.plataforma ? '#/plataforma' : '#/pasarelas');

async function mostrar() {
  // Regreso de la conexión con un clic (OAuth): #oauth=ok | #oauth=error:<mensaje>
  const oauth = /^#oauth=(.*)$/.exec(location.hash);
  if (oauth) {
    const v = decodeURIComponent(oauth[1]);
    if (v === 'ok') avisar('Cuenta conectada.'); else avisar(`No se pudo conectar la cuenta: ${v.replace(/^error:/, '')}`, true);
    history.replaceState(null, '', '#/pasarelas');
  }
  if (!sesion.yo) {
    try { sesion.yo = await api('GET', '/yo'); } catch { sesion.yo = null; }
  }
  if (!sesion.yo) return vistaIngreso();
  const hash = location.hash || inicio();
  const ruta = RUTAS.find((r) => r.re.test(hash));
  if (!ruta) return ir(inicio());
  // La sesión de la plataforma no opera en ninguna suscripción: sus pantallas no aplican
  if (ruta.donde === 'suscripcion' && sesion.plataforma) return ir('#/plataforma');
  armarMarco(ruta);
  for (const a of document.querySelectorAll('#menu a')) {
    if (hash === a.getAttribute('href') || hash.startsWith(`${a.getAttribute('href')}/`)) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (ruta.donde === 'plataforma' && !sesion.esSuperAdmin) return sinPermiso('Plataforma', 'Esta sección es de la plataforma: la usa quien administra el servicio para dar de alta y habilitar suscripciones. Si necesitás algo de eso, pedíselo a la plataforma.');
  return ruta.vista(ruta.re.exec(hash));
}
function pantalla(titulo, ...contenido) {
  const m = principal();
  m.replaceChildren(...contenido);
  document.title = `${titulo} · Orquestador de pagos`;
  m.focus({ preventScroll: true });
}
function cargando(titulo) { pantalla(titulo, h('h1', {}, titulo), h('p', { class: 'cargando', role: 'status' }, 'Cargando…')); }
function errorDeCarga(titulo, e, reintentar) {
  pantalla(titulo, h('h1', {}, titulo),
    h('div', { class: 'error-general', role: 'alert' }, e.message),
    h('button', { class: 'boton secundario', onclick: reintentar }, 'Reintentar'));
}
function sinPermiso(titulo, texto) {
  pantalla(titulo, h('h1', {}, titulo), h('div', { class: 'seccion vacio' }, h('strong', {}, 'No tenés acceso a esta sección.'), texto),
    h('a', { href: inicio() }, 'Volver al inicio'));
}

// ---------- Marco: cabecera, ambiente y menú ----------
function armarMarco(ruta) {
  const yo = sesion.yo, cab = $('#cabecera'), plataforma = sesion.plataforma;
  const idSus = nuevoId('suscriptor');
  const lista = yo.suscriptores || [];
  let suscriptor;
  if (plataforma) {
    // Sesión de la plataforma: si además trabaja en alguna suscripción, puede pasar a ella
    suscriptor = lista.length
      ? h('div', { class: 'cabecera-campo' }, h('label', { for: idSus }, 'Trabajar en'),
        h('select', { id: idSus, onchange: (e) => e.target.value && cambiarSuscriptor(Number(e.target.value), e.target) },
          h('option', { value: '', selected: true }, 'Plataforma'), lista.map((s) => h('option', { value: s.id }, s.nombre))))
      : h('div', { class: 'cabecera-campo' }, h('strong', {}, 'Plataforma'));
  } else {
    suscriptor = lista.length > 1
      ? h('div', { class: 'cabecera-campo' }, h('label', { for: idSus }, 'Suscripción'),
        h('select', { id: idSus, onchange: (e) => cambiarSuscriptor(Number(e.target.value), e.target) },
          lista.map((s) => h('option', { value: s.id, selected: s.id === yo.suscriptor.id }, s.nombre))))
      : h('div', { class: 'cabecera-campo' }, h('span', { class: 'grupo-titulo' }, 'Suscripción:'), h('strong', {}, yo.suscriptor.nombre));
  }
  const nombreGrupo = nuevoId('ambiente');
  const ambiente = plataforma ? null : h('div', { class: 'cabecera-campo' }, h('span', { class: 'grupo-titulo', 'aria-hidden': 'true' }, 'Ambiente'),
    h('fieldset', { class: 'ambiente' }, h('legend', {}, 'Ambiente'),
      ['prueba', 'produccion'].map((v) => {
        const id = `${nombreGrupo}-${v}`;
        return [h('input', { type: 'radio', name: nombreGrupo, id, value: v, checked: sesion.ambiente === v,
          onchange: () => { sesion.ambiente = v; mostrar(); } }), h('label', { for: id }, NOMBRE_AMBIENTE[v])];
      })));
  const rol = plataforma ? 'superadministrador' : yo.rol === 'ADMIN' ? 'administrador' : 'operador';
  cab.replaceChildren(
    h('span', { class: 'marca' }, 'Orquestador de pagos'),
    suscriptor, ...(ambiente ? [ambiente] : []),
    h('div', { class: 'cabecera-usuario' },
      h('a', { href: '#/cuenta', title: 'Mi cuenta: tus datos y tu clave' }, (yo.usuario && (yo.usuario.nombre || yo.usuario.usuario)) || 'Mi cuenta'),
      h('span', { class: 'rol' }, `(${rol})`),
      h('button', { class: 'boton texto', onclick: salir }, 'Salir')));
  cab.hidden = false;
  // El aviso de producción solo donde el ambiente importa (pasarelas, API keys)
  $('#aviso-produccion').hidden = plataforma || !ruta.ambiente || sesion.ambiente !== 'produccion';
  const enlace = ([href, t]) => h('li', {}, h('a', { href }, t));
  const grupos = [];
  if (!plataforma) grupos.push(h('ul', {}, [['#/pasarelas', 'Pasarelas'], ['#/api-keys', 'API keys'], ['#/equipo', 'Equipo'], ['#/suscripcion', 'Mi suscripción']].map(enlace)));
  if (sesion.esSuperAdmin) {
    const idG = nuevoId('menu-plataforma');
    grupos.push(h('div', { class: 'menu-grupo' }, h('span', { class: 'menu-titulo', id: idG }, 'Plataforma'),
      h('ul', { 'aria-labelledby': idG }, [['#/plataforma', 'Suscriptores']].map(enlace))));
  }
  const menu = $('#menu');
  menu.replaceChildren(...grupos);
  menu.hidden = false;
}
function ocultarMarco() { $('#cabecera').hidden = true; $('#menu').hidden = true; $('#aviso-produccion').hidden = true; }

async function cambiarSuscriptor(id, select) {
  select.disabled = true;
  try {
    await api('POST', '/sesiones/cambio', { suscriptorId: id });
    sesion.yo = null; avisar('Cambiaste de suscripción.'); ir('#/pasarelas');
  } catch (e) { avisar(e.message, true); select.value = sesion.yo.suscriptor ? sesion.yo.suscriptor.id : ''; select.disabled = false; }
}
async function salir() {
  try { await api('DELETE', '/sesiones'); } catch { /* la cookie se borra igual al cerrar el navegador */ }
  sesion.yo = null; ir('#/ingreso');
}

// ---------- Ingreso ----------
function vistaIngreso() {
  ocultarMarco();
  if (location.hash !== '#/ingreso') history.replaceState(null, '', '#/ingreso');
  const idU = nuevoId('usuario'), idC = nuevoId('clave');
  const opciones = h('div', {});
  const boton = h('button', { type: 'submit', class: 'boton' }, 'Ingresar');
  const form = h('form', { novalidate: true, onsubmit: (ev) => { ev.preventDefault(); ingresar(); } },
    h('div', { class: 'campo' }, h('label', { for: idU }, 'Usuario'),
      h('input', { id: idU, name: 'usuario', type: 'text', autocomplete: 'username', required: true, autocapitalize: 'none', spellcheck: 'false' })),
    h('div', { class: 'campo' }, h('label', { for: idC }, 'Clave'),
      h('input', { id: idC, name: 'clave', type: 'password', autocomplete: 'current-password', required: true })),
    opciones, boton);
  async function ingresar() {
    const usuario = form.usuario.value.trim(), clave = form.clave.value;
    const elegido = form.querySelector('input[name="suscriptorId"]:checked');
    mostrarError(form, null);
    if (!usuario) return mostrarError(form, Object.assign(new Error('Escribí tu usuario.'), { campo: 'usuario' }));
    if (!clave) return mostrarError(form, Object.assign(new Error('Escribí tu clave.'), { campo: 'clave' }));
    await ocupado(boton, 'Ingresando…', async () => {
      try {
        await api('POST', '/sesiones', { usuario, clave, ...(elegido ? { suscriptorId: Number(elegido.value) } : {}) });
        sesion.yo = null;
        history.replaceState(null, '', location.pathname); mostrar(); // cada sesión arranca en su inicio (pasarelas o plataforma)
      } catch (e) {
        if (e.codigo === 'elegir_suscriptor' && e.opciones) {
          // Trabaja en varios suscriptores: elegir uno (de una lista, no de memoria)
          opciones.replaceChildren(h('fieldset', { class: 'opciones' }, h('legend', {}, '¿En qué suscripción querés trabajar?'),
            e.opciones.map((o, i) => { const id = nuevoId('sus'); return h('div', { class: 'opcion' }, h('input', { type: 'radio', name: 'suscriptorId', id, value: o.id, checked: i === 0 }), h('label', { for: id }, `${o.nombre} (${o.rol === 'ADMIN' ? 'administrador' : 'operador'})`)); })));
          boton.textContent = 'Entrar';
          opciones.querySelector('input').focus();
        } else mostrarError(form, e);
      }
    });
    if (form.querySelector('input[name="suscriptorId"]')) boton.textContent = 'Entrar';
  }
  pantalla('Ingresar', h('div', { class: 'ingreso' },
    h('h1', {}, 'Ingresar al panel'),
    h('p', { class: 'nota' }, 'Con el usuario y la clave que te dio el administrador de tu suscripción.'),
    form));
  form.usuario.focus();
}

// ---------- Pasarelas ----------
// Estado de una credencial en lenguaje del negocio, con símbolo además del color
function estadoCredencial(c) {
  if (!c) return { clase: 'neutro', texto: '○ Sin conectar' };
  if (c.estado === 'invalida') return { clase: 'error', texto: '✕ Credenciales inválidas' };
  if (c.ultimoError) return { clase: 'alerta', texto: '⚠ Con error' };
  if (!c.ultimaPruebaEn) return { clase: 'alerta', texto: '• Guardada, sin probar' };
  return { clase: 'ok', texto: '✓ Conectada' };
}
const etiquetaEstado = (c) => { const e = estadoCredencial(c); return h('span', { class: `estado ${e.clase}` }, e.texto); };
const credencialDe = (p, ambiente) => (p.credenciales || []).find((c) => c.ambiente === ambiente) || null;

async function vistaPasarelas() {
  const titulo = 'Pasarelas';
  cargando(titulo);
  let pasarelas;
  try { pasarelas = (await api('GET', '/pasarelas')).datos; } catch (e) { return errorDeCarga(titulo, e, vistaPasarelas); }
  const amb = sesion.ambiente;
  const contenido = pasarelas.length
    ? h('div', { class: 'tabla-contenedor' }, h('table', {},
      h('caption', { class: 'solo-lector' }, `Pasarelas en ${NOMBRE_AMBIENTE[amb]}`),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Pasarela'), h('th', { scope: 'col' }, 'Estado'), h('th', { scope: 'col' }, 'Cuenta'),
        h('th', { scope: 'col', class: 'fecha' }, 'Última prueba'), h('th', { scope: 'col', class: 'accion' }, h('span', { class: 'solo-lector' }, 'Acción')))),
      h('tbody', {}, pasarelas.map((p) => {
        const c = credencialDe(p, amb);
        return h('tr', {},
          h('td', { class: 'texto-largo' }, h('a', { href: `#/pasarelas/${p.id}` }, p.nombre)),
          h('td', {}, etiquetaEstado(c)),
          h('td', { class: 'texto-largo' }, c && c.cuenta ? (c.cuenta.nombre || c.cuenta.idCuenta) : '—'),
          h('td', { class: 'fecha' }, fecha(c && c.ultimaPruebaEn)),
          h('td', { class: 'accion' }, h('a', { class: 'boton secundario', href: `#/pasarelas/${p.id}`, 'aria-label': `${c ? 'Ver' : 'Conectar'} ${p.nombre}` }, c ? 'Ver' : 'Conectar')));
      }))))
    : h('div', { class: 'seccion vacio' }, h('strong', {}, 'No hay pasarelas habilitadas en este servidor.'), 'Pedile a la plataforma que habilite alguna.');
  pantalla(titulo, h('h1', {}, `Pasarelas · ${NOMBRE_AMBIENTE[amb]}`),
    h('p', { class: 'nota' }, 'Conectá las pasarelas con las que vas a cobrar. Prueba y producción tienen credenciales separadas: cambiá de ambiente arriba.'),
    contenido);
}

async function vistaPasarela(id) {
  const amb = sesion.ambiente;
  cargando('Pasarela');
  let p;
  try { p = (await api('GET', '/pasarelas')).datos.find((x) => x.id === id); } catch (e) { return errorDeCarga('Pasarela', e, () => vistaPasarela(id)); }
  if (!p) return pantalla('Pasarela', h('h1', {}, 'Pasarela no encontrada'),
    h('p', {}, 'Esa pasarela no existe o no está habilitada en este servidor.'), h('a', { href: '#/pasarelas' }, 'Volver a Pasarelas'));
  const c = credencialDe(p, amb), cap = p.capacidades || {}, admin = sesion.esAdmin;
  const recargar = () => vistaPasarela(id);
  const secciones = [];

  // Estado de la conexión
  const probar = h('button', { class: 'boton secundario', onclick: async (ev) => {
    await ocupado(ev.currentTarget, 'Probando…', async () => {
      try { const r = await api('POST', `/pasarelas/${id}/prueba?ambiente=${amb}`); avisar(`Conexión correcta${r.cuenta && r.cuenta.nombre ? ` con la cuenta ${r.cuenta.nombre}` : ''}.`); recargar(); } catch (e) { avisar(e.message, true); recargar(); }
    });
  } }, 'Probar conexión');
  const desconectar = h('button', { class: 'boton peligro separada', onclick: async (ev) => {
    const si = await confirmar({ titulo: `¿Desconectar ${p.nombre} en ${NOMBRE_AMBIENTE[amb]}?`,
      texto: `Se borran las credenciales guardadas y la URL de notificaciones actual deja de funcionar. Los cobros con ${p.nombre} en ${NOMBRE_AMBIENTE[amb].toLowerCase()} se detienen hasta que la vuelvas a conectar. No se puede deshacer.`,
      boton: 'Desconectar' });
    if (!si) return;
    await ocupado(ev.currentTarget, 'Desconectando…', async () => {
      try { await api('DELETE', `/pasarelas/${id}/credenciales?ambiente=${amb}`); avisar(`${p.nombre} quedó desconectada en ${NOMBRE_AMBIENTE[amb]}.`); recargar(); } catch (e) { avisar(e.message, true); }
    });
  } }, 'Desconectar');
  secciones.push(h('section', { class: 'seccion', 'aria-labelledby': 'sec-estado' },
    h('h2', { id: 'sec-estado' }, 'Estado de la conexión'),
    h('dl', { class: 'datos' },
      h('dt', {}, 'Estado'), h('dd', {}, etiquetaEstado(c)),
      ...(c ? [
        h('dt', {}, 'Cuenta'), h('dd', {}, c.cuenta ? `${c.cuenta.nombre || ''} ${c.cuenta.idCuenta ? `(n.º ${c.cuenta.idCuenta})` : ''}`.trim() : 'Se conoce al probar la conexión'),
        h('dt', {}, 'Cómo se conectó'), h('dd', {}, c.origen === 'oauth' ? 'Con un clic, desde la cuenta' : 'Credenciales cargadas a mano'),
        h('dt', {}, 'Última prueba'), h('dd', {}, c.ultimaPruebaEn ? fecha(c.ultimaPruebaEn) : 'Nunca: probala para confirmar que funciona'),
      ] : []),
      ...(c && c.ultimoError ? [h('dt', {}, 'Problema'), h('dd', { role: 'alert' }, c.ultimoError)] : [])),
    c ? h('div', { class: 'acciones' }, probar, admin && desconectar) : h('p', { class: 'nota' }, `Todavía no conectaste ${p.nombre} en ${NOMBRE_AMBIENTE[amb].toLowerCase()}.`)));

  if (!admin) secciones.push(h('p', { class: 'nota' }, 'Solo un administrador de la suscripción puede conectar la pasarela o cambiar sus credenciales.'));

  // Conectar: con un clic (si la pasarela lo admite) o a mano
  if (admin) {
    const unClic = cap.conexionConUnClic;
    const formManual = formularioCredenciales(p, c, amb, recargar);
    if (unClic) {
      secciones.push(h('section', { class: 'seccion', 'aria-labelledby': 'sec-conectar' },
        h('h2', { id: 'sec-conectar' }, c ? 'Volver a conectar la cuenta' : `Conectar con ${p.nombre}`),
        h('p', {}, `Te lleva a ${p.nombre} para que autorices el acceso con tu usuario de ${p.nombre}; al volver, la conexión queda guardada y probada. No hace falta copiar credenciales.`),
        h('button', { class: 'boton', onclick: async (ev) => {
          await ocupado(ev.currentTarget, 'Abriendo…', async () => {
            try { const r = await api('POST', `/pasarelas/${id}/oauth?ambiente=${amb}`); location.assign(r.url); } catch (e) { avisar(e.message, true); }
          });
        } }, `Conectar con ${p.nombre}`),
        h('details', { class: 'plegable' }, h('summary', {}, 'Prefiero cargar las credenciales a mano'), formManual)));
    } else {
      secciones.push(h('section', { class: 'seccion', 'aria-labelledby': 'sec-credenciales' },
        h('h2', { id: 'sec-credenciales' }, c ? 'Cambiar credenciales' : 'Cargar credenciales'), formManual));
    }
  }

  // URL de notificaciones (webhook) a configurar en la pasarela
  if (c && c.urlWebhook) {
    secciones.push(h('section', { class: 'seccion', 'aria-labelledby': 'sec-webhook' },
      h('h2', { id: 'sec-webhook' }, 'URL de notificaciones'),
      h('p', { class: 'nota' }, `Pegala en ${p.nombre} (sección de webhooks o notificaciones) para que avise de cada pago al instante. Es única de tu suscripción y de este ambiente: no la compartas.`),
      c.origen === 'oauth' ? h('p', { class: 'nota' }, 'Con la conexión con un clic, los cobros ya la informan solos; configurarla en la cuenta es opcional.') : null,
      campoCopiable('url-webhook', c.urlWebhook, 'URL de notificaciones', 'URL')));
  }

  // Sucursales, cajas y terminales (QR y Point): consulta a la pasarela, se carga al abrir
  if (c && cap.dispositivos && cap.dispositivos.gestion && c.estado !== 'invalida') {
    const cuerpoDisp = h('div', {}, h('p', { class: 'cargando', role: 'status' }, 'Consultando a la pasarela…'));
    let cargado = false;
    secciones.push(h('section', { class: 'seccion', 'aria-labelledby': 'sec-disp' },
      h('details', { class: 'plegable', ontoggle: (ev) => { if (ev.target.open && !cargado) { cargado = true; dispositivos(p, amb, cuerpoDisp); } } },
        h('summary', { id: 'sec-disp' }, 'Sucursales, cajas y terminales'),
        h('p', { class: 'nota' }, 'Para cobrar con QR y con Point. Se leen de tu cuenta en la pasarela.'),
        cuerpoDisp)));
  }

  pantalla(p.nombre, h('a', { class: 'volver', href: '#/pasarelas' }, '← Pasarelas'),
    h('h1', {}, `${p.nombre} · ${NOMBRE_AMBIENTE[amb]}`), ...secciones);
}

// Formulario armado con los campos que informa la API (GET /pasarelas → campos)
function formularioCredenciales(p, c, amb, alGuardar) {
  const campos = p.campos || [];
  const boton = h('button', { type: 'submit', class: 'boton' }, 'Guardar credenciales');
  const form = h('form', { novalidate: true, autocomplete: 'off', onsubmit: async (ev) => {
    ev.preventDefault();
    const cuerpo = {};
    mostrarError(form, null);
    for (const f of campos) {
      const v = form[f.campo].value.trim();
      const guardado = c && c.campos && c.campos[f.campo];
      if (f.obligatorio && !v && !guardado) return mostrarError(form, Object.assign(new Error(`Completá «${f.etiqueta}».`), { campo: f.campo }));
      if (v) cuerpo[f.campo] = v;
    }
    if (!Object.keys(cuerpo).length) return mostrarError(form, new Error('No cambiaste ningún dato: completá al menos un campo.'));
    await ocupado(boton, 'Guardando…', async () => {
      try {
        await api('PUT', `/pasarelas/${p.id}/credenciales?ambiente=${amb}`, cuerpo);
        avisar('Credenciales guardadas. Probá la conexión para confirmar que funcionan.');
        alGuardar();
      } catch (e) { mostrarError(form, e); }
    });
  } },
  campos.map((f) => {
    const id = nuevoId(f.campo), idAyuda = nuevoId('ayuda'), guardado = c && c.campos && c.campos[f.campo];
    const ayuda = [f.ayuda, guardado && f.secreto ? `Guardada: ${guardado}. Dejalo vacío para conservarla.` : null].filter(Boolean).join(' ');
    return h('div', { class: 'campo' },
      h('label', { for: id }, f.etiqueta, f.obligatorio ? '' : h('span', { class: 'opcional' }, ' (opcional)')),
      h('input', { id, name: f.campo, type: f.secreto ? 'password' : 'text', autocomplete: f.secreto ? 'new-password' : 'off', spellcheck: 'false',
        class: 'mono', value: !f.secreto && guardado ? guardado : null, 'aria-describedby': ayuda ? idAyuda : null }),
      ayuda ? h('span', { class: 'ayuda', id: idAyuda }, ayuda) : null);
  }),
  h('div', { class: 'acciones' }, boton));
  return form;
}

async function dispositivos(p, amb, cont) {
  const q = `?ambiente=${amb}`;
  let suc, cajas, term;
  try {
    [suc, cajas, term] = await Promise.all(['sucursales', 'cajas', 'terminales'].map((x) => api('GET', `/pasarelas/${p.id}/${x}${q}`).then((r) => r.datos)));
  } catch (e) {
    cont.replaceChildren(h('div', { class: 'error-general', role: 'alert' }, e.message),
      h('button', { class: 'boton secundario', onclick: () => { cont.replaceChildren(h('p', { class: 'cargando', role: 'status' }, 'Consultando a la pasarela…')); dispositivos(p, amb, cont); } }, 'Reintentar'));
    return;
  }
  const nombreSuc = (id) => (suc.find((s) => s.id === id) || {}).nombre || id || '—';
  const tabla = (titulo, vacio, cols, filas) => [h('h3', {}, titulo), filas.length
    ? h('div', { class: 'tabla-contenedor' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map(([t, cl]) => h('th', { scope: 'col', class: cl }, t)))), h('tbody', {}, filas)))
    : h('p', { class: 'nota' }, vacio)];
  const MODOS = { pdv: 'Integrado (cobra desde tu sistema)', autonomo: 'Autónomo (se cobra en el dispositivo)' };
  cont.replaceChildren(
    ...tabla('Sucursales', 'No hay sucursales en la cuenta. Se crean en la pasarela o por la API.', [['Nombre'], ['Código'], ['Dirección']],
      suc.map((s) => h('tr', {}, h('td', { class: 'texto-largo' }, s.nombre), h('td', { class: 'mono' }, s.sucursal || '—'), h('td', { class: 'texto-largo' }, s.direccion || '—')))),
    ...tabla('Cajas', 'No hay cajas. Cada caja tiene su QR para cobrar.', [['Nombre'], ['Código'], ['Sucursal'], ['QR', 'accion']],
      cajas.map((x) => h('tr', {}, h('td', { class: 'texto-largo' }, x.nombre), h('td', { class: 'mono' }, x.caja || '—'), h('td', { class: 'texto-largo' }, nombreSuc(x.sucursalId)),
        h('td', { class: 'accion' }, x.qrImagen ? h('a', { href: x.qrImagen, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `Ver el QR de ${x.nombre} (se abre en otra pestaña)` }, 'Ver QR') : '—')))),
    ...tabla('Terminales (Point)', 'No hay terminales Point asociadas a la cuenta.', [['Terminal'], ['Caja'], ['Modo']],
      term.map((t) => {
        const id = nuevoId('modo');
        const modo = sesion.esAdmin
          ? h('div', { class: 'fila-form' }, h('label', { for: id, class: 'solo-lector' }, `Modo de la terminal ${t.id}`),
            h('select', { id, onchange: async (ev) => {
              const sel = ev.target, antes = t.modo; sel.disabled = true;
              try { await api('PUT', `/pasarelas/${p.id}/terminales/${encodeURIComponent(t.id)}${q}`, { modo: sel.value }); t.modo = sel.value; avisar(`Terminal ${t.id}: modo ${MODOS[sel.value].split(' (')[0].toLowerCase()}.`); } catch (e) { sel.value = antes; avisar(e.message, true); }
              sel.disabled = false;
            } }, Object.entries(MODOS).map(([v, txt]) => h('option', { value: v, selected: t.modo === v }, txt))))
          : (MODOS[t.modo] || t.modo || '—');
        return h('tr', {}, h('td', { class: 'mono' }, t.id), h('td', { class: 'texto-largo' }, t.caja || '—'), h('td', {}, modo));
      })));
}

// ---------- API keys ----------
async function vistaApiKeys() {
  const titulo = 'API keys', amb = sesion.ambiente, admin = sesion.esAdmin;
  cargando(titulo);
  let pagina;
  try { pagina = await api('GET', `/api-keys?ambiente=${amb}&limite=50`); } catch (e) { return errorDeCarga(titulo, e, vistaApiKeys); }
  const filas = h('tbody', {});
  const agregar = (lista) => filas.append(...lista.map(filaClave));
  agregar(pagina.datos);
  const mas = h('button', { class: 'boton secundario', hidden: !pagina.siguiente, onclick: async (ev) => {
    await ocupado(ev.currentTarget, 'Cargando…', async () => {
      try { pagina = await api('GET', `/api-keys?ambiente=${amb}&limite=50&cursor=${encodeURIComponent(pagina.siguiente)}`); agregar(pagina.datos); } catch (e) { avisar(e.message, true); }
    });
    mas.hidden = !pagina.siguiente;
  } }, 'Ver más');

  function filaClave(k) {
    const boton = admin && k.activa ? h('button', { class: 'icono', 'aria-label': `Revocar la API key «${k.nombre}»`, title: 'Revocar', onclick: async () => {
      const si = await confirmar({ titulo: `¿Revocar «${k.nombre}»?`,
        texto: 'Los sistemas que la usan dejan de poder operar en el acto. No se puede deshacer: para volver a operar, creá otra y configurala en esos sistemas.', boton: 'Revocar' });
      if (!si) return;
      boton.disabled = true;
      try { const r = await api('POST', `/api-keys/${k.id}/revocar`); fila.replaceWith(filaClave(r)); avisar(`«${k.nombre}» quedó revocada.`); } catch (e) { boton.disabled = false; avisar(e.message, true); }
    } }, '✕') : null;
    const fila = h('tr', { class: k.activa ? null : 'inactiva' },
      h('td', { class: 'texto-largo', title: k.nombre }, k.nombre),
      h('td', { class: 'mono' }, `${k.prefijo}…`),
      h('td', { class: 'fecha' }, fecha(k.creadaEn)),
      h('td', { class: 'fecha' }, k.ultimoUso ? fecha(k.ultimoUso) : 'Sin uso'),
      h('td', {}, k.activa ? h('span', { class: 'estado ok' }, '✓ Activa') : h('span', { class: 'estado neutro' }, `✕ Revocada ${fecha(k.revocadaEn)}`)),
      h('td', { class: 'accion' }, boton));
    return fila;
  }

  const zonaNueva = h('div', {});
  let formulario = null;
  if (admin) {
    const idN = nuevoId('nombre'), idA = nuevoId('ayuda');
    const boton = h('button', { type: 'submit', class: 'boton' }, `Crear API key de ${NOMBRE_AMBIENTE[amb].toLowerCase()}`);
    formulario = h('form', { novalidate: true, onsubmit: async (ev) => {
      ev.preventDefault();
      mostrarError(formulario, null);
      const nombre = formulario.nombre.value.trim();
      if (!nombre) return mostrarError(formulario, Object.assign(new Error('Escribí un nombre para reconocerla después.'), { campo: 'nombre' }));
      await ocupado(boton, 'Creando…', async () => {
        try {
          const k = await api('POST', '/api-keys', { nombre, ambiente: amb });
          formulario.reset();
          vacio.hidden = true; tabla.hidden = false;
          filas.prepend(filaClave(k));
          mostrarClaveNueva(k);
        } catch (e) { mostrarError(formulario, e); }
      });
    } },
    h('div', { class: 'fila-form' },
      h('div', { class: 'campo' }, h('label', { for: idN }, 'Nombre'),
        h('input', { id: idN, name: 'nombre', type: 'text', maxlength: '100', autocomplete: 'off', 'aria-describedby': idA }),
        h('span', { class: 'ayuda', id: idA }, 'Para reconocerla después: por ejemplo, el sistema que la va a usar («Tienda web»).')),
      boton));
  }
  function mostrarClaveNueva(k) {
    const idT = nuevoId('clave-titulo');
    const caja = h('section', { class: 'clave-nueva', 'aria-labelledby': idT, tabindex: '-1' },
      h('h2', { id: idT }, `Copiá la clave «${k.nombre}» ahora`),
      h('p', {}, 'Es la única vez que se muestra completa. Guardala en la configuración del sistema que la va a usar; si la perdés, creá otra y revocá esta.'),
      campoCopiable(nuevoId('clave'), k.clave, 'la API key', 'Clave'),
      h('div', { class: 'acciones' }, h('button', { class: 'boton secundario', onclick: () => { caja.remove(); formulario && formulario.nombre.focus(); } }, 'Ya la guardé')));
    zonaNueva.replaceChildren(caja);
    caja.focus();
  }

  const vacio = h('div', { class: 'seccion vacio', hidden: pagina.datos.length > 0 },
    h('strong', {}, `Todavía no hay API keys de ${NOMBRE_AMBIENTE[amb].toLowerCase()}.`),
    admin ? 'Creá una arriba para que tus sistemas puedan operar con la API.' : 'Pedile a un administrador que cree una.');
  const tabla = h('div', { class: 'tabla-contenedor', hidden: pagina.datos.length === 0 }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Nombre'), h('th', { scope: 'col' }, 'Clave'), h('th', { scope: 'col', class: 'fecha' }, 'Creada'),
      h('th', { scope: 'col', class: 'fecha' }, 'Último uso'), h('th', { scope: 'col' }, 'Estado'), h('th', { scope: 'col', class: 'accion' }, h('span', { class: 'solo-lector' }, 'Acciones')))),
    filas));

  pantalla(titulo, h('h1', {}, `API keys · ${NOMBRE_AMBIENTE[amb]}`),
    h('p', { class: 'nota' }, `Las usan tus sistemas para operar con la API (encabezado Authorization: Bearer <clave>). Cada clave sirve solo para ${NOMBRE_AMBIENTE[amb].toLowerCase()}.`),
    admin ? h('section', { class: 'seccion', 'aria-labelledby': 'sec-nueva' }, h('h2', { id: 'sec-nueva' }, 'Nueva API key'), formulario) : h('p', { class: 'nota' }, 'Solo un administrador puede crear o revocar API keys.'),
    zonaNueva, vacio, tabla, mas);
}

// ---------- Utilidades compartidas por Equipo y Plataforma ----------
// Clave inicial al azar (16 caracteres sin letras ni números que se confundan, en grupos de 4 para dictarla)
function generarClave() {
  const A = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const n = crypto.getRandomValues(new Uint32Array(16));
  return Array.from(n, (x) => A[x % A.length]).join('').replace(/(.{4})(?=.)/g, '$1-');
}
// CUIT: misma validación que la API (11 números con dígito verificador). Devuelve el texto normalizado, '' si está vacío o null si no es válido.
function normalizarCuit(v) {
  const d = String(v || '').replace(/[\s.-]/g, '');
  if (!d) return '';
  if (!/^\d{11}$/.test(d)) return null;
  const suma = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((t, p, i) => t + p * Number(d[i]), 0);
  let dv = 11 - (suma % 11); if (dv === 11) dv = 0; if (dv === 10) dv = 9;
  return dv === Number(d[10]) ? `${d.slice(0, 2)}-${d.slice(2, 10)}-${d[10]}` : null;
}
const errorCuit = () => Object.assign(new Error('El CUIT no es válido: son 11 números (por ejemplo, 30-71234567-1). Revisá que no falte ni sobre ningún dígito.'), { campo: 'cuit' });
// Campo de CUIT que se valida al salir (GUIA-UI §1.4) y se muestra con guiones
function campoCuit(form, valor) {
  const id = nuevoId('cuit'), idA = nuevoId('ayuda');
  return h('div', { class: 'campo campo-corto' }, h('label', { for: id }, 'CUIT', h('span', { class: 'opcional' }, ' (opcional)')),
    h('input', { id, name: 'cuit', type: 'text', inputmode: 'numeric', autocomplete: 'off', class: 'mono', value: valor || null, 'aria-describedby': idA,
      onblur: (ev) => {
        const n = normalizarCuit(ev.target.value);
        const f = form();
        if (n === null) mostrarError(f, errorCuit()); else { ev.target.value = n; if (ev.target.getAttribute('aria-invalid')) mostrarError(f, null); }
      } }),
    h('span', { class: 'ayuda', id: idA }, 'Con o sin guiones; se verifica el dígito final.'));
}
function campoTexto({ name, etiqueta, valor, ayuda, opcional, tipo = 'text', autocomplete = 'off', max = 100, clase }) {
  const id = nuevoId(name.replace(/\W/g, '-')), idA = ayuda ? nuevoId('ayuda') : null;
  return h('div', { class: `campo${clase ? ` ${clase}` : ''}` }, h('label', { for: id }, etiqueta, opcional ? h('span', { class: 'opcional' }, ' (opcional)') : ''),
    h('input', { id, name, type: tipo, maxlength: String(max), autocomplete, value: valor || null, spellcheck: 'false', autocapitalize: tipo === 'text' && name.endsWith('usuario') ? 'none' : null, 'aria-describedby': idA }),
    ayuda ? h('span', { class: 'ayuda', id: idA }, ayuda) : null);
}
// Clave inicial para una persona nueva, con botón para generarla
function campoClaveInicial(name, ayuda) {
  const id = nuevoId('clave'), idA = nuevoId('ayuda');
  const input = h('input', { id, name, type: 'text', class: 'mono', autocomplete: 'new-password', spellcheck: 'false', autocapitalize: 'none', 'aria-describedby': idA });
  return h('div', { class: 'campo' }, h('label', { for: id }, 'Clave inicial'),
    h('div', { class: 'copiar' }, input, h('button', { type: 'button', class: 'boton secundario', onclick: () => { input.value = generarClave(); input.focus(); } }, 'Generar')),
    h('span', { class: 'ayuda', id: idA }, ayuda));
}
// Recuadro con los datos de acceso de una persona recién sumada (la clave inicial no se vuelve a mostrar)
function datosDeAcceso({ titulo, usuario, clave, existente, alCerrar }) {
  const idT = nuevoId('acceso');
  const url = `${location.origin}/panel/`;
  const texto = existente
    ? `Entrá a ${url} con tu usuario ${usuario} y tu clave de siempre.`
    : `Entrá a ${url}\nUsuario: ${usuario}\nClave inicial: ${clave}\nCambiala al entrar, en Mi cuenta.`;
  const caja = h('section', { class: 'clave-nueva', 'aria-labelledby': idT, tabindex: '-1' },
    h('h2', { id: idT }, titulo),
    existente
      ? h('p', {}, `«${usuario}» ya tenía usuario: entra con su clave de siempre, ahora también acá.`)
      : h('p', {}, 'Pasale estos datos por un medio seguro y pedile que cambie la clave al entrar, en Mi cuenta. La clave inicial no se vuelve a mostrar.'),
    h('dl', { class: 'datos' }, h('dt', {}, 'Dirección del panel'), h('dd', { class: 'mono' }, url), h('dt', {}, 'Usuario'), h('dd', { class: 'mono' }, usuario),
      existente ? null : [h('dt', {}, 'Clave inicial'), h('dd', { class: 'mono' }, clave)]),
    h('div', { class: 'acciones' }, h('button', { class: 'boton secundario', onclick: () => copiar(texto, 'Datos de acceso') }, 'Copiar datos de acceso'),
      h('button', { class: 'boton texto', onclick: () => { caja.remove(); if (alCerrar) alCerrar(); } }, 'Listo')));
  return caja;
}
const nombreRol = (r) => (r === 'ADMIN' ? 'Administrador' : 'Operador');
const etiquetaActivo = (activo, si = '✓ Activo', no = '✕ Desactivado') => h('span', { class: `estado ${activo ? 'ok' : 'neutro'}` }, activo ? si : no);

// ---------- Equipo ----------
async function vistaEquipo() {
  const titulo = 'Equipo', admin = sesion.esAdmin;
  cargando(titulo);
  let pagina;
  try { pagina = await api('GET', '/usuarios?limite=100'); } catch (e) { return errorDeCarga(titulo, e, vistaEquipo); }
  const filas = h('tbody', {});
  const agregar = (lista) => filas.append(...lista.map(fila));
  const mas = h('button', { class: 'boton secundario', hidden: !pagina.siguiente, onclick: async (ev) => {
    await ocupado(ev.currentTarget, 'Cargando…', async () => {
      try { pagina = await api('GET', `/usuarios?limite=100&cursor=${encodeURIComponent(pagina.siguiente)}`); agregar(pagina.datos); } catch (e) { avisar(e.message, true); }
    });
    mas.hidden = !pagina.siguiente;
  } }, 'Ver más');

  function fila(u) {
    const quien = u.nombre && u.nombre !== u.usuario ? u.nombre : u.usuario;
    const cambiar = async (cambios, control, aviso) => {
      control.disabled = true;
      try { const r = await api('PATCH', `/usuarios/${u.id}`, cambios); tr.replaceWith(fila(r)); avisar(aviso); } catch (e) { control.disabled = false; avisar(e.message, true); return false; }
      return true;
    };
    let rol = nombreRol(u.rol), accion = null;
    if (admin && !u.vos) {
      const id = nuevoId('rol');
      const sel = h('select', { id, onchange: async () => { if (!(await cambiar({ rol: sel.value }, sel, `${quien} ahora es ${nombreRol(sel.value).toLowerCase()}.`))) sel.value = u.rol; } },
        ['ADMIN', 'OPERADOR'].map((r) => h('option', { value: r, selected: u.rol === r }, nombreRol(r))));
      rol = h('div', {}, h('label', { for: id, class: 'solo-lector' }, `Rol de ${quien}`), sel);
      // Desactivar es reversible: sin confirmación, con el estado a la vista y la acción inversa en la misma fila
      accion = h('button', { class: `boton ${u.activo ? 'peligro' : 'secundario'} chico`, 'aria-label': `${u.activo ? 'Desactivar' : 'Reactivar'} a ${quien}`,
        onclick: (ev) => cambiar({ activo: !u.activo }, ev.currentTarget, u.activo ? `${quien} ya no puede entrar a esta suscripción.` : `${quien} puede volver a entrar.`) },
      u.activo ? 'Desactivar' : 'Reactivar');
    }
    const tr = h('tr', { class: u.activo ? null : 'inactiva' },
      h('td', { class: 'texto-largo', title: quien }, quien, u.vos ? h('span', { class: 'opcional' }, ' (vos)') : null),
      h('td', { class: 'mono texto-largo' }, u.usuario),
      h('td', { class: 'rol-col' }, rol),
      h('td', {}, u.bloqueado ? h('span', { class: 'estado neutro', title: 'Su usuario está desactivado en toda la plataforma' }, '✕ Bloqueado') : etiquetaActivo(u.activo)),
      h('td', { class: 'fecha' }, fecha(u.desde)),
      h('td', { class: 'accion' }, accion));
    return tr;
  }
  agregar(pagina.datos);

  const zonaNueva = h('div', {});
  let formulario = null;
  if (admin) {
    const boton = h('button', { type: 'submit', class: 'boton' }, 'Sumar al equipo');
    const idRol = nuevoId('rol'), idRA = nuevoId('ayuda');
    formulario = h('form', { novalidate: true, autocomplete: 'off', onsubmit: async (ev) => {
      ev.preventDefault();
      mostrarError(formulario, null);
      const f = formulario, cuerpo = { usuario: f.usuario.value.trim(), nombre: f.nombre.value.trim() || undefined, rol: f.rol.value, clave: f.clave.value.trim() || undefined };
      if (!cuerpo.usuario) return mostrarError(f, Object.assign(new Error('Escribí el usuario con el que va a entrar (por ejemplo, su correo).'), { campo: 'usuario' }));
      if (/\s/.test(cuerpo.usuario)) return mostrarError(f, Object.assign(new Error('El usuario no puede tener espacios.'), { campo: 'usuario' }));
      await ocupado(boton, 'Sumando…', async () => {
        try {
          const u = await api('POST', '/usuarios', cuerpo);
          filas.append(fila(u)); vacio.hidden = true; tabla.hidden = false;
          zonaNueva.replaceChildren(datosDeAcceso({ titulo: `${u.nombre || u.usuario} ya está en el equipo`, usuario: u.usuario, clave: cuerpo.clave, existente: u.existente, alCerrar: () => f.usuario.focus() }));
          f.reset();
          zonaNueva.firstChild.focus();
        } catch (e) { mostrarError(f, e); }
      });
    } },
    h('div', { class: 'fila-form campos' },
      campoTexto({ name: 'usuario', etiqueta: 'Usuario', ayuda: 'Con el que va a entrar; por ejemplo, su correo. Sin espacios.' }),
      campoTexto({ name: 'nombre', etiqueta: 'Nombre', opcional: true, ayuda: 'Para reconocerla en la lista.' })),
    h('div', { class: 'campo' }, h('label', { for: idRol }, 'Rol'),
      h('select', { id: idRol, name: 'rol', 'aria-describedby': idRA }, h('option', { value: 'OPERADOR' }, 'Operador'), h('option', { value: 'ADMIN' }, 'Administrador')),
      h('span', { class: 'ayuda', id: idRA }, 'Operador: consulta y opera cobros. Administrador: además conecta pasarelas, crea API keys y maneja el equipo.')),
    campoClaveInicial('clave', 'Mínimo 10 caracteres. Si la persona ya tiene usuario en otra suscripción, dejalo vacío: entra con su clave de siempre.'),
    h('div', { class: 'acciones' }, boton));
  }

  const vacio = h('div', { class: 'seccion vacio', hidden: pagina.datos.length > 0 }, h('strong', {}, 'Todavía no hay nadie en el equipo.'));
  const tabla = h('div', { class: 'tabla-contenedor', hidden: pagina.datos.length === 0 }, h('table', {},
    h('caption', { class: 'solo-lector' }, 'Personas del equipo'),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Nombre'), h('th', { scope: 'col' }, 'Usuario'), h('th', { scope: 'col' }, 'Rol'),
      h('th', { scope: 'col' }, 'Estado'), h('th', { scope: 'col', class: 'fecha' }, 'Desde'), h('th', { scope: 'col', class: 'accion' }, h('span', { class: 'solo-lector' }, 'Acciones')))),
    filas));
  pantalla(titulo, h('h1', {}, 'Equipo'),
    h('p', { class: 'nota' }, `Las personas que entran al panel de ${sesion.yo.suscriptor.nombre}. Nadie se borra: si alguien deja de trabajar acá, desactivalo y deja de poder entrar en el acto.`),
    vacio, tabla, mas,
    admin ? h('p', { class: 'nota' }, 'Tu propio rol no lo podés cambiar: así la suscripción siempre tiene un administrador. Pedíselo a otro administrador.')
      : h('p', { class: 'nota' }, 'Solo un administrador puede sumar personas o cambiar su rol.'),
    zonaNueva,
    admin ? h('section', { class: 'seccion', 'aria-labelledby': 'sec-sumar' }, h('h2', { id: 'sec-sumar' }, 'Sumar a alguien'), formulario) : null);
}

// ---------- Mi suscripción ----------
async function vistaSuscripcion() {
  const titulo = 'Mi suscripción', admin = sesion.esAdmin;
  cargando(titulo);
  let s;
  try { s = await api('GET', '/suscriptor'); } catch (e) { return errorDeCarga(titulo, e, vistaSuscripcion); }
  let form = null;
  if (admin) {
    const boton = h('button', { type: 'submit', class: 'boton' }, 'Guardar cambios');
    form = h('form', { novalidate: true, autocomplete: 'off', onsubmit: async (ev) => {
      ev.preventDefault();
      mostrarError(form, null);
      const nombre = form.nombre.value.trim(), cuit = normalizarCuit(form.cuit.value);
      if (!nombre) return mostrarError(form, Object.assign(new Error('Escribí el nombre de la suscripción.'), { campo: 'nombre' }));
      if (cuit === null) return mostrarError(form, errorCuit());
      await ocupado(boton, 'Guardando…', async () => {
        try {
          s = await api('PATCH', '/suscriptor', { nombre, cuit });
          sesion.yo = null; avisar('Datos guardados.'); mostrar(); // la cabecera muestra el nombre nuevo
        } catch (e) { mostrarError(form, e); }
      });
    } },
    campoTexto({ name: 'nombre', etiqueta: 'Nombre', valor: s.nombre, ayuda: 'Como lo ve tu equipo en el panel.' }),
    campoCuit(() => form, s.cuit),
    h('div', { class: 'acciones' }, boton));
  }
  // Un ADMIN ve el nombre y el CUIT ya en el formulario (sin repetirlos arriba); el resto, como datos
  pantalla(titulo, h('h1', {}, 'Mi suscripción'),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-sus' }, h('h2', { id: 'sec-sus' }, 'Datos'),
      h('dl', { class: 'datos' },
        admin ? null : [h('dt', {}, 'Nombre'), h('dd', {}, s.nombre), h('dt', {}, 'CUIT'), h('dd', { class: 'mono' }, s.cuit || 'Sin cargar')],
        h('dt', {}, 'Estado'), h('dd', {}, etiquetaActivo(s.activo, '✓ Habilitada', '✕ Deshabilitada')),
        h('dt', {}, 'Alta'), h('dd', {}, fecha(s.creadoEn))),
      admin ? form : h('p', { class: 'nota' }, 'Solo un administrador puede cambiar el nombre o el CUIT.')),
    h('p', { class: 'nota' }, 'Para dar de baja o deshabilitar la suscripción, comunicate con la plataforma.'));
}

// ---------- Mi cuenta ----------
function vistaCuenta() {
  const titulo = 'Mi cuenta', u = sesion.yo.usuario || {};
  const boton = h('button', { type: 'submit', class: 'boton' }, 'Cambiar clave');
  const form = h('form', { novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    mostrarError(form, null);
    const actual = form.claveActual.value, nueva = form.claveNueva.value, repetida = form.claveRepetida.value;
    if (!actual) return mostrarError(form, Object.assign(new Error('Escribí tu clave actual.'), { campo: 'claveActual' }));
    if (nueva.length < 10) return mostrarError(form, Object.assign(new Error('La clave nueva tiene que tener al menos 10 caracteres.'), { campo: 'claveNueva' }));
    if (nueva !== repetida) return mostrarError(form, Object.assign(new Error('Las dos claves nuevas no coinciden: escribila igual en los dos campos.'), { campo: 'claveRepetida' }));
    await ocupado(boton, 'Cambiando…', async () => {
      try { await api('POST', '/sesiones/clave', { claveActual: actual, claveNueva: nueva }); form.reset(); avisar('Clave cambiada. La próxima vez entrá con la nueva.'); } catch (e) { mostrarError(form, e); }
    });
  } },
  h('input', { type: 'text', name: 'usuario', autocomplete: 'username', value: u.usuario || '', hidden: true, readonly: true }), // para el gestor de claves del navegador
  campoTexto({ name: 'claveActual', etiqueta: 'Clave actual', tipo: 'password', autocomplete: 'current-password', max: 200 }),
  campoTexto({ name: 'claveNueva', etiqueta: 'Clave nueva', tipo: 'password', autocomplete: 'new-password', max: 200, ayuda: 'Mínimo 10 caracteres. Una frase corta es más fácil de recordar y más difícil de adivinar.' }),
  campoTexto({ name: 'claveRepetida', etiqueta: 'Repetí la clave nueva', tipo: 'password', autocomplete: 'new-password', max: 200 }),
  h('div', { class: 'acciones' }, boton));
  pantalla(titulo, h('h1', {}, 'Mi cuenta'),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-yo' }, h('h2', { id: 'sec-yo' }, 'Tus datos'),
      h('dl', { class: 'datos' }, h('dt', {}, 'Usuario'), h('dd', { class: 'mono' }, u.usuario || '—'), h('dt', {}, 'Nombre'), h('dd', {}, u.nombre || '—'),
        h('dt', {}, 'Suscripciones'), h('dd', {}, (sesion.yo.suscriptores || []).map((s) => `${s.nombre} (${nombreRol(s.rol).toLowerCase()})`).join(', ') || 'Ninguna'))),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-clave' }, h('h2', { id: 'sec-clave' }, 'Cambiar tu clave'),
      h('p', { class: 'nota' }, 'Vale para todas tus suscripciones.'), form));
}

// ---------- Plataforma: suscriptores ----------
const FILTROS = { todos: ['Todos', ''], habilitados: ['Habilitados', '&activo=true'], deshabilitados: ['Deshabilitados', '&activo=false'] };
async function vistaPlataforma() {
  const titulo = 'Suscriptores';
  const filtro = FILTROS[sessionStorage.getItem('filtroSuscriptores')] ? sessionStorage.getItem('filtroSuscriptores') : 'todos';
  cargando(titulo);
  let pagina;
  const ruta = (cursor) => `/plataforma/suscriptores?limite=50${FILTROS[filtro][1]}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  try { pagina = await api('GET', ruta()); } catch (e) { return errorDeCarga(titulo, e, vistaPlataforma); }
  const filas = h('tbody', {});
  const agregar = (lista) => filas.append(...lista.map((s) => h('tr', { class: s.activo ? null : 'inactiva' },
    h('td', { class: 'texto-largo', title: s.nombre }, h('a', { href: `#/plataforma/${s.id}` }, s.nombre)),
    h('td', { class: 'mono' }, s.cuit || '—'),
    h('td', { class: 'texto-largo' }, s.administradores.length ? s.administradores.map((a) => a.nombre || a.usuario).join(', ') : h('span', { class: 'estado alerta' }, '⚠ Sin administrador')),
    h('td', { class: 'numero' }, String(s.usuarios)),
    h('td', {}, etiquetaActivo(s.activo, '✓ Habilitado', '✕ Deshabilitado')),
    h('td', { class: 'fecha' }, fecha(s.creadoEn)),
    h('td', { class: 'accion' }, h('a', { class: 'boton secundario chico', href: `#/plataforma/${s.id}`, 'aria-label': `Ver ${s.nombre}` }, 'Ver')))));
  agregar(pagina.datos);
  const mas = h('button', { class: 'boton secundario', hidden: !pagina.siguiente, onclick: async (ev) => {
    await ocupado(ev.currentTarget, 'Cargando…', async () => {
      try { pagina = await api('GET', ruta(pagina.siguiente)); agregar(pagina.datos); } catch (e) { avisar(e.message, true); }
    });
    mas.hidden = !pagina.siguiente;
  } }, 'Ver más');
  const idF = nuevoId('filtro');
  const filtroSel = h('div', { class: 'campo campo-corto' }, h('label', { for: idF }, 'Mostrar'),
    h('select', { id: idF, onchange: (e) => { sessionStorage.setItem('filtroSuscriptores', e.target.value); vistaPlataforma(); } },
      Object.entries(FILTROS).map(([v, [t]]) => h('option', { value: v, selected: v === filtro }, t))));
  const vacio = filtro === 'todos'
    ? h('div', { class: 'seccion vacio' }, h('strong', {}, 'Todavía no hay suscriptores.'), 'Dá de alta el primero con «Nuevo suscriptor».')
    : h('div', { class: 'seccion vacio' }, h('strong', {}, `No hay suscriptores ${FILTROS[filtro][0].toLowerCase()}.`), 'Elegí «Todos» para ver la lista completa.');
  pantalla(titulo, h('h1', {}, 'Suscriptores'),
    h('p', { class: 'nota' }, 'Las suscripciones del servicio: alta, datos y habilitación. Desde acá no se ven sus pasarelas, cobros ni API keys.'),
    h('div', { class: 'barra' }, filtroSel, h('a', { class: 'boton', href: '#/plataforma/nuevo' }, 'Nuevo suscriptor')),
    pagina.datos.length ? h('div', { class: 'tabla-contenedor' }, h('table', {},
      h('caption', { class: 'solo-lector' }, `Suscriptores: ${FILTROS[filtro][0].toLowerCase()}`),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Suscriptor'), h('th', { scope: 'col' }, 'CUIT'), h('th', { scope: 'col' }, 'Administradores'),
        h('th', { scope: 'col', class: 'numero', title: 'Personas activas en su equipo' }, 'Personas'), h('th', { scope: 'col' }, 'Estado'), h('th', { scope: 'col', class: 'fecha' }, 'Alta'),
        h('th', { scope: 'col', class: 'accion' }, h('span', { class: 'solo-lector' }, 'Acción')))),
      filas)) : vacio,
    mas);
}

function vistaNuevoSuscriptor() {
  const titulo = 'Nuevo suscriptor';
  const boton = h('button', { type: 'submit', class: 'boton' }, 'Crear suscriptor');
  const form = h('form', { novalidate: true, autocomplete: 'off', onsubmit: async (ev) => {
    ev.preventDefault();
    mostrarError(form, null);
    const nombre = form.nombre.value.trim(), cuit = normalizarCuit(form.cuit.value);
    const adm = { usuario: form['administrador.usuario'].value.trim(), nombre: form['administrador.nombre'].value.trim() || undefined, clave: form['administrador.clave'].value.trim() || undefined };
    if (!nombre) return mostrarError(form, Object.assign(new Error('Escribí el nombre del suscriptor (la empresa o el comercio).'), { campo: 'nombre' }));
    if (cuit === null) return mostrarError(form, errorCuit());
    if (!adm.usuario) return mostrarError(form, Object.assign(new Error('Escribí el usuario del administrador (por ejemplo, su correo).'), { campo: 'administrador.usuario' }));
    if (/\s/.test(adm.usuario)) return mostrarError(form, Object.assign(new Error('El usuario no puede tener espacios.'), { campo: 'administrador.usuario' }));
    await ocupado(boton, 'Creando…', async () => {
      try {
        const s = await api('POST', '/plataforma/suscriptores', { nombre, cuit: cuit || undefined, administrador: adm });
        const caja = datosDeAcceso({ titulo: `«${s.nombre}» quedó dado de alta`, usuario: s.administrador.usuario, clave: adm.clave, existente: s.administrador.existente,
          alCerrar: () => ir(`#/plataforma/${s.id}`) });
        form.replaceWith(h('div', {}, caja, h('div', { class: 'acciones' }, h('a', { class: 'boton secundario', href: `#/plataforma/${s.id}` }, `Ver ${s.nombre}`),
          h('button', { class: 'boton texto', onclick: () => vistaNuevoSuscriptor() }, 'Dar de alta otro'))));
        caja.focus();
      } catch (e) { mostrarError(form, e); }
    });
  } },
  h('section', { class: 'seccion', 'aria-labelledby': 'sec-datos' }, h('h2', { id: 'sec-datos' }, 'Datos del suscriptor'),
    campoTexto({ name: 'nombre', etiqueta: 'Nombre', ayuda: 'La empresa o el comercio, como lo va a ver su equipo.' }),
    campoCuit(() => form)),
  h('section', { class: 'seccion', 'aria-labelledby': 'sec-admin' }, h('h2', { id: 'sec-admin' }, 'Primer administrador'),
    h('p', { class: 'nota' }, 'Entra al panel, conecta las pasarelas, crea las API keys y suma al resto de su equipo.'),
    h('div', { class: 'fila-form campos' },
      campoTexto({ name: 'administrador.usuario', etiqueta: 'Usuario', ayuda: 'Con el que va a entrar; por ejemplo, su correo. Sin espacios.' }),
      campoTexto({ name: 'administrador.nombre', etiqueta: 'Nombre', opcional: true })),
    campoClaveInicial('administrador.clave', 'Mínimo 10 caracteres; podrá cambiarla en Mi cuenta. Si ya tiene usuario (por ejemplo, administra otra suscripción), dejalo vacío: entra con su clave de siempre.')),
  h('div', { class: 'acciones' }, boton));
  pantalla(titulo, h('a', { class: 'volver', href: '#/plataforma' }, '← Suscriptores'), h('h1', {}, 'Nuevo suscriptor'), form);
  form.nombre.focus();
}

async function vistaSuscriptor(id) {
  cargando('Suscriptor');
  let s;
  try { s = await api('GET', `/plataforma/suscriptores/${id}`); } catch (e) {
    if (e.status === 404) return pantalla('Suscriptor', h('h1', {}, 'Suscriptor no encontrado'), h('p', {}, 'Ese suscriptor no existe. Buscalo en la lista.'), h('a', { href: '#/plataforma' }, 'Volver a Suscriptores'));
    return errorDeCarga('Suscriptor', e, () => vistaSuscriptor(id));
  }
  const recargar = () => vistaSuscriptor(id);
  const boton = h('button', { type: 'submit', class: 'boton' }, 'Guardar cambios');
  const form = h('form', { novalidate: true, autocomplete: 'off', onsubmit: async (ev) => {
    ev.preventDefault();
    mostrarError(form, null);
    const nombre = form.nombre.value.trim(), cuit = normalizarCuit(form.cuit.value);
    if (!nombre) return mostrarError(form, Object.assign(new Error('Escribí el nombre del suscriptor.'), { campo: 'nombre' }));
    if (cuit === null) return mostrarError(form, errorCuit());
    await ocupado(boton, 'Guardando…', async () => {
      try { await api('PATCH', `/plataforma/suscriptores/${id}`, { nombre, cuit }); avisar('Datos guardados.'); recargar(); } catch (e) { mostrarError(form, e); }
    });
  } },
  campoTexto({ name: 'nombre', etiqueta: 'Nombre', valor: s.nombre }),
  campoCuit(() => form, s.cuit),
  h('div', { class: 'acciones' }, boton));

  const cambiarEstado = async (ev) => {
    if (s.activo) {
      const si = await confirmar({ titulo: `¿Deshabilitar «${s.nombre}»?`,
        texto: 'En el acto, sus sistemas dejan de poder operar con la API y nadie de su equipo puede entrar al panel. No se borra nada: lo podés volver a habilitar cuando quieras.',
        boton: 'Deshabilitar' });
      if (!si) return;
    }
    await ocupado(ev.currentTarget, s.activo ? 'Deshabilitando…' : 'Habilitando…', async () => {
      try { await api('POST', `/plataforma/suscriptores/${id}/${s.activo ? 'deshabilitar' : 'habilitar'}`); avisar(s.activo ? `«${s.nombre}» quedó deshabilitado.` : `«${s.nombre}» volvió a estar habilitado.`); recargar(); } catch (e) { avisar(e.message, true); }
    });
  };
  pantalla(s.nombre, h('a', { class: 'volver', href: '#/plataforma' }, '← Suscriptores'),
    h('h1', { class: 'titulo-largo' }, s.nombre),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-estado' }, h('h2', { id: 'sec-estado' }, 'Estado'),
      h('dl', { class: 'datos' }, h('dt', {}, 'Estado'), h('dd', {}, etiquetaActivo(s.activo, '✓ Habilitado', '✕ Deshabilitado')),
        h('dt', {}, 'Alta'), h('dd', {}, fecha(s.creadoEn)), h('dt', {}, 'Personas'), h('dd', {}, s.usuarios === 1 ? '1 activa en su equipo' : `${s.usuarios} activas en su equipo`)),
      s.activo
        ? h('p', { class: 'nota' }, 'Deshabilitarlo corta en el acto su acceso a la API y al panel, sin borrar nada.')
        : h('p', { class: 'nota' }, 'Está deshabilitado: sus API keys y su equipo no pueden operar hasta que lo habilites.'),
      h('div', { class: 'acciones' }, h('button', { class: s.activo ? 'boton peligro' : 'boton', onclick: cambiarEstado }, s.activo ? 'Deshabilitar suscriptor' : 'Volver a habilitar'))),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-admins' }, h('h2', { id: 'sec-admins' }, 'Administradores'),
      s.administradores.length
        ? h('ul', { class: 'lista' }, s.administradores.map((a) => h('li', {}, a.nombre && a.nombre !== a.usuario ? `${a.nombre} · ` : '', h('span', { class: 'mono' }, a.usuario))))
        : h('p', {}, h('span', { class: 'estado alerta' }, '⚠ Sin administrador activo')),
      h('p', { class: 'nota' }, 'El resto del equipo lo maneja un administrador desde Equipo, dentro de su suscripción.')),
    h('section', { class: 'seccion', 'aria-labelledby': 'sec-datos' }, h('h2', { id: 'sec-datos' }, 'Datos'), form));
}

// ---------- Arranque ----------
window.addEventListener('hashchange', mostrar);
mostrar();
