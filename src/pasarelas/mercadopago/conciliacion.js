// Conciliación con Mercado Pago (de gestión de bienes, simplificada para cobros de API): cruza los pagos que informa la cuenta
// contra los cobros del suscriptor y devuelve las diferencias. Función pura: el servicio de conciliación trae los datos y registra los eventos.
// pagos: CobroPasarela de listarPagos() (referencia = id del cobro); cobros: { id, idExterno, estado, importe } del suscriptor
const { redondeo, mejorIntento } = require('./estados');
const TOL = 0.01;
// Movimientos de la cuenta que no son cobros (reservas, beneficios, inversiones, pagos a sí misma)
const propio = (p) => { const c = p.crudo || {}; return /^POTS\d|^loyal_/i.test(String(p.referencia || '')) || c.operation_type === 'investment' || (c.payer && c.collector_id != null && c.payer.id === c.collector_id); };

function clasificar({ pagos = [], cobros = [] }) {
  const porRef = new Map(), porPago = new Map(), usados = new Set(), items = [];
  for (const c of cobros) { porRef.set(String(c.id), c); if (c.idExterno) porPago.set(String(c.idExterno), c); }
  const porCobro = new Map(); // un checkout puede tener varios intentos: se compara el mejor (§4.1)
  for (const p of pagos) {
    const c = porPago.get(p.idExterno) || (p.referencia && porRef.get(String(p.referencia)));
    if (!c) {
      if (p.estado === 'aprobado' && !propio(p)) items.push({ tipo: 'solo_pasarela', idExterno: p.idExterno, referencia: p.referencia, importePasarela: p.importe, estadoPasarela: p.estado, motivo: 'Mercado Pago informa un pago aprobado que no corresponde a ningún cobro' });
      continue;
    }
    porCobro.set(c, [...(porCobro.get(c) || []), p]);
  }
  for (const [c, intentos] of porCobro) {
    const p = mejorIntento(intentos);
    usados.add(c.id);
    const d = { cobroId: c.id, idExterno: p.idExterno, referencia: p.referencia, importePasarela: p.importe, importeSistema: redondeo(c.importe), estadoPasarela: p.estado, estadoSistema: c.estado }, motivos = [];
    if (p.estado !== c.estado) motivos.push(`Mercado Pago lo informa ${p.estado} y el cobro figura ${c.estado}`);
    if (p.estado === 'aprobado' && Math.abs(p.importe - d.importeSistema) > TOL) motivos.push(`El importe difiere: Mercado Pago ${p.importe}, cobro ${d.importeSistema}`);
    items.push(motivos.length ? { ...d, tipo: 'diferencia', motivo: motivos.join('. '), estadoCorrecto: p.estado } : { ...d, tipo: 'ok' });
  }
  for (const c of cobros) if (!usados.has(c.id) && ['aprobado', 'reintegro_parcial'].includes(c.estado)) items.push({ tipo: 'solo_sistema', cobroId: c.id, referencia: String(c.id), importeSistema: redondeo(c.importe), estadoSistema: c.estado, motivo: 'El cobro figura aprobado pero Mercado Pago no informa ese pago en el rango' });
  return items;
}
const resumir = (items) => ({ conciliados: items.filter((i) => i.tipo === 'ok').length, diferencias: items.filter((i) => i.tipo === 'diferencia').length,
  soloPasarela: items.filter((i) => i.tipo === 'solo_pasarela').length, soloSistema: items.filter((i) => i.tipo === 'solo_sistema').length });

module.exports = { clasificar, resumir };
