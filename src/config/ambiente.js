// Información del ambiente donde corre la aplicación (sin credenciales): base de datos conectada y versión
const path = require('path');
const e = process.env;
const NOMBRES = { mssql: 'SQL Server', postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', sqlite: 'SQLite' };
function ambiente() {
  const dialecto = e.DB_DIALECT || 'mssql', base = { motor: NOMBRES[dialecto] || dialecto };
  if (dialecto === 'sqlite') return { ...base, almacenamiento: path.resolve(e.DB_STORAGE || 'data.sqlite'), descripcion: path.resolve(e.DB_STORAGE || 'data.sqlite') };
  const servidor = e.DB_HOST || 'localhost', instancia = e.DB_INSTANCE || '', puerto = instancia ? '' : e.DB_PORT || (dialecto === 'mssql' ? '1433' : '');
  const descripcion = dialecto === 'mssql' ? `${servidor}${instancia ? `\\${instancia}` : puerto ? `:${puerto}` : ''} / ${e.DB_NAME || ''}` : `${servidor}${puerto ? `:${puerto}` : ''} / ${e.DB_NAME || ''}`;
  return { ...base, servidor, instancia, puerto, baseDatos: e.DB_NAME || '', descripcion };
}
let version = '';
try { version = require('../../package.json').version || ''; } catch { /* sin package.json */ }
module.exports = () => ({ version, node: process.version, baseDatos: ambiente(), iniciado: new Date(Date.now() - process.uptime() * 1000).toISOString() });
