// Codex y Antigravity guardan las imágenes que generan en una carpeta interna por conversación, y no avisan de
// ello. Aquí se copian a la carpeta de trabajo, donde el chat sí puede mostrarlas (los usuarios aislados no
// tienen acceso a las carpetas del servidor).
import fs from 'fs';
import os from 'os';
import path from 'path';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

const codexDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images');
const agyDir = () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

function listImages(baseDir, threadId) {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return [];
  const dir = path.join(baseDir, threadId);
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
 * Publica en `targetDir` las imágenes que se generen a partir de ahora en la conversación.
 * @param {string} baseDir - Carpeta interna del CLI, con una subcarpeta por conversación
 * @param {string|null} resumeId - Conversación que se retoma: sus imágenes anteriores no se repiten
 */
export function trackImages(baseDir, resumeId, targetDir) {
  const known = new Set(listImages(baseDir, resumeId));
  const published = new Map(); // archivo original -> nombre en la carpeta de trabajo

  const collect = (threadId) => {
    for (const file of listImages(baseDir, threadId)) {
      if (known.has(file)) continue;
      const ext = path.extname(file).toLowerCase();
      const id = path.basename(file, path.extname(file)).replace(/[^\w-]/g, '').slice(-12);
      const name = `imagen-${id || Date.now().toString(36)}${ext}`;
      try {
        // EXCL: nunca pisa un archivo del usuario ni sigue un enlace simbólico
        fs.copyFileSync(file, path.join(targetDir, name), fs.constants.COPYFILE_EXCL);
        published.set(file, name);
      } catch (err) {
        console.error('[imágenes] No se pudo copiar la imagen generada:', err.message);
      }
      known.add(file);
    }
  };

  return {
    /** Cambia en el texto las rutas internas del CLI por las de las copias */
    rewrite(threadId, text) {
      if (!text.includes(baseDir)) return text;
      collect(threadId);
      for (const [file, name] of published) text = text.replaceAll(`sandbox:${file}`, name).replaceAll(`file://${file}`, name).replaceAll(file, name);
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

export const trackCodexImages = (resumeId, targetDir) => trackImages(codexDir(), resumeId, targetDir);
export const trackAgyImages = (resumeId, targetDir) => trackImages(agyDir(), resumeId, targetDir);

/**
 * Posición desde la que `text` deja un enlace Markdown a medias («[texto](ruta/a/me»), o su longitud si no hay
 * ninguno. En streaming se retiene esa parte hasta tener la ruta entera, para poder cambiarla.
 */
export function openLinkStart(text) {
  const match = /!?\[[^\]\n]{0,300}(?:\](?:\([^)\n]{0,1000})?)?$/.exec(text);
  return match ? match.index : text.length;
}
