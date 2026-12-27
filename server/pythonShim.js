// En muchos Linux solo existe «python3», pero los modelos escriben «python»: el comando falla y el usuario ve un
// error que no entiende. Si falta, se ofrece un «python» que apunta a python3 al final del PATH.
import fs from 'fs';
import path from 'path';
import { DATA_DIR } from './paths.js';

const find = (name, dirs) => dirs.map(dir => path.join(dir, name)).find(file => {
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
});

/**
 * @param {object} env - Variables de la tarea (se devuelve una copia si hay que cambiar el PATH)
 * @param {string} [dir] - Carpeta donde crear el enlace; en un espacio aislado, una que se vea desde dentro
 */
export function withPython(env, dir = path.join(DATA_DIR, '.tmp', 'bin')) {
  if (process.platform === 'win32') return env;
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const python3 = find('python3', dirs);
  if (!python3 || find('python', dirs)) return env;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, 'python');
    if (!fs.existsSync(link)) {
      fs.rmSync(link, { force: true }); // enlace roto de un python3 anterior
      fs.symlinkSync(python3, link);
    }
    return { ...env, PATH: [...dirs, dir].join(path.delimiter) };
  } catch {
    return env;
  }
}
