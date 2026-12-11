// Traducción de los códigos de estado de Mobbex (status.code) a los estados unificados (docs/INTERFAZ-PASARELAS.md §4.2).
// El código original se conserva siempre en el cobro normalizado (estadoOriginal / detalleOriginal).
const redondeo = (n) => Math.round(Number(n || 0) * 100) / 100;

const PENDIENTE = [0, 1, 2, 100, 210, 800];
const APROBADO = [4, 200, 201, 299, 300, 301, 302, 303];
const RECHAZADO = [400, 403, 500, 604, 610, ...Array.from({ length: 10 }, (_, i) => 410 + i)];
const VENCIDO = [401, 402];

// Devuelve { estado, desconocido?, mantener?, anulacion?, motivo? }.
// - mantener: 600 (cancelación en proceso) y 603 (desconocido) no cambian el estado del cobro; el servicio conserva el anterior y reconsulta.
// - anulacion: 601 es la anulación del mismo día; el servicio la aplica como «cancelado» si el cobro no estaba cobrado y «reintegrado» si estaba aprobado.
function estadoMobbex(codigo, { importe = 0, reintegrado = 0 } = {}) {
  const c = Number(codigo);
  if (codigo == null || codigo === '' || Number.isNaN(c)) return { estado: 'pendiente', desconocido: true };
  if (PENDIENTE.includes(c)) return { estado: 'pendiente' };
  if (c === 3) return { estado: 'autorizado' };
  if (APROBADO.includes(c)) {
    if (redondeo(reintegrado) > 0) return { estado: redondeo(reintegrado) + 0.004 >= redondeo(importe) ? 'reintegrado' : 'reintegro_parcial' };
    return { estado: 'aprobado' };
  }
  if (RECHAZADO.includes(c)) return { estado: 'rechazado' };
  if (VENCIDO.includes(c)) return { estado: 'cancelado', motivo: 'vencido' };
  if (c === 600) return { estado: 'pendiente', mantener: true };
  if (c === 601) return { estado: 'cancelado', anulacion: true };
  if (c === 602) return { estado: 'reintegrado' };
  if (c === 605) return { estado: 'reintegro_parcial' };
  if (c === 603) return { estado: 'pendiente', mantener: true, desconocido: true };
  return { estado: 'pendiente', desconocido: true };
}

// Mejor intento de un mismo cobro (§4.1): el mismo criterio que Mercado Pago
const { mejorIntento } = require('../mercadopago/estados');

module.exports = { estadoMobbex, mejorIntento, redondeo };
