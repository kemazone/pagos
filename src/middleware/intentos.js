// Límite de intentos fallidos de inicio de sesión (contra la prueba de claves por fuerza bruta).
// En memoria del proceso, igual que el límite de pedidos: alcanza con una sola instancia por servidor.
//   - por usuario y dirección: `porUsuario` fallas en `ventanaMs` bloquean ese usuario desde esa dirección
//   - por dirección: `porIp` fallas en `ventanaMs` bloquean cualquier usuario desde esa dirección
// Un ingreso correcto borra las fallas de ese usuario desde esa dirección.
function crear({ porUsuario = Number(process.env.INGRESO_INTENTOS_USUARIO ?? 5), porIp = Number(process.env.INGRESO_INTENTOS_IP ?? 20),
  ventanaMs = 15 * 60 * 1000, ahora = () => Date.now() } = {}) {
  const fallas = new Map(); // clave -> [instantes]
  const vigentes = (k) => { const t = ahora(), v = (fallas.get(k) || []).filter((x) => t - x < ventanaMs); if (v.length) fallas.set(k, v); else fallas.delete(k); return v; };
  const claves = (ip, usuario) => [`u|${ip}|${String(usuario || '').trim().toLowerCase()}`, `i|${ip}`];
  // Segundos de espera si está bloqueado; 0 si puede intentar
  function espera(ip, usuario) {
    if (!porUsuario && !porIp) return 0;
    const [ku, ki] = claves(ip, usuario), t = ahora();
    for (const [k, max] of [[ku, porUsuario], [ki, porIp]]) {
      const v = max ? vigentes(k) : [];
      if (max && v.length >= max) return Math.max(1, Math.ceil((v[v.length - max] + ventanaMs - t) / 1000));
    }
    return 0;
  }
  function fallo(ip, usuario) {
    for (const k of claves(ip, usuario)) { const v = vigentes(k); v.push(ahora()); fallas.set(k, v); }
    if (fallas.size > 10000) for (const k of [...fallas.keys()]) vigentes(k); // limpieza ocasional
  }
  const exito = (ip, usuario) => fallas.delete(claves(ip, usuario)[0]);
  return { espera, fallo, exito };
}
module.exports = { crear };
