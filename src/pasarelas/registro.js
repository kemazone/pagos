// Registro de adaptadores de pasarela (docs/INTERFAZ-PASARELAS.md §6).
// Cada adaptador se registra una vez; si le falta un método del contrato o repite el id, falla al arrancar.
// PASARELAS_HABILITADAS=mercadopago,mobbex limita las que se ofrecen en esta instalación (vacío = todas las registradas).
const { ErrorPasarela } = require('./errores');

const CONTRATO = ['capacidades', 'validarCredenciales', 'probarCredenciales', 'crearCobro', 'consultarCobro', 'buscarPorReferencia',
  'capturar', 'cancelar', 'reintegrar', 'validarWebhook', 'normalizarWebhook'];
const adaptadores = new Map();

function registrar(a) {
  if (!a || !/^[a-z0-9]+$/.test(a.id || '')) throw new Error('Adaptador de pasarela sin id válido');
  if (adaptadores.has(a.id)) throw new Error(`La pasarela ${a.id} ya está registrada`);
  const faltan = CONTRATO.filter((m) => typeof a[m] !== 'function');
  if (faltan.length) throw new Error(`El adaptador ${a.id} no cumple el contrato: faltan ${faltan.join(', ')}`);
  adaptadores.set(a.id, a);
  return a;
}
const habilitadas = () => String(process.env.PASARELAS_HABILITADAS || '').split(',').map((x) => x.trim()).filter(Boolean);
const habilitada = (id) => { const h = habilitadas(); return adaptadores.has(id) && (!h.length || h.includes(id)); };
function obtener(id) {
  if (!habilitada(id)) {
    const ids = listar().map((x) => x.id).join(', ') || 'ninguna';
    throw new ErrorPasarela({ codigo: 'pasarela_desconocida', mensaje: `La pasarela «${id}» no existe o no está habilitada. Usá una de: ${ids}.`, campo: 'pasarela' });
  }
  return adaptadores.get(id);
}
const listar = () => [...adaptadores.values()].filter((a) => habilitada(a.id)).map((a) => ({ id: a.id, nombre: a.nombre, capacidades: a.capacidades(), campos: camposPublicos(a) }));
// Campos que se cargan a mano (para armar el formulario sin escribirlos en el panel). Sin los internos ni los formatos.
const camposPublicos = (a) => (a.camposCredenciales ? a.camposCredenciales() : []).filter((c) => !c.interno)
  .map((c) => ({ campo: c.campo, etiqueta: c.etiqueta || c.campo, obligatorio: !!c.obligatorio, secreto: !!c.secreto, ...(c.ayuda ? { ayuda: c.ayuda } : {}) }));

// Pasarelas incluidas en esta versión. Se registran al cargar el módulo (los tests pueden limpiar y registrar dobles).
function registrarIncluidas() {
  if (!adaptadores.has('mercadopago')) registrar(require('./mercadopago')());
  if (!adaptadores.has('mobbex')) registrar(require('./mobbex')());
  if (!adaptadores.has('getnet')) registrar(require('./getnet')());
}
const limpiar = () => adaptadores.clear();

module.exports = { registrar, obtener, listar, registrarIncluidas, limpiar, CONTRATO };
