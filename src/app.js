// Arma la aplicación Express (sin conectarse a la base ni escuchar): la usan src/server.js y los tests.
const express = require('express');
const path = require('path');
const { v1 } = require('./routes');
const { manejador, noEncontrado } = require('./middleware/errores');

require('./pasarelas/registro').registrarIncluidas();

// Panel web del suscriptor (public/): mismos origen y despliegue que la API. docs/GUIA-UI.md
// Cabeceras de seguridad: solo recursos propios (sin scripts ni estilos en línea), no se puede incrustar en otro sitio.
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
function panel() {
  const r = express.Router();
  r.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-cache' });
    next();
  });
  r.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', redirect: true }));
  return r;
}
function crearApp({ log = null, limite = require('./middleware/limite').crear(), intentos = require('./middleware/intentos').crear() } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true); // detrás de IIS / proxy inverso: req.ip es el del cliente
  app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { if (req.url.includes('/webhooks/')) req.cuerpoCrudo = buf.toString('utf8'); } })); // cuerpo crudo: algunas pasarelas firman los bytes recibidos
  // algunos avisos (Mobbex, según la configuración de la cuenta) pueden llegar como formulario
  app.use('/api/v1/webhooks', express.urlencoded({ extended: true, limit: '1mb', verify: (req, res, buf) => { req.cuerpoCrudo = buf.toString('utf8'); } }));
  app.use('/api/v1', ...(log ? [log.pedidos] : []), v1({ limite, intentos }));
  app.use('/panel', panel());
  app.get('/', (req, res) => res.redirect(302, '/panel/'));
  app.use(noEncontrado);
  app.use(manejador);
  return app;
}
module.exports = { crearApp };
