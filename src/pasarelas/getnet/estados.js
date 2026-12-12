// Traducción de los estados de Getnet a los estados unificados (docs/INTERFAZ-PASARELAS.md §4.2).
// Getnet usa mayúsculas en la API regional (APPROVED, DENIED, CANCELED…) y minúsculas en Web Checkout (pending, paid, authorized…):
// se comparan sin distinguir. El estado original se conserva siempre en el cobro normalizado.
const redondeo = (n) => Math.round(Number(n || 0) * 100) / 100;

const PENDIENTE = ['pending', 'processing', 'created', 'waiting', 'in_process', 'accepted', 'open'];
const APROBADO = ['approved', 'captured', 'confirmed', 'paid', 'success', 'succeeded'];
const RECHAZADO = ['denied', 'error', 'failed', 'rejected', 'declined', 'not_authorized'];
const CANCELADO = ['canceled', 'cancelled'];
const VENCIDO = ['expired', 'reversed'];

// Devuelve { estado, desconocido?, motivo?, anulacion? }.
// - authorized: en Web Checkout (cobro en un paso) es un pago hecho → aprobado; en la API regional con preautorización → autorizado.
// - canceled: si el pago estaba cobrado es la anulación del mismo día → el servicio lo ve como reintegrado (anulacion: true).
// - refunded: reintegrado, o reintegro_parcial si se conoce un importe reintegrado menor al total.
function estadoGetnet(original, { unPaso = true, importe = 0, reintegrado = 0, cobrado = false } = {}) {
  const s = String(original ?? '').trim().toLowerCase();
  if (!s) return { estado: 'pendiente', desconocido: true };
  if (PENDIENTE.includes(s)) return { estado: 'pendiente' };
  if (s === 'authorized') return { estado: unPaso ? 'aprobado' : 'autorizado' };
  if (APROBADO.includes(s)) {
    if (redondeo(reintegrado) > 0) return { estado: redondeo(reintegrado) + 0.004 >= redondeo(importe) ? 'reintegrado' : 'reintegro_parcial' };
    return { estado: 'aprobado' };
  }
  if (RECHAZADO.includes(s)) return { estado: 'rechazado' };
  if (CANCELADO.includes(s)) return cobrado ? { estado: 'reintegrado', anulacion: true } : { estado: 'cancelado' };
  if (s === 'refunded') return { estado: redondeo(reintegrado) > 0 && redondeo(reintegrado) + 0.004 < redondeo(importe) ? 'reintegro_parcial' : 'reintegrado' };
  if (s === 'partially_refunded' || s === 'partial_refunded') return { estado: 'reintegro_parcial' };
  if (VENCIDO.includes(s)) return { estado: 'cancelado', motivo: 'vencido' };
  if (s === 'chargeback' || s === 'chargeback_needs_response' || s === 'in_dispute') return { estado: 'en_disputa' };
  return { estado: 'pendiente', desconocido: true };
}

// Estados de un pago que ya movió dinero (para decidir si un «canceled» es anulación o cancelación)
const COBRADOS = ['authorized', ...APROBADO, 'refunded', 'partially_refunded'];
const fueCobrado = (s) => COBRADOS.includes(String(s || '').toLowerCase());

const { mejorIntento } = require('../mercadopago/estados');

module.exports = { estadoGetnet, fueCobrado, mejorIntento, redondeo };
