// Cómo se ve un cobro y un evento hacia afuera (API y webhooks salientes). docs/GUIA-API.md §1: id propio, pasarela e idExterno.
const num = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100);
const fecha = (f) => (f ? new Date(f).toISOString() : null);
const leerJson = (t) => { if (t === null || t === undefined || t === '') return null; if (typeof t === 'object') return t; try { return JSON.parse(t); } catch { return null; } };
const plano = (x) => (x && typeof x.get === 'function' ? x.get({ plain: true }) : { ...x });

function cobro(c) {
  c = plano(c);
  return {
    id: c.id, pasarela: c.pasarela, ambiente: c.ambiente, idExterno: c.idExterno || null, idCheckout: c.idCheckout || null,
    referencia: c.referenciaSuscriptor || null, descripcion: c.descripcion || null,
    importe: num(c.importe), moneda: c.moneda, modo: c.modo, captura: c.captura,
    estado: c.estado, estadoOriginal: c.estadoOriginal || null, detalleOriginal: c.detalleOriginal || null,
    importeCapturado: num(c.importeCapturado) || 0, importeReintegrado: num(c.importeReintegrado) || 0,
    medioPago: leerJson(c.medioPago), pagador: leerJson(c.pagador),
    urlPago: c.urlPago || null, qr: c.qr || null, venceEn: fecha(c.venceEn), vencimientoAutorizacion: fecha(c.vencimientoAutorizacion),
    incierto: !!c.incierto, version: c.version, metadatos: leerJson(c.metadatos),
    creadoEn: fecha(c.createdAt), actualizadoEn: fecha(c.updatedAt), ultimaConsultaEn: fecha(c.ultimaConsultaEn),
  };
}
function evento(e) {
  e = plano(e);
  return {
    id: String(e.id), secuencia: e.secuencia, tipo: e.tipo, origen: e.origen, actor: e.actor || null,
    estadoAnterior: e.estadoAnterior || null, estadoNuevo: e.estadoNuevo || null, estadoOriginal: e.estadoOriginal || null, detalleOriginal: e.detalleOriginal || null,
    importe: num(e.importe), idExterno: e.idExterno || null, transicionAtipica: !!e.transicionAtipica, estadoDesconocido: !!e.estadoDesconocido,
    datosPasarela: leerJson(e.datosPasarela), creadoEn: fecha(e.createdAt),
  };
}
module.exports = { cobro, evento, leerJson, plano, num };
