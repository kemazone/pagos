// Entidades (tablas). Suscriptor y Usuario son globales; todo lo demás pertenece a un suscriptor (columna SuscriptorId) y queda
// protegido automáticamente por src/tenant.js (filtro, sellado y validación de referencias en cada consulta).
// Para agregar una tabla con datos de un suscriptor, usar tdef(): nunca def() directo.
const { DataTypes: T } = require('sequelize');
const s = require('../config/db');
const tenant = require('../tenant');

const def = (n, a, o = {}) => s.define(n, a, { tableName: n.toLowerCase(), ...o });
const str = () => ({ type: T.STRING, allowNull: false });
const bool = (d) => ({ type: T.BOOLEAN, allowNull: false, defaultValue: d });
// SQL Server rechaza varias rutas de cascada: todas las FK sin acciones en cascada (igual que gestión de bienes)
const NA = { onDelete: 'NO ACTION', onUpdate: 'NO ACTION' };

// Suscriptor: quien contrata el servicio y opera con sus propias credenciales de pasarela. Lo habilita la plataforma.
const Suscriptor = def('Suscriptor', { nombre: str(), cuit: { type: T.STRING }, activo: bool(true) });

const PROTEGIDOS = new Set();
const tdef = (n, a, o) => { const M = def(n, a, o); M.belongsTo(Suscriptor, { foreignKey: { name: tenant.CAMPO, allowNull: false }, ...NA }); tenant.proteger(M, PROTEGIDOS); return M; };

// Usuario del panel: identidad global; pertenece a uno o varios suscriptores (UsuarioSuscriptor)
const Usuario = def('Usuario', { usuario: { ...str(), unique: true }, claveHash: str(), nombre: { type: T.STRING }, activo: bool(true),
  esSuperAdmin: bool(false) }); // administra la plataforma: habilita o deshabilita suscriptores (no ve sus datos de negocio)

// Pertenencia de un usuario a un suscriptor, con su rol: ADMIN (todo, incluidas API keys) | OPERADOR (consulta y opera cobros)
const UsuarioSuscriptor = tdef('UsuarioSuscriptor', { rol: { ...str(), defaultValue: 'OPERADOR' }, activo: bool(true) });
UsuarioSuscriptor.belongsTo(Usuario, { foreignKey: 'UsuarioId', ...NA });

// API key de un suscriptor para sus integraciones. Se guarda solo el hash (ver src/seguridad/apikeys.js)
const ApiKey = tdef('ApiKey', { nombre: str(), ambiente: str(), prefijo: str(), hash: { type: T.STRING(64), allowNull: false, unique: true },
  revocadaEn: { type: T.DATE }, ultimoUso: { type: T.DATE } });
ApiKey.belongsTo(Usuario, { as: 'creadaPor', foreignKey: 'creadaPorId', ...NA });

// Respuesta guardada de un POST con Idempotency-Key (ver src/middleware/idempotencia.js)
const PedidoIdempotente = tdef('PedidoIdempotente', { clave: str(), ruta: str(), huella: { type: T.STRING(64), allowNull: false },
  estado: { type: T.INTEGER }, respuesta: { type: T.TEXT } }, { indexes: [{ unique: true, fields: [tenant.CAMPO, 'clave'] }] });

// Credenciales de un suscriptor para una pasarela y un ambiente (docs/INTERFAZ-PASARELAS.md §7). Ver src/credenciales.
// datosCifrados: JSON con los campos de la pasarela, cifrado con AES-256-GCM (src/seguridad/secretos.js). pista: texto enmascarado para mostrar.
// tokenWebhook: identifica la credencial en la URL de webhooks; se guarda su hash (para buscar) y cifrado (para armar la URL que se envía a la pasarela).
const CredencialPasarela = tdef('CredencialPasarela', {
  pasarela: str(), ambiente: str(), datosCifrados: { type: T.TEXT }, pista: { type: T.STRING },
  origen: { ...str(), defaultValue: 'manual' }, idCuentaPasarela: { type: T.STRING }, nombreCuentaPasarela: { type: T.STRING },
  tokenWebhookHash: { type: T.STRING(64), allowNull: false, unique: true }, tokenWebhookCifrado: { type: T.TEXT, allowNull: false },
  estado: { ...str(), defaultValue: 'activa' }, ultimaPruebaEn: { type: T.DATE }, ultimoError: { type: T.TEXT },
}, { tableName: 'credenciales_pasarela', indexes: [{ unique: true, fields: [tenant.CAMPO, 'pasarela', 'ambiente'] }] });

// ---- Cobros (docs/INTERFAZ-PASARELAS.md §7 y §9). Ver src/cobros. ----
// Importes en DECIMAL(18,2). Los campos JSON se guardan como texto (SQL Server no tiene tipo JSON).
const importe = (d) => ({ type: T.DECIMAL(18, 2), allowNull: d === undefined, ...(d !== undefined ? { defaultValue: d } : {}) });
const json = () => ({ type: T.TEXT });

