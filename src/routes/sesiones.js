// Sesiones del panel: usuario y clave -> JWT con el suscriptor activo.
// - Sin «Pagos-Panel: 1»: el token va en la respuesta (para usar como Bearer).
// - Con «Pagos-Panel: 1» (el panel web): el token va solo en una cookie HttpOnly y no aparece en el cuerpo.
const express = require('express');
const bcrypt = require('bcryptjs');
const E = require('../entities');
const tenant = require('../tenant');
const { firmar, autenticar, esPanel, ponerCookie, borrarCookie } = require('../middleware/auth');
const { ErrorApi, asincrono } = require('../middleware/errores');
const { claveValida } = require('../suscriptores');

const invalidas = () => new ErrorApi(401, 'usuario_o_clave_incorrectos', 'Usuario o clave incorrectos. Revisalos y reintentá.');
const sinAcceso = (opciones) => new ErrorApi(403, 'sin_acceso_al_suscriptor', 'No tenés acceso a ese suscriptor: elegí uno de «opciones».', { campo: 'suscriptorId', opciones });

// Suscriptores activos en los que el usuario tiene una pertenencia activa (corre como sistema: filtra explícitamente)
const suscriptoresDe = (usuarioId) => tenant.sistema(async () => {
  const membresias = await E.UsuarioSuscriptor.findAll({ where: { UsuarioId: usuarioId, activo: true } });
  const lista = [];
  for (const m of membresias) { const s = await E.Suscriptor.findByPk(m.SuscriptorId); if (s && s.activo) lista.push({ id: s.id, nombre: s.nombre, rol: m.rol }); }
  return lista;
});
const vistaUsuario = (u) => ({ id: u.id, usuario: u.usuario, nombre: u.nombre });

// Entrega la sesión: en cookie si la pide el panel; si no, en el cuerpo. elegido = null: sesión de la plataforma (superadministrador)
function entregar(req, res, status, u, elegido, suscriptores) {
  const token = firmar(u.id, elegido ? elegido.id : null);
  const cuerpo = { suscriptor: elegido, suscriptores, usuario: vistaUsuario(u), ...(u.esSuperAdmin ? { esSuperAdmin: true, plataforma: !elegido } : {}) };
  if (esPanel(req)) { ponerCookie(req, res, token); return res.status(status).json(cuerpo); }
  res.status(status).json({ token, ...cuerpo });
}

