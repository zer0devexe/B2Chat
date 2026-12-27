import fs from 'fs';
import path from 'path';

// Reglas de acceso por usuario: el admin no tiene restricciones; el resto solo puede
// trabajar dentro de sus carpetas permitidas y con los modos de ejecución concedidos.

const isWin = process.platform === 'win32';

// Ruta real: un enlace simbólico dentro de la carpeta del usuario no puede llevar fuera de ella. Si el final
// todavía no existe (un archivo que se va a crear), se resuelve la parte que sí existe.
function realPath(target) {
  let base = path.resolve(target);
  let rest = '';
  while (true) {
    try {
      return path.join(fs.realpathSync(base), rest);
    } catch (err) {
      // Un enlace roto también cuenta: se podría crear el destino después
      let link = null;
      try { link = fs.readlinkSync(base); } catch { /* no es un enlace */ }
      if (err.code === 'ELOOP') return path.parse(base).root;
      if (link !== null) {
        base = path.resolve(path.dirname(base), link);
        continue;
      }
      const parent = path.dirname(base);
      if (parent === base) return path.resolve(target);
      rest = path.join(path.basename(base), rest);
      base = parent;
    }
  }
}

function normalize(p) {
  const resolved = realPath(String(p || ''));
  return isWin ? resolved.toLowerCase() : resolved;
}

function isInside(child, root) {
  const rel = path.relative(normalize(root), normalize(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isRestricted(user) {
  return !!user && user.role !== 'admin';
}

export function isPathAllowed(user, target) {
  if (!isRestricted(user)) return true;
  if (!target) return false;
  return (user.roots || []).some(root => isInside(target, root));
}

export function isModeAllowed(user, mode) {
  return (user?.allowedModes || []).includes(mode);
}

/**
 * Motivo para denegar una herramienta sin preguntar (o null): rutas de archivo fuera de las carpetas permitidas
 */
export function toolPathViolation(user, tool, input, cwd) {
  if (!isRestricted(user)) return null;
  const candidates = [input?.file_path, input?.notebook_path, input?.path].filter(v => typeof v === 'string' && v);
  for (const p of candidates) {
    const abs = path.isAbsolute(p) ? p : path.resolve(cwd || '.', p);
    if (!isPathAllowed(user, abs)) {
      return `${tool} intenta acceder a ${abs}, que está fuera de las carpetas permitidas para tu usuario.`;
    }
  }
  return null;
}
