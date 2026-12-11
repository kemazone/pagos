// Arranque: verifica la configuración, prepara la base (tablas faltantes y migraciones pendientes) y empieza a escuchar.
require('dotenv').config();
const Log = require('./log').crear(); // registro a archivo (ver src/log.js): se instala antes que nada para capturar todo
Log.instalar();
process.on('uncaughtException', (e) => { if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED')) return; console.error('Excepción no controlada:', e); Log.cerrar(); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('Promesa rechazada sin manejar:', e); Log.cerrar(); process.exit(1); });

const { verificarConfiguracion } = require('./config/verificar');

async function iniciar() {
  verificarConfiguracion();
  const { sequelize } = require('./entities');
  const { migrar } = require('./migraciones');
  await sequelize.ensureDatabase();
  await sequelize.authenticate();
  if (process.env.MIGRAR_AL_INICIAR !== '0') {
    await sequelize.sync(); // crea las tablas que faltan (no modifica las existentes)
    const r = await migrar(sequelize);
    if (r.aplicadas.length) console.log(`Migraciones aplicadas: ${r.aplicadas.join(', ')}`);
  }
  const app = require('./app').crearApp({ log: Log });
  const port = Number(process.env.PORT) || 3100;
  app.listen(port, () => {
    console.log(`Orquestador de pagos v${require('../package.json').version} escuchando en http://localhost:${port}/api/v1`);
    console.log(Log.descripcion());
    console.log('Base:', require('./config/ambiente')().baseDatos.descripcion);
  });
  if (process.env.TAREAS !== '0') require('./tareas').crear().iniciar(); // webhooks entrantes y salientes, conciliación
}

iniciar().catch((e) => { console.error('Error al iniciar:', e.message || e); Log.cerrar(); process.exit(1); });
