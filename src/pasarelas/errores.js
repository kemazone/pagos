// Error común de los adaptadores de pasarela (docs/INTERFAZ-PASARELAS.md §5).
// mensaje dice qué hacer, en español; detallePasarela lleva la respuesta original saneada (sin tokens).
const HTTP = {
  credenciales_invalidas: 422, operacion_no_soportada: 422, estado_no_permite_operacion: 409, importe_invalido: 400, dato_invalido: 400,
  cobro_no_encontrado: 404, pasarela_no_disponible: 502, pasarela_tiempo_agotado: 504, limite_pasarela: 429, pasarela_desconocida: 400,
};
const REINTENTABLE = new Set(['pasarela_no_disponible', 'pasarela_tiempo_agotado', 'limite_pasarela']);

class ErrorPasarela extends Error {
  constructor({ codigo, mensaje, pasarela = null, campo = null, detallePasarela = null, status, reintentable }) {
    super(mensaje);
    this.name = 'ErrorPasarela';
    Object.assign(this, { codigo, mensaje, pasarela, campo, detallePasarela, status: status || HTTP[codigo] || 502, reintentable: reintentable ?? REINTENTABLE.has(codigo) });
  }
  toJSON() { const { codigo, mensaje, campo, pasarela, detallePasarela } = this; return { codigo, mensaje, ...(campo ? { campo } : {}), ...(pasarela ? { pasarela } : {}), ...(detallePasarela ? { detallePasarela } : {}) }; }
}
// Fábrica con la pasarela fija: const err = fabrica('mercadopago'); throw err('dato_invalido', '…', { campo: 'importe' })
const fabrica = (pasarela) => (codigo, mensaje, extra = {}) => new ErrorPasarela({ codigo, mensaje, pasarela, ...extra });

// Quita de un objeto todo lo que parezca un secreto o un número de tarjeta (para detallePasarela, eventos y logs)
const CLAVES_SECRETAS = /token|secret|password|clave|authorization|api[-_]?key|card_number|security_code|cvv/i;
function sanear(v, prof = 0) {
  if (prof > 8 || v == null) return v;
  if (typeof v === 'string') return v.replace(/\b\d{13,19}\b/g, '[número oculto]');
  if (Array.isArray(v)) return v.map((x) => sanear(x, prof + 1));
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, CLAVES_SECRETAS.test(k) && x != null ? '***' : sanear(x, prof + 1)]));
  return v;
}

module.exports = { ErrorPasarela, fabrica, sanear, HTTP };
