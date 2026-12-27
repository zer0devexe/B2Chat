// Ejecuta un CLI y recoge su salida, sin bloquear el servidor. Fuera de Windows no pasa por la terminal, así que
// ni la ruta ni los argumentos se pueden interpretar como comandos.
import { exec, execFile } from 'child_process';

/** @returns {Promise<{ error: Error|null, stdout: string, stderr: string }>} */
export function runCli(bin, args, options = {}) {
  return new Promise((resolve) => {
    const done = (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    const opts = { encoding: 'utf-8', windowsHide: true, ...options };
    // En Windows los CLI de npm son archivos .cmd, que solo arrancan con cmd.exe
    const child = process.platform === 'win32'
      ? exec([bin, ...args].map(arg => /^[\w./-]+$/.test(arg) ? arg : `"${arg}"`).join(' '), opts, done)
      : execFile(bin, args, opts, done);
    child.stdin?.on('error', () => {}); // el CLI puede cerrar antes de leer
    child.stdin?.end();
  });
}