function crear({ intentos = require('../middleware/intentos').crear() } = {}) {
  const r = express.Router();

  r.post('/', asincrono(async (req, res) => {
    const { usuario, clave, suscriptorId } = req.body || {};
    if (!usuario || typeof usuario !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Completá «usuario».', { campo: 'usuario' });
    if (!clave || typeof clave !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Completá «clave».', { campo: 'clave' });
    const espera = intentos.espera(req.ip, usuario);
    if (espera) {
      res.set('Retry-After', String(espera));
      throw new ErrorApi(429, 'demasiados_intentos', `Hubo demasiados intentos fallidos. Esperá ${Math.ceil(espera / 60)} minuto(s) y reintentá, o pedile a un administrador que revise tu usuario.`);
    }
    const u = await tenant.sistema(() => E.Usuario.findOne({ where: { usuario } }));
    if (!u || !u.activo || !(await bcrypt.compare(clave, u.claveHash))) { intentos.fallo(req.ip, usuario); throw invalidas(); }
    intentos.exito(req.ip, usuario);
    const suscriptores = await suscriptoresDe(u.id);
    if (!suscriptores.length && u.esSuperAdmin && suscriptorId === undefined) return entregar(req, res, 201, u, null, suscriptores); // solo administra la plataforma
    if (!suscriptores.length) throw new ErrorApi(403, 'sin_suscriptor', 'Tu usuario no tiene ninguna suscripción activa. Pedile acceso a un administrador.');
    let elegido;
    if (suscriptorId !== undefined) {
      elegido = suscriptores.find((s) => s.id === Number(suscriptorId));
      if (!elegido) throw sinAcceso(suscriptores);
    } else if (suscriptores.length === 1) elegido = suscriptores[0];
    else throw new ErrorApi(409, 'elegir_suscriptor', 'Tu usuario opera en varios suscriptores: repetí el pedido indicando «suscriptorId» (uno de «opciones»).', { campo: 'suscriptorId', opciones: suscriptores });
    entregar(req, res, 201, u, elegido, suscriptores);
  }));

  // Pasar a otro suscriptor del mismo usuario sin volver a escribir la clave. Un superadministrador también puede pasar a la
  // sesión de la plataforma ({ plataforma: true }) y volver desde ella a una suscripción.
  r.post('/cambio', autenticar({ soloPanel: true, sinSuscriptor: true }), asincrono(async (req, res) => {
    const b = req.body || {};
    const suscriptores = await suscriptoresDe(req.auth.usuarioId);
    const u = await tenant.sistema(() => E.Usuario.findByPk(req.auth.usuarioId));
    if (b.plataforma === true) {
      if (!u.esSuperAdmin) throw new ErrorApi(403, 'solo_plataforma', 'Solo un superadministrador entra a la plataforma. Elegí una de tus suscripciones.', { campo: 'plataforma' });
      return entregar(req, res, 200, u, null, suscriptores);
    }
    const id = Number(b.suscriptorId);
    if (!Number.isInteger(id)) throw new ErrorApi(400, 'dato_requerido', 'Indicá «suscriptorId»: el suscriptor al que querés pasar.', { campo: 'suscriptorId' });
    const elegido = suscriptores.find((s) => s.id === id);
    if (!elegido) throw sinAcceso(suscriptores);
    entregar(req, res, 200, u, elegido, suscriptores);
  }));

  // Cambiar la clave propia. Pide la actual (una sesión abierta en una computadora ajena no alcanza para cambiarla) y cuenta
  // los errores en el mismo límite de intentos que el ingreso.
  r.post('/clave', autenticar({ soloPanel: true, sinSuscriptor: true }), asincrono(async (req, res) => {
    const { claveActual, claveNueva } = req.body || {};
    if (!claveActual || typeof claveActual !== 'string') throw new ErrorApi(400, 'dato_requerido', 'Completá «Clave actual».', { campo: 'claveActual' });
    const nueva = claveValida(claveNueva, 'claveNueva', 'Clave nueva');
    const u = await tenant.sistema(() => E.Usuario.findByPk(req.auth.usuarioId));
    const espera = intentos.espera(req.ip, u.usuario);
    if (espera) { res.set('Retry-After', String(espera)); throw new ErrorApi(429, 'demasiados_intentos', `Hubo demasiados intentos fallidos. Esperá ${Math.ceil(espera / 60)} minuto(s) y reintentá.`); }
    if (!(await bcrypt.compare(claveActual, u.claveHash))) {
      intentos.fallo(req.ip, u.usuario);
      throw new ErrorApi(400, 'clave_actual_incorrecta', 'La clave actual no es correcta. Escribila de nuevo; si no la recordás, pedile a un administrador que te ayude.', { campo: 'claveActual' });
    }
    intentos.exito(req.ip, u.usuario);
    if (await bcrypt.compare(nueva, u.claveHash)) throw new ErrorApi(400, 'clave_repetida', 'La clave nueva es igual a la actual: elegí otra.', { campo: 'claveNueva' });
    const claveHash = await bcrypt.hash(nueva, 10);
    await tenant.sistema(() => u.update({ claveHash }));
    res.json({ cambiada: true });
  }));

  // Cerrar la sesión del panel: borra la cookie. (El JWT no se guarda en el servidor: un token Bearer vence a las JWT_DURACION.)
  r.delete('/', (req, res) => { borrarCookie(req, res); res.json({ cerrada: true }); });
  return r;
}
module.exports = { crear, suscriptoresDe };