// Cobro: la proyección del estado actual. id (UUID) es también la referencia externa en la pasarela; se deriva de la
// Idempotency-Key, así un reintento del suscriptor con la misma clave encuentra el mismo cobro. El estado solo cambia por un evento.
const Cobro = tdef('Cobro', {
  id: { type: T.UUID, primaryKey: true },
  pasarela: str(), ambiente: str(), modo: str(), captura: { ...str(), defaultValue: 'inmediata' },
  referenciaSuscriptor: { type: T.STRING(100) }, descripcion: { type: T.STRING(250) }, importe: importe(), moneda: { type: T.STRING(3), allowNull: false },
  idCheckout: { type: T.STRING }, idExterno: { type: T.STRING }, urlPago: { type: T.STRING(2000) }, qr: { type: T.TEXT }, venceEn: { type: T.DATE },
  estado: { ...str(), defaultValue: 'pendiente' }, estadoOriginal: { type: T.STRING }, detalleOriginal: { type: T.STRING },
  importeCapturado: importe(0), importeReintegrado: importe(0), medioPago: json(), pagador: json(), metadatos: json(),
  incierto: bool(false), version: { type: T.INTEGER, allowNull: false, defaultValue: 0 }, ultimaConsultaEn: { type: T.DATE },
  vencimientoAutorizacion: { type: T.DATE },
}, { tableName: 'cobros', indexes: [{ fields: [tenant.CAMPO, 'createdAt'] }, { fields: [tenant.CAMPO, 'referenciaSuscriptor'] }, { fields: ['CredencialId', 'idExterno'] }, { fields: ['estado', 'ultimaConsultaEn'] }] });
Cobro.belongsTo(CredencialPasarela, { foreignKey: 'CredencialId', ...NA });

// Registro inalterable de cada cambio de un cobro (§9): solo inserción. secuencia = versión del cobro después del evento.
const SOLO_INSERCION = () => { throw Object.assign(new Error('El registro de eventos no se modifica ni se borra'), { status: 500, codigo: 'evento_inalterable' }); };
const EventoCobro = tdef('EventoCobro', {
  secuencia: { type: T.INTEGER, allowNull: false }, tipo: str(), origen: str(), actor: { type: T.STRING },
  estadoAnterior: { type: T.STRING }, estadoNuevo: { type: T.STRING }, estadoOriginal: { type: T.STRING }, detalleOriginal: { type: T.STRING },
  importe: importe(), idExterno: { type: T.STRING }, datosPasarela: json(), WebhookEntranteId: { type: T.INTEGER },
  transicionAtipica: bool(false), estadoDesconocido: bool(false),
}, { tableName: 'eventos_cobro', updatedAt: false, indexes: [{ unique: true, fields: ['CobroId', 'secuencia'] }],
  hooks: { beforeUpdate: SOLO_INSERCION, beforeDestroy: SOLO_INSERCION, beforeBulkUpdate: SOLO_INSERCION, beforeBulkDestroy: SOLO_INSERCION } });
EventoCobro.belongsTo(Cobro, { foreignKey: { name: 'CobroId', allowNull: false }, ...NA });

// Capturas, reintegros y cancelaciones pedidas por el suscriptor. claveIdempotencia: la derivada que viaja a la pasarela (§8.2).
const Operacion = tdef('Operacion', {
  tipo: str(), importe: importe(), estado: { ...str(), defaultValue: 'pendiente' }, idExterno: { type: T.STRING },
  claveIdempotencia: { type: T.STRING(36), allowNull: false }, error: json(),
}, { tableName: 'operaciones', indexes: [{ unique: true, fields: [tenant.CAMPO, 'claveIdempotencia'] }] });
Operacion.belongsTo(Cobro, { foreignKey: { name: 'CobroId', allowNull: false }, ...NA });

// Avisos de las pasarelas, guardados antes de procesarlos (§10). Sirven de cola: el proceso de tareas toma los que vencen.
const WebhookEntrante = tdef('WebhookEntrante', {
  pasarela: str(), recibidoEn: { type: T.DATE, allowNull: false }, encabezados: json(), cuerpo: json(), aviso: json(),
  hashCuerpo: { type: T.STRING(64), allowNull: false }, firmaValida: bool(true), estado: { ...str(), defaultValue: 'recibido' },
  intentos: { type: T.INTEGER, allowNull: false, defaultValue: 0 }, proximoIntentoEn: { type: T.DATE }, error: { type: T.TEXT },
}, { tableName: 'webhooks_entrantes', indexes: [{ unique: true, fields: ['pasarela', 'hashCuerpo'] }, { fields: ['estado', 'proximoIntentoEn'] }] });
WebhookEntrante.belongsTo(CredencialPasarela, { foreignKey: 'CredencialId', ...NA });

// Webhooks salientes (§11): URL del suscriptor y cada entrega con sus intentos. El cuerpo se arma al ocurrir el evento.
const DestinoWebhook = tdef('DestinoWebhook', {
  ambiente: str(), url: { type: T.STRING(2000), allowNull: false }, secretoCifrado: { type: T.TEXT, allowNull: false },
  eventos: { type: T.TEXT, allowNull: false }, activo: bool(true), descripcion: { type: T.STRING },
}, { tableName: 'destinos_webhook' });
const EntregaWebhook = tdef('EntregaWebhook', {
  tipoEvento: str(), cuerpo: { type: T.TEXT, allowNull: false }, estado: { ...str(), defaultValue: 'pendiente' },
  intentos: { type: T.INTEGER, allowNull: false, defaultValue: 0 }, proximoIntentoEn: { type: T.DATE }, ultimoCodigoHttp: { type: T.INTEGER },
  ultimoError: { type: T.STRING(500) }, entregadaEn: { type: T.DATE },
}, { tableName: 'entregas_webhook', indexes: [{ fields: ['estado', 'proximoIntentoEn'] }] });
EntregaWebhook.belongsTo(DestinoWebhook, { foreignKey: { name: 'DestinoWebhookId', allowNull: false }, ...NA });
EntregaWebhook.belongsTo(EventoCobro, { foreignKey: { name: 'EventoCobroId', allowNull: false }, ...NA });

module.exports = { sequelize: s, Suscriptor, Usuario, UsuarioSuscriptor, ApiKey, PedidoIdempotente, CredencialPasarela,
  Cobro, EventoCobro, Operacion, WebhookEntrante, DestinoWebhook, EntregaWebhook, tdef, PROTEGIDOS };
