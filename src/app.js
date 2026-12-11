// Arma la aplicación Express (sin conectarse a la base ni escuchar): la usan src/server.js y los tests.
const express = require('express');
const { v1 } = require('./routes');
const { manejador, noEncontrado } = require('./middleware/errores');

function crearApp({ log = null, limite = require('./middleware/limite').crear() } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true); // detrás de IIS / proxy inverso: req.ip es el del cliente
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', ...(log ? [log.pedidos] : []), v1({ limite }));
  app.use(noEncontrado);
  app.use(manejador);
  return app;
}
module.exports = { crearApp };
