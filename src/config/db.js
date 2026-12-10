require('dotenv').config(); // Conexión a la base (tomado de gestión de bienes): SQL Server por defecto; DB_DIALECT=sqlite|mysql|postgres como alternativa
const { Sequelize } = require('sequelize');
const e = process.env;
const dialect = e.DB_DIALECT || 'mssql';
const cfg = { dialect, ...require('./consultas-lentas').opciones(e) }; // logging: solo avisa las consultas lentas (DB_LENTA_MS, 3000 por defecto)
let sequelize;
let ensureDatabase = async () => {};

if (dialect === 'sqlite') {
  sequelize = new Sequelize({ ...cfg, storage: e.DB_STORAGE || 'data.sqlite' }); // requiere: npm i sqlite3
} else {
  cfg.host = e.DB_HOST || 'localhost';
  if (dialect === 'mssql') {
    cfg.dialectOptions = { options: {
      encrypt: e.DB_ENCRYPT === '1',
      trustServerCertificate: e.DB_TRUST_CERT !== '0',
      ...(e.DB_INSTANCE ? { instanceName: e.DB_INSTANCE } : {}),
    } };
    if (!e.DB_INSTANCE) cfg.port = Number(e.DB_PORT) || 1433; // con instancia con nombre no se usa puerto
    // Crea la base si todavía no existe (necesita permiso CREATE DATABASE)
    ensureDatabase = async () => {
      if (!/^\w+$/.test(e.DB_NAME || '')) throw new Error('DB_NAME inválido: usar solo letras, números y _');
      const master = new Sequelize('master', e.DB_USER, e.DB_PASS, cfg);
      try { await master.query(`IF DB_ID(N'${e.DB_NAME}') IS NULL CREATE DATABASE [${e.DB_NAME}]`); } finally { await master.close(); }
    };
  }
  sequelize = new Sequelize(e.DB_NAME, e.DB_USER, e.DB_PASS, cfg);
}
sequelize.ensureDatabase = ensureDatabase;
module.exports = sequelize;
