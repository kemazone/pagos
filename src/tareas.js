// Tareas en segundo plano (docs/INTERFAZ-PASARELAS.md §12), en el mismo proceso que la API: sin broker externo, las colas son
// las propias tablas.
//   - cada TAREAS_CADA_SEG (5 por defecto): avisos de pasarelas pendientes o con reintento vencido, y entregas de webhooks salientes
//   - cada CONCILIACION_CADA_MIN (15 por defecto): conciliación de cobros con la pasarela
// TAREAS=0 las apaga (por ejemplo si hay dos instancias y solo una debe correrlas; igual cada fila se «toma» antes de procesarla).
const cobros = require('./cobros');
const salientes = require('./webhooks-salientes');

function crear({ cadaMs = (Number(process.env.TAREAS_CADA_SEG) || 5) * 1000, conciliarCadaMs = (Number(process.env.CONCILIACION_CADA_MIN) || 15) * 60e3 } = {}) {
  const timers = [];
  let enCurso = false, conciliando = false;
  async function ciclo() {
    if (enCurso) return; enCurso = true;
    try { await cobros.procesarWebhooksPendientes(); await salientes.entregarPendientes(); } catch (e) { console.error('Tareas: ', e.message || e); } finally { enCurso = false; }
  }
  async function conciliacion() {
    if (conciliando) return; conciliando = true;
    try { const n = await cobros.conciliar(); if (n) console.log(`Conciliación: ${n} cobros revisados`); } catch (e) { console.error('Conciliación: ', e.message || e); } finally { conciliando = false; }
  }
  return {
    iniciar() { timers.push(setInterval(ciclo, cadaMs), setInterval(conciliacion, conciliarCadaMs)); timers.forEach((t) => t.unref && t.unref()); return this; },
    detener() { timers.splice(0).forEach(clearInterval); },
    ciclo, conciliacion,
  };
}
module.exports = { crear };
