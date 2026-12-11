// Validación de la firma de los webhooks de Mercado Pago (encabezado x-signature: ts=…,v1=…).
// Manifiesto firmado: id:<data.id>;request-id:<x-request-id>;ts:<ts>;  (el id alfanumérico se firma en minúsculas)
const crypto = require('crypto');
const TOLERANCIA_MS = 10 * 60 * 1000; // firmas más viejas se rechazan (reenvío de una notificación capturada)

function validarFirma(secret, { query = {}, headers = {}, body = {} } = {}, ahora = Date.now()) {
  const r = (valido, motivo) => (valido ? { valido: true } : { valido: false, motivo });
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const partes = Object.fromEntries(String(h['x-signature'] || '').split(',').map((p) => p.trim().split('=')).filter((x) => x.length === 2));
  if (!secret) return r(false, 'Falta la clave secreta de webhooks');
  if (!partes.ts || !partes.v1) return r(false, 'El aviso no trae el encabezado x-signature');
  const ts = Number(partes.ts), tsMs = ts < 1e12 ? ts * 1000 : ts; // MP envía segundos o milisegundos según el producto
  if (!Number.isFinite(tsMs) || Math.abs(ahora - tsMs) > TOLERANCIA_MS) return r(false, 'La firma está vencida (más de 10 minutos)');
  const id = String(query['data.id'] ?? (body && body.data && body.data.id) ?? ''), reqId = String(h['x-request-id'] || '');
  const candidatos = [...new Set([/^[a-z0-9]+$/i.test(id) ? id.toLowerCase() : id, id])];
  const ok = candidatos.some((i) => {
    const esperado = Buffer.from(crypto.createHmac('sha256', secret).update(`id:${i};request-id:${reqId};ts:${partes.ts};`).digest('hex')), recibido = Buffer.from(String(partes.v1));
    return esperado.length === recibido.length && crypto.timingSafeEqual(esperado, recibido);
  });
  return r(ok, 'La firma no coincide');
}
module.exports = { validarFirma, TOLERANCIA_MS };
