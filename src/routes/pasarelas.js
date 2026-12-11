// Pasarelas y credenciales del suscriptor (docs/INTERFAZ-PASARELAS.md §13).
// Leer y probar: cualquier credencial del suscriptor. Cargar, revocar o conectar por OAuth: solo el panel, con rol ADMIN.
// El ambiente va en ?ambiente=prueba|produccion; con una API key, si no se indica, se toma el de la clave.
const express = require('express');
const registro = require('../pasarelas/registro');
const C = require('../credenciales');
const { soloRol } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');

const r = express.Router();
const ambiente = (req) => req.query.ambiente || (req.auth.tipo === 'apikey' ? req.auth.ambiente : undefined);
const soloAdmin = (req, res, next) => (req.auth.tipo !== 'usuario' ? next(new ErrorApi(403, 'solo_panel', 'Las credenciales de las pasarelas se cargan desde el panel, con usuario y clave, no con una API key.')) : soloRol('ADMIN')(req, res, next));
// Errores de pasarela (ErrorPasarela) con el formato único de la API
const api = (e) => (e && e.name === 'ErrorPasarela' ? new ErrorApi(e.status, e.codigo, e.mensaje, { campo: e.campo || undefined, pasarela: e.pasarela || undefined, detallePasarela: e.detallePasarela || undefined }) : e);
const h = (fn) => asincrono(async (req, res) => { try { await fn(req, res); } catch (e) { throw api(e); } });

// Pasarelas disponibles, con sus capacidades y las credenciales cargadas por el suscriptor
r.get('/', h(async (req, res) => {
  const creds = await C.listar();
  res.json({ datos: registro.listar().map((p) => ({ ...p, credenciales: creds.filter((c) => c.pasarela === p.id).map(({ pasarela, ...c }) => c) })) }); // eslint-disable-line no-unused-vars
}));
r.get('/:pasarela/credenciales', h(async (req, res) => res.json(await C.ver(req.params.pasarela, ambiente(req)))));
r.put('/:pasarela/credenciales', soloAdmin, h(async (req, res) => {
  const cuerpo = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!cuerpo) throw new ErrorApi(400, 'dato_invalido', 'Enviá las credenciales como un objeto JSON, por ejemplo { "accessToken": "APP_USR-…" }.');
  const previo = await C.ver(req.params.pasarela, ambiente(req)).catch(() => null);
  const c = await C.guardar(req.params.pasarela, ambiente(req), cuerpo);
  res.status(previo ? 200 : 201).json(c);
}));
r.delete('/:pasarela/credenciales', soloAdmin, h(async (req, res) => res.json(await C.revocar(req.params.pasarela, ambiente(req)))));
r.post('/:pasarela/prueba', h(async (req, res) => res.json(await C.probar(req.params.pasarela, ambiente(req)))));
r.post('/:pasarela/oauth', soloAdmin, h(async (req, res) => res.json(await C.iniciarOAuth(req.params.pasarela, ambiente(req)))));

// Sucursales, cajas y terminales de la cuenta del suscriptor en la pasarela (QR y Point). Consultar: cualquier credencial; crear o configurar: ADMIN del panel.
const conDispositivos = (req) => {
  const a = registro.obtener(req.params.pasarela), d = a.capacidades().dispositivos;
  if (!d || !d.gestion) throw new ErrorApi(422, 'operacion_no_soportada', `${a.nombre} no permite administrar sucursales, cajas ni terminales desde el orquestador.`, { pasarela: a.id });
  return a;
};
const dispositivo = (metodo, alta = false) => h(async (req, res) => {
  const a = conDispositivos(req), cred = await C.usar(a.id, ambiente(req));
  const r = await a[metodo](cred, ...(metodo === 'configurarTerminal' ? [req.params.id, req.body || {}] : alta ? [req.body || {}] : []));
  res.status(alta ? 201 : 200).json(Array.isArray(r) ? { datos: r } : r);
});
r.get('/:pasarela/sucursales', dispositivo('listarSucursales'));
r.post('/:pasarela/sucursales', soloAdmin, dispositivo('crearSucursal', true));
r.get('/:pasarela/cajas', dispositivo('listarCajas'));
r.post('/:pasarela/cajas', soloAdmin, dispositivo('crearCaja', true));
r.get('/:pasarela/terminales', dispositivo('listarTerminales'));
r.put('/:pasarela/terminales/:id', soloAdmin, dispositivo('configurarTerminal'));

// Regreso de la autorización (público: lo llama el navegador del suscriptor, que vuelve de la pasarela).
// Con URL_PANEL vuelve al panel con #oauth=ok|error:<mensaje>; sin panel, muestra una página simple.
// Si quien llama no es un navegador (no acepta HTML), responde JSON con el formato único.
const regresoOAuth = asincrono(async (req, res) => {
  let resultado, error = null;
  try { await C.completarOAuth(req.params.pasarela, req.query); resultado = 'ok'; } catch (e) { error = api(e); resultado = `error:${(error.message || 'No se pudo conectar').slice(0, 200)}`; }
  if (!/text\/html/.test(req.headers.accept || '')) { if (error) throw error.status ? error : new ErrorApi(400, 'oauth_invalido', error.message); return res.json({ conectada: true }); }
  const panel = String(process.env.URL_PANEL || '').trim();
  if (/^https:\/\//i.test(panel)) return res.redirect(303, `${panel.replace(/#.*$/, '')}#oauth=${encodeURIComponent(resultado)}`);
  const texto = resultado === 'ok' ? 'La cuenta quedó conectada. Ya podés cerrar esta pestaña.' : `No se pudo conectar la cuenta: ${resultado.slice(6)}`;
  res.status(resultado === 'ok' ? 200 : 400).type('html').send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Conexión de la pasarela</title><p role="status">${texto.replace(/[<>&"]/g, (x) => `&#${x.charCodeAt(0)};`)}</p></html>`);
});

module.exports = { router: r, regresoOAuth, api };
