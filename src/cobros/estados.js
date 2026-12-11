// Estados unificados del cobro y transiciones esperadas (docs/INTERFAZ-PASARELAS.md §4).
// La pasarela es la fuente de verdad: una transición inesperada se aplica igual y queda marcada en el evento.
const ESTADOS = ['pendiente', 'autorizado', 'aprobado', 'rechazado', 'cancelado', 'reintegro_parcial', 'reintegrado', 'en_disputa', 'contracargo'];
const TRANSICIONES = {
  pendiente: ['autorizado', 'aprobado', 'rechazado', 'cancelado'],
  autorizado: ['aprobado', 'cancelado'],
  aprobado: ['reintegro_parcial', 'reintegrado', 'en_disputa'],
  reintegro_parcial: ['reintegro_parcial', 'reintegrado', 'en_disputa'],
  en_disputa: ['aprobado', 'reintegrado', 'contracargo'],
  rechazado: [], cancelado: [], reintegrado: [], contracargo: [],
};
const esperada = (de, a) => de === a || (TRANSICIONES[de] || []).includes(a);

// Mejor intento entre varios de un mismo checkout (§4.1): aprobado > autorizado > pendiente > rechazado; a igual estado, el más nuevo
const PRIORIDAD = { contracargo: 7, en_disputa: 6, reintegrado: 5, reintegro_parcial: 5, aprobado: 5, autorizado: 4, pendiente: 3, rechazado: 2, cancelado: 1 };
const mejorIntento = (intentos = []) => intentos.slice().sort((a, b) => (PRIORIDAD[b.estado] || 0) - (PRIORIDAD[a.estado] || 0)
  || new Date(b.fechaCreacion || 0) - new Date(a.fechaCreacion || 0))[0] || null;

// Qué operaciones admite cada estado (para responder 409 antes de llamar a la pasarela)
const PERMITE = { captura: ['autorizado'], cancelacion: ['pendiente', 'autorizado'], reintegro: ['aprobado', 'reintegro_parcial'] };

module.exports = { ESTADOS, TRANSICIONES, esperada, mejorIntento, PERMITE };
