// Errores de Mercado Pago traducidos al formato común de pasarelas: { status, codigo, mensaje, reintentable, detallePasarela }.
// Provisorio hasta que la interfaz común publique ErrorPasarela: se reemplaza por esa clase sin cambiar los códigos.
class ErrorPasarela extends Error {
  constructor({ status = 502, codigo = 'pasarela_no_disponible', mensaje, reintentable = false, detallePasarela = null, campo = null }) {
    super(mensaje);
    Object.assign(this, { status, codigo, mensaje, reintentable, detallePasarela, campo, pasarela: 'mercadopago' });
  }
}
const err = (codigo, mensaje, extra = {}) => new ErrorPasarela({ codigo, mensaje, ...extra });

// Traduce una respuesta HTTP con error de Mercado Pago. El detalle original va en detallePasarela (nunca lleva el token).
function desdeHttp(http, json = {}) {
  const e0 = (json.errors && json.errors[0]) || {};
  const motivo = [e0.code, e0.message || json.message || json.error].filter(Boolean).join(' · ') || 'sin detalle';
  const det = { http, ...json };
  if (http === 401 || (http === 403 && /token|unauthorized|invalid/i.test(motivo)))
    return err('credenciales_invalidas', 'Mercado Pago rechazó el Access Token. Volvé a cargarlo o reconectá la cuenta en Pasarelas > Mercado Pago.', { status: 401, campo: 'accessToken', detallePasarela: det });
  if (http === 404) return err('cobro_no_encontrado', 'Mercado Pago no encuentra esa operación. Revisá el identificador.', { status: 404, detallePasarela: det });
  if (http === 409) return err('estado_no_permite_operacion', `Mercado Pago no permite la operación en el estado actual (${motivo}).`, { status: 409, detallePasarela: det });
  if (http === 429) return err('pasarela_no_disponible', 'Mercado Pago está limitando los pedidos. Reintentá en unos segundos.', { status: 429, reintentable: true, detallePasarela: det });
  if (http >= 500) return err('pasarela_no_disponible', 'Mercado Pago no está respondiendo bien. Reintentá en unos minutos.', { status: 502, reintentable: true, detallePasarela: det });
  return err('dato_invalido', `Mercado Pago rechazó el pedido: ${motivo}. Revisá los datos enviados.`, { status: 400, detallePasarela: det });
}

module.exports = { ErrorPasarela, err, desdeHttp };
