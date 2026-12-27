// Codex guarda lo que genera su herramienta de imágenes en CODEX_HOME/generated_images/<conversación>, y
// `codex exec --json` no avisa de ello. Aquí se copia a la carpeta de trabajo, donde el chat sí puede
// mostrarla (los usuarios aislados no tienen acceso a la carpeta del servidor).
import fs from 'fs';
import os from 'os';
import path from 'path';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

function listImages(threadId) {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return [];
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images', threadId);
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && IMAGE_EXT.test(entry.name))
      .map(entry => {
        const file = path.join(dir, entry.name);
        return { file, time: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => a.time - b.time)
      .map(image => image.file);
  } catch {
    return [];
  }
}

/**
 * Publica en `targetDir` las imágenes que Codex genere a partir de ahora en la conversación.
 * @param {string|null} resumeId - Conversación que se retoma: sus imágenes anteriores no se repiten
 */
export function trackCodexImages(resumeId, targetDir) {
  const known = new Set(listImages(resumeId));
  const published = new Map(); // archivo original -> nombre en la carpeta de trabajo

  const collect = (threadId) => {
    for (const file of listImages(threadId)) {
      if (known.has(file)) continue;
      const ext = path.extname(file).toLowerCase();
      const id = path.basename(file, path.extname(file)).replace(/[^\w-]/g, '').slice(-12);
      const name = `imagen-${id || Date.now().toString(36)}${ext}`;
      try {
        // EXCL: nunca pisa un archivo del usuario ni sigue un enlace simbólico
        fs.copyFileSync(file, path.join(targetDir, name), fs.constants.COPYFILE_EXCL);
        published.set(file, name);
      } catch (err) {
        console.error('[codex] No se pudo copiar la imagen generada:', err.message);
      }
      known.add(file);
    }
  };

  return {
    /** Cambia en el texto las rutas internas de Codex por las de las copias */
    rewrite(threadId, text) {
      if (!text.includes('generated_images')) return text;
      collect(threadId);
      for (const [file, name] of published) text = text.replaceAll(`sandbox:${file}`, name).replaceAll(file, name);
      return text;
    },
    /** Markdown de las imágenes nuevas que la respuesta todavía no muestra */
    pending(threadId, text) {
      collect(threadId);
      return [...published.values()]
        .filter(name => !new RegExp(`!\\[[^\\]]*\\]\\(${name.replace('.', '\\.')}\\)`).test(text))
        .map(name => `![Imagen generada](${name})`)
        .join('\n\n');
    }
  };
}
