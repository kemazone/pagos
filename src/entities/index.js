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

module.exports = { sequelize: s, Suscriptor, Usuario, UsuarioSuscriptor, ApiKey, PedidoIdempotente, CredencialPasarela, tdef, PROTEGIDOS };
