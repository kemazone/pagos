// Traducción de los estados de Mercado Pago a los estados unificados (docs/INTERFAZ-PASARELAS.md §4.2).
// El estado original se conserva siempre en el cobro normalizado (estadoOriginal / detalleOriginal).
const redondeo = (n) => Math.round(Number(n || 0) * 100) / 100;

// Pagos (/v1/payments)
const PAGO = {
  pending: 'pendiente', in_process: 'pendiente', authorized: 'autorizado', approved: 'aprobado', rejected: 'rechazado',
  cancelled: 'cancelado', refunded: 'reintegrado', in_mediation: 'en_disputa', charged_back: 'contracargo',
};
// Devuelve { estado, desconocido }: un código nuevo no rompe, queda pendiente y marcado para revisar
function estadoPago(p = {}) {
  const base = PAGO[p.status];
  if (!base) return { estado: 'pendiente', desconocido: true };
  const reintegrado = redondeo(p.transaction_amount_refunded);
  if (base === 'aprobado' && reintegrado > 0) return { estado: reintegrado + 0.004 >= redondeo(p.transaction_amount) ? 'reintegrado' : 'reintegro_parcial', desconocido: false };
  return { estado: base, desconocido: false };
}
// Mejor intento de varios pagos de un mismo checkout: aprobado > autorizado > pendiente > rechazado (§4.1)
const PRIORIDAD = { contracargo: 7, en_disputa: 6, reintegrado: 5, reintegro_parcial: 5, aprobado: 5, autorizado: 4, pendiente: 3, rechazado: 2, cancelado: 1 };
const mejorIntento = (cobros) => cobros.slice().sort((a, b) => (PRIORIDAD[b.estado] || 0) - (PRIORIDAD[a.estado] || 0) || new Date(b.fechaCreacion || 0) - new Date(a.fechaCreacion || 0))[0] || null;

module.exports = { estadoPago, mejorIntento, redondeo, PAGO };
