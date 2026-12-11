// Base en memoria mínima para probar los módulos sin servidor de base de datos (tomado de gestión de bienes).
// Agregados: limit en findAll, Op.gt, y aislamiento por suscriptor (aislado: true) que imita los hooks de src/tenant.js
// usando el contexto real (AsyncLocalStorage); los hooks en sí se prueban en tenant.test.js.
const path = require('path');
const { Op } = require('sequelize');
const igual = (a, b) => (a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : (a ?? null) === (b ?? null));
const coincide = (fila, where = {}) => (!where[Op.or] || where[Op.or].some((w) => coincide(fila, w))) && (!where[Op.and] || where[Op.and].every((w) => coincide(fila, w)))
  && Object.entries(where).every(([k, v]) => {
    if (Array.isArray(v)) return v.includes(fila[k]);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ([Op.gte, Op.lt, Op.gt, Op.lte].some((o) => v[o] !== undefined)) return (v[Op.gte] === undefined || fila[k] >= v[Op.gte]) && (v[Op.lt] === undefined || fila[k] < v[Op.lt]) && (v[Op.gt] === undefined || fila[k] > v[Op.gt]) && (v[Op.lte] === undefined || fila[k] <= v[Op.lte]);
      if (v[Op.in]) return v[Op.in].includes(fila[k]);
      if (v[Op.ne] !== undefined) return fila[k] !== v[Op.ne];
    }
    return igual(fila[k], v);
  });
// order: [['campo', 'ASC'|'DESC'], …]
const ordenar = (filas, order) => (!order ? filas : filas.slice().sort((a, b) => { for (const [k, d] of order) { const x = a[k] instanceof Date ? +a[k] : a[k], y = b[k] instanceof Date ? +b[k] : b[k]; if (x < y) return d === 'DESC' ? 1 : -1; if (x > y) return d === 'DESC' ? -1 : 1; } return 0; }));
let seq = 0;
const modelo = (nombre, defaults = {}, { aislado = false, unicos = [] } = {}) => {
  const filas = [];
  const tenant = aislado ? require('../src/tenant') : null;
  const contexto = () => { if (!aislado) return null; const c = tenant.contexto(); if (c && c.sistema) return null; if (c && c.suscriptorId) return c.suscriptorId; throw Object.assign(new Error(`Operación sin suscriptor activo sobre ${nombre}`), { status: 500, codigo: 'sin_suscriptor' }); };
  const w = (where = {}) => { const id = contexto(); return id ? { ...where, SuscriptorId: id } : where; };
  const envolver = (o) => Object.defineProperties(o, { destroy: { value: async () => { filas.splice(filas.indexOf(o), 1); }, enumerable: false }, update: { value: async (v) => { Object.assign(o, v); return o; }, enumerable: false }, toJSON: { value: () => ({ ...o }), enumerable: false } });
  const M = { name: nombre, nombre, filas,
    create: async (d) => {
      const id = contexto(), ahora = new Date(), o = envolver({ id: ++seq, createdAt: ahora, updatedAt: ahora, ...defaults, ...d });
      if (id) { if (o.SuscriptorId !== undefined && o.SuscriptorId !== id) throw Object.assign(new Error('No se pueden crear datos para otro suscriptor'), { status: 403 }); o.SuscriptorId = id; }
      for (const cols of unicos) if (filas.some((f) => cols.every((c) => f[c] === o[c]))) throw Object.assign(new Error('duplicado'), { name: 'SequelizeUniqueConstraintError', errors: [{ path: cols.join(',') }] });
      filas.push(o); return o;
    },
    findAll: async ({ where, limit, order } = {}) => { const r = ordenar(filas.filter((f) => coincide(f, w(where))), order); return limit ? r.slice(0, limit) : r; },
    findOne: async ({ where, order } = {}) => ordenar(filas.filter((f) => coincide(f, w(where))), order)[0] || null,
    findByPk: async (id) => filas.find((f) => String(f.id) === String(id) && coincide(f, w())) || null,
    count: async ({ where } = {}) => filas.filter((f) => coincide(f, w(where))).length,
    update: async (v, { where } = {}) => { const r = filas.filter((f) => coincide(f, w(where))); r.forEach((f) => Object.assign(f, v)); return [r.length]; },
    destroy: async ({ where } = {}) => { for (let i = filas.length - 1; i >= 0; i--) if (coincide(filas[i], w(where))) filas.splice(i, 1); },
  };
  return M;
};
// Reemplaza módulos por dobles: mapa { rutaAbsolutaSinExtension | nombreDePaquete: objeto }
const instalar = (mapa) => {
  const Module = require('module'), orig = Module._load;
  Module._load = function (req, parent, ...r) { const k = req.startsWith('.') ? path.resolve(path.dirname(parent.filename), req) : req; if (mapa[k]) return mapa[k]; return orig.call(this, req, parent, ...r); };
};
// Entidades del orquestador en memoria (mismos nombres que src/entities)
const entidades = () => ({
  Suscriptor: modelo('Suscriptor', { activo: true }),
  Usuario: modelo('Usuario', { activo: true, esSuperAdmin: false }),
  UsuarioSuscriptor: modelo('UsuarioSuscriptor', { rol: 'OPERADOR', activo: true }, { aislado: true }),
  ApiKey: modelo('ApiKey', { revocadaEn: null, ultimoUso: null }, { aislado: true, unicos: [['hash']] }),
  PedidoIdempotente: modelo('PedidoIdempotente', {}, { aislado: true, unicos: [['SuscriptorId', 'clave']] }),
  Cobro: modelo('Cobro', { estado: 'pendiente', importeCapturado: 0, importeReintegrado: 0, incierto: false, version: 0 }, { aislado: true }),
  EventoCobro: modelo('EventoCobro', { transicionAtipica: false, estadoDesconocido: false }, { aislado: true, unicos: [['CobroId', 'secuencia']] }),
  Operacion: modelo('Operacion', { estado: 'pendiente' }, { aislado: true, unicos: [['SuscriptorId', 'claveIdempotencia']] }),
  WebhookEntrante: modelo('WebhookEntrante', { estado: 'recibido', intentos: 0 }, { aislado: true, unicos: [['pasarela', 'hashCuerpo']] }),
  DestinoWebhook: modelo('DestinoWebhook', { activo: true }, { aislado: true }),
  EntregaWebhook: modelo('EntregaWebhook', { estado: 'pendiente', intentos: 0 }, { aislado: true }),
  CredencialPasarela: modelo('CredencialPasarela', { origen: 'manual', estado: 'activa', ultimaPruebaEn: null, ultimoError: null }, { aislado: true, unicos: [['SuscriptorId', 'pasarela', 'ambiente'], ['tokenWebhookHash']] }),
});
module.exports = { modelo, instalar, entidades, Op };
