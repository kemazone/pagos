// Traducción de los estados de Mercado Pago a los estados unificados del cobro (docs/INTERFAZ-PASARELAS.md).
// El estado original se conserva siempre en el cobro normalizado (estadoOriginal / detalleOriginal).
const redondeo = (n) => Math.round(Number(n || 0) * 100) / 100;

// Pagos (/v1/payments): https://www.mercadopago.com.ar/developers/es/reference/payments/_payments_id/get
const PAGO = {
  pending: 'pendiente', in_process: 'pendiente', in_mediation: 'en_disputa', authorized: 'autorizado',
  approved: 'aprobado', rejected: 'rechazado', cancelled: 'cancelado', refunded: 'reintegrado', charged_back: 'contracargo',
};
function estadoPago(p = {}) {
  const base = PAGO[p.status] || 'pendiente';
  const reintegrado = redondeo(p.transaction_amount_refunded);
  // un pago aprobado con parte devuelta es un reintegro parcial
  if (base === 'aprobado' && reintegrado > 0) return reintegrado + 0.004 >= redondeo(p.transaction_amount) ? 'reintegrado' : 'reintegro_parcial';
  return base;
}

// Órdenes (/v1/orders, QR y Point)
const ORDEN = {
  created: 'pendiente', processing: 'pendiente', action_required: 'pendiente', at_terminal: 'pendiente',
  processed: 'aprobado', canceled: 'cancelado', expired: 'cancelado', failed: 'rechazado', refunded: 'reintegrado',
};
function estadoOrden(o = {}) {
  if (o.status === 'refunded' || o.status === 'processed') {
    if (o.status_detail === 'partially_refunded') return 'reintegro_parcial';
    if (o.status_detail === 'in_review' || o.status_detail === 'chargeback') return o.status_detail === 'chargeback' ? 'contracargo' : 'en_disputa';
  }
  return ORDEN[o.status] || 'pendiente';
}

module.exports = { estadoPago, estadoOrden, redondeo, PAGO, ORDEN };
