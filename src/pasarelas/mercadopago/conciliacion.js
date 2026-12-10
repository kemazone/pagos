// Conciliación con Mercado Pago (de gestión de bienes, simplificada para cobros de API): cruza los pagos que informa la cuenta
// contra los cobros del suscriptor y devuelve las diferencias. Función pura: el servicio de conciliación trae los datos y registra los eventos.
// pagos: cobros normalizados de listarPagos(); cobros: { id, idExterno, referencia, estado, importe }
const { redondeo } = require('./estados');
const TOL = 0.01;
// Movimientos de la cuenta que no son cobros (reservas, beneficios, inversiones, pagos a sí misma)
const propio = (p) => { const c = p.crudo || {}; return /^POTS\d|^loyal_/i.test(String(p.referencia || '')) || c.operation_type === 'investment' || (c.payer && c.collector_id != null && c.payer.id === c.collector_id); };

function clasificar({ pagos = [], cobros = [] }) {
  const porRef = new Map(), porPago = new Map(), usados = new Set(), items = [];
  for (const c of cobros) { if (c.referencia) porRef.set(String(c.referencia), c); if (c.idExterno) porPago.set(String(c.idExterno), c); if (c.idPago) porPago.set(String(c.idPago), c); }
  for (const p of pagos) {
    const c = porPago.get(p.idExterno) || (p.referencia && porRef.get(String(p.referencia)));
    if (!c) {
      if (p.estado === 'aprobado' && !propio(p)) items.push({ tipo: 'solo_pasarela', idExterno: p.idExterno, referencia: p.referencia, importePasarela: p.importe, estadoPasarela: p.estado, motivo: 'Mercado Pago informa un pago aprobado que no corresponde a ningún cobro' });
      continue;
    }
    usados.add(c.id);
    const d = { cobroId: c.id, idExterno: p.idExterno, referencia: p.referencia, importePasarela: p.importe, importeSistema: redondeo(c.importe), estadoPasarela: p.estado, estadoSistema: c.estado }, motivos = [];
    if (p.estado !== c.estado) motivos.push(`Mercado Pago lo informa ${p.estado} y el cobro figura ${c.estado}`);
    if (p.estado === 'aprobado' && Math.abs(p.importe - d.importeSistema) > TOL) motivos.push(`El importe difiere: Mercado Pago ${p.importe}, cobro ${d.importeSistema}`);
    items.push(motivos.length ? { ...d, tipo: 'diferencia', motivo: motivos.join('. '), estadoCorrecto: p.estado } : { ...d, tipo: 'ok' });
  }
  for (const c of cobros) if (!usados.has(c.id) && ['aprobado', 'reintegro_parcial'].includes(c.estado)) items.push({ tipo: 'solo_sistema', cobroId: c.id, referencia: c.referencia, importeSistema: redondeo(c.importe), estadoSistema: c.estado, motivo: 'El cobro figura aprobado pero Mercado Pago no informa ese pago en el rango' });
  return items;
}
const resumir = (items) => ({ conciliados: items.filter((i) => i.tipo === 'ok').length, diferencias: items.filter((i) => i.tipo === 'diferencia').length,
  soloPasarela: items.filter((i) => i.tipo === 'solo_pasarela').length, soloSistema: items.filter((i) => i.tipo === 'solo_sistema').length });

module.exports = { clasificar, resumir };
