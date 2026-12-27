import { randomUUID } from 'node:crypto';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import { setTimeout as delay } from 'node:timers/promises';
import { retryWhileTemporary } from './authWait.js';
import { codexReconnectRequired, ensureCodexAuth, getCodexBinary, markCodexReconnectRequired, readCodexAuth } from './codexAuth.js';
import { activeProcesses, writeTempAttachments, removeTempDir, releaseProcess } from './claudeRunner.js';
import { withPython } from './pythonShim.js';
import { codexJail, jailAvailable, JAIL_MISSING } from './jail.js';
import { trackCodexImages } from './generatedImages.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Modos de la web -> sandbox de Codex (en `exec` no se puede preguntar, así que nunca pide aprobación)
const SANDBOX_MODES = {
  plan: 'read-only',
  manual: 'workspace-write',
  acceptEdits: 'workspace-write',
  auto: 'danger-full-access',
  bypassPermissions: 'danger-full-access'
};

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const UNAUTHORIZED = /\b(?:401\s+Unauthorized|(?:HTTP|status(?: code)?)\s*[:=]?\s*401)\b|\bUnauthorized\s*\(401\)/i;
const AUTH_FAILURE = /not logged in|login required|invalid_grant|token[_ ](?:expired|revoked|reused|invalidated)|(?:access|refresh)[ _]token[^\n]{0,80}(?:expired|revoked|already used|could not be refreshed)/i;
const isAuthError = message => UNAUTHORIZED.test(message) || AUTH_FAILURE.test(message);
const RECONNECT_MESSAGE = 'Reconecta ChatGPT. El administrador debe volver a iniciar sesión desde Cuenta → Clave y modo.';
const authMessage = () => codexReconnectRequired() ? RECONNECT_MESSAGE
  : 'No se pudo renovar la sesión de ChatGPT temporalmente. Se reintentará la renovación automáticamente. Vuelve a enviar el mensaje en unos instantes.';
const THREAD_BUSY = /thread-store conflict|already has an active writer/i;
const THREAD_BUSY_MESSAGE = 'Codex aún está cerrando esta conversación o la tiene abierta en otra instancia. Espera unos segundos y vuelve a enviar el mensaje.';
const THREAD_RETRY_DELAYS = [250, 500, 1000, 2000, 4000, 8000];
// El hueco de usuario se libera al cancelar, pero Codex conserva la escritura hasta cerrar.
const threadWriters = new Set();

// ¿El administrador ha configurado sus propias carpetas con escritura en config.toml?
function hasOwnWritableRoots() {
  try {
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
    return /^\s*(?:sandbox_workspace_write\.)?writable_roots\s*=/m.test(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Ejecutar una tarea con Codex CLI (suscripción de ChatGPT). Emite los mismos eventos que el runner de Claude.
 * @param {boolean} [options.restricted] - Usuario con carpetas limitadas: nunca sale del sandbox del workspace
 * @param {string} [options.sandboxDir] - Carpeta de un usuario aislado: Codex se ejecuta en una jaula que solo ve esa carpeta
 * @param {number} [options.authWaitMs] - Espera máxima si la sesión no se puede renovar por un fallo pasajero
 */
export function executeCodexTask({
  prompt,
  workspace,
  sessionId,
  owner,
  permissionMode = 'acceptEdits',
  restricted = false,
  sandboxDir,
  model,
  attachments,
  effort,
  permissionBridge,
  authWaitMs,
  onEvent,
  onDone,
  onError
}) {
  if (activeProcesses.has(owner)) {
    throw new Error('Ya tienes una tarea en ejecución. Cancélala primero.');
  }

  // Sin jaula, una tarea podría leer las sesiones y claves del servidor: mejor no ejecutarla
  if (sandboxDir && !jailAvailable()) throw new Error(JAIL_MISSING);

  const targetDir = workspace && fs.existsSync(workspace) ? workspace : (sandboxDir || projectRoot);
  const temp = writeTempAttachments(attachments, sandboxDir ? path.join(sandboxDir, '.adjuntos') : null);
  const images = temp ? temp.files.filter(f => IMAGE_EXT.test(f)) : [];
  const others = temp ? temp.files.filter(f => !IMAGE_EXT.test(f)) : [];
  if (others.length) {
    prompt = `${prompt} [Archivos adjuntos por el usuario: ${others.join(' , ')}]`;
  }

  let sandbox = SANDBOX_MODES[permissionMode] || 'workspace-write';
  if (restricted && sandbox === 'danger-full-access') sandbox = 'workspace-write';

  const jail = sandboxDir
    ? codexJail({ binary: getCodexBinary(), dir: sandboxDir, workspace: targetDir, readOnly: sandbox === 'read-only' })
    : null;
  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--color', 'never',
    '-C', targetDir,
    ...(jail ? jail.permissions : ['-s', sandbox]),
    '-c', 'approval_policy="never"'
  ];
  if (!jail && sandbox === 'workspace-write') {
    args.push('-c', 'sandbox_workspace_write.network_access=true');
    // Codex recuerda en la conversación las carpetas de --add-dir. Las de adjuntos se borran al acabar y, al
    // retomarla, el sandbox no arrancaba (bwrap: Can't bind mount): se vacía la lista guardada.
    if (!hasOwnWritableRoots()) args.push('-c', 'sandbox_workspace_write.writable_roots=[]');
  }
  // Las aplicaciones conectadas a la cuenta de ChatGPT (Google Drive, correo…) son del administrador
  if (restricted) args.push('-c', 'features.apps=false');
  const env = jail ? { ...jail.env } : withPython({ ...process.env });
  if (permissionBridge?.secrets) {
    env.BLUECHAT_PERMISSION_URL = permissionBridge.url;
    env.BLUECHAT_PERMISSION_SECRET = permissionBridge.secret;
    env.BLUECHAT_SECRET_ENABLED = '1';
    args.push('-c', 'mcp_servers.bluechat.command=' + JSON.stringify(process.execPath),
      '-c', 'mcp_servers.bluechat.args=' + JSON.stringify([path.join(projectRoot, 'server', 'permissionMcp.js')]),
      '-c', 'mcp_servers.bluechat.env_vars=["BLUECHAT_PERMISSION_URL","BLUECHAT_PERMISSION_SECRET","BLUECHAT_PERMISSION_SOCKET","BLUECHAT_SECRET_ENABLED","ELECTRON_RUN_AS_NODE"]',
      '-c', 'mcp_servers.bluechat.tool_timeout_sec=660');
    prompt += '\n\nSi necesitas una contraseña, token, clave API u otro secreto, llama a la herramienta MCP bluechat request_secret. Usa la ruta temporal devuelta directamente sin imprimir su contenido. No solicites secretos por mensaje.';
  }
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  // Los adjuntos no necesitan --add-dir: el sandbox ya deja leerlos en la carpeta temporal
  // El prompt va por stdin ('-'): sin límites de longitud ni problemas de comillas
  const taskId = randomUUID();
  const task = {
    child: null,
    get pid() { return this.child?.pid; },
    kill(signal) { return this.child?.kill(signal); },
    onCancel() {
      const child = this.child;
      if (!child?.pid || process.platform === 'win32') return;
      // Si SIGTERM no logra cerrar Codex, terminar únicamente su grupo de procesos.
      const timeout = setTimeout(() => {
        if (this.child !== child || child.exitCode !== null || child.signalCode !== null) return;
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { try { child.kill('SIGKILL'); } catch {} }
      }, 3000);
      timeout.unref();
      child.once('close', () => clearTimeout(timeout));
    }
  };
  activeProcesses.set(owner, task);
  onEvent({ type: 'system_start', taskId, model: model || 'codex', workspace: targetDir, timestamp: Date.now() });

  let accumulatedText = '';

  const attempt = async (resumeId, input, retry = false) => {
    let firstDelta = true;
    for (let index = 0; index <= THREAD_RETRY_DELAYS.length; index++) {
      if (activeProcesses.get(owner) !== task) return { message: 'Tarea cancelada' };
      if (!resumeId || !threadWriters.has(resumeId)) {
        const lockedThreads = new Set();
        const lockThread = id => {
          if (id && !threadWriters.has(id)) {
            threadWriters.add(id);
            lockedThreads.add(id);
          }
        };
        lockThread(resumeId);
        let result;
        try {
          result = await runCodexAttempt({ args, images, env, jail, targetDir, resumeId, input, retry, task, owner, onThread: lockThread, onEvent: event => {
            if (event.type === 'text_delta') {
              if (firstDelta && accumulatedText) {
                accumulatedText += '\n\n';
                onEvent({ ...event, text: '\n\n' });
              }
              firstDelta = false;
              accumulatedText += event.text;
            }
            onEvent(event);
          } });
        } finally {
          for (const id of lockedThreads) threadWriters.delete(id);
        }
        if (activeProcesses.get(owner) !== task) return { ...result, success: false, message: 'Tarea cancelada' };
        if (!result.threadBusy) return result;
      }
      if (index < THREAD_RETRY_DELAYS.length) await delay(THREAD_RETRY_DELAYS[index]);
    }
    return { sessionId: resumeId || null, message: THREAD_BUSY_MESSAGE };
  };

  // Un fallo pasajero (red, OpenAI caído) se espera aquí: la tarea sigue sola en cuanto se renueva la sesión
  const waitForAuth = (options) => retryWhileTemporary(
    async () => ensureCodexAuth(options),
    (state) => state === 'reconnect' && !codexReconnectRequired(),
    { isCanceled: () => activeProcesses.get(owner) !== task, waitMs: authWaitMs, retryMs: 1000 }
  );

  async function run() {
    const initialAuth = await waitForAuth();
    if (activeProcesses.get(owner) !== task) return { message: 'Tarea cancelada' };
    if (initialAuth === 'reconnect') return { message: authMessage() };

    const attemptedAuth = readCodexAuth();
    const first = await attempt(sessionId, prompt);
    if (!first.authError || activeProcesses.get(owner) !== task) return first;

    const refreshed = await waitForAuth({ rejected: attemptedAuth });
    if (activeProcesses.get(owner) !== task) return { ...first, message: 'Tarea cancelada' };
    if (refreshed === 'unmanaged') return { ...first, message: 'La autenticación de Codex falló. Pide al administrador que compruebe su configuración.' };
    if (refreshed === 'reconnect') return { ...first, message: authMessage() };

    console.info('[codex] Reintentando una vez la tarea tras renovar la sesión.');
    // Si ya hubo trabajo, continuar el mismo turno desde su contexto para evitar repetir acciones.
    const continuation = first.didWork && first.sessionId;
    const retry = await attempt(
      continuation || sessionId,
      continuation ? 'Continúa la solicitud anterior desde el punto en que se interrumpió. Conserva el trabajo ya realizado y evita repetir acciones completadas.' : prompt,
      true
    );
    if (retry.authError && activeProcesses.get(owner) === task) markCodexReconnectRequired();
    return retry;
  }

  const finish = ({ authError, didWork, threadBusy, ...result }) => {
    releaseProcess(owner, task);
    removeTempDir(temp?.dir);
    const details = { ...result, sessionId: result.sessionId || sessionId || null, text: accumulatedText };
    if (result.success) {
      onEvent({ type: 'result', result: accumulatedText, usage: result.result?.usage ?? null, sessionId: details.sessionId });
      onDone(details);
    } else {
      onError({ success: false, ...details });
    }
  };
  run().then(finish, err => finish({ message: err.message }));

  return { taskId, sessionId: sessionId || null };
}

function runCodexAttempt({ args, images, env, jail, targetDir, resumeId, input, retry, task, owner, onThread, onEvent }) {
  const imageArgs = images.flatMap(img => ['-i', img]);
  // En exec, --image acepta varios valores y consumiría los argumentos posicionales.
  // En resume, las imágenes pertenecen al subcomando.
  const invocation = resumeId
    ? [...args, 'resume', ...imageArgs, ...(images.length ? ['--'] : []), resumeId, '-']
    : [...args, ...imageArgs, ...(images.length ? ['--'] : []), '-'];
  const bin = getCodexBinary();
  const spawnOptions = { cwd: targetDir, env, stdio: ['pipe', 'pipe', 'pipe'] };
  const child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/c', bin, ...invocation], spawnOptions)
    : spawn(jail?.command || bin, [...(jail?.prefix || []), ...invocation], { ...spawnOptions, detached: true });

  task.child = child;
  let capturedSessionId = resumeId || null;
  let didWork = false;
  let turnStarted = false;
  let accumulatedText = '';
  let accumulatedStderr = '';
  let failure = null;
  let authFailure = false;
  let usage = null;
  const textSent = new Map(); // id del mensaje -> texto ya enviado (por si llega en varias actualizaciones)
  const toolsSent = new Set();
  const generated = trackCodexImages(resumeId, targetDir);

  const sendText = (item) => {
    const prev = textSent.get(item.id) ?? null;
    const full = generated.rewrite(capturedSessionId, String(item.text || ''));
    if (prev === null && accumulatedText) {
      accumulatedText += '\n\n';
      onEvent({ type: 'text_delta', text: '\n\n', sessionId: capturedSessionId });
    }
    const delta = full.slice((prev || '').length);
    textSent.set(item.id, full);
    if (!delta) return;
    didWork = true;
    accumulatedText += delta;
    onEvent({ type: 'text_delta', text: delta, sessionId: capturedSessionId });
  };

  const toolFor = (item) => {
    switch (item.type) {
      case 'command_execution':
        return { tool: 'Bash', input: { command: item.command, description: item.command } };
      case 'file_change':
        return { tool: 'Edit', input: { file_path: (item.changes || []).map(c => c.path).join(', ') } };
      case 'web_search':
        return { tool: 'WebSearch', input: { query: item.query } };
      case 'mcp_tool_call':
        return { tool: `${item.server}.${item.tool}`, input: item.arguments || {} };
      case 'todo_list':
        return {
          tool: 'TodoWrite',
          input: { todos: (item.items || []).map(t => ({ content: t.text, status: t.completed ? 'completed' : 'pending' })) }
        };
      default:
        return null;
    }
  };

  const handleItem = (phase, item) => {
    if (!item) return;
    if (item.type === 'agent_message') return sendText(item);
    if (item.type === 'reasoning') {
      if (phase === 'item.completed' && item.text) onEvent({ type: 'thinking_delta', thinking: item.text + '\n\n', sessionId: capturedSessionId });
      return;
    }
    if (item.type === 'error') {
      accumulatedStderr += (accumulatedStderr ? '\n' : '') + (item.message || '');
      return;
    }
    const tool = toolFor(item);
    if (!tool) return;
    didWork = true;
    const id = retry ? `retry-${item.id}` : item.id;
    if (!toolsSent.has(item.id)) {
      toolsSent.add(item.id);
      onEvent({ type: 'tool_use', id, tool: tool.tool, input: tool.input, subagent: false, sessionId: capturedSessionId });
    }
    if (phase === 'item.completed') {
      const isError = item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0);
      const content = item.aggregated_output ?? item.result?.content?.map?.(c => c.text || '').join('\n') ?? item.error?.message ?? '';
      onEvent({ type: 'tool_result', id, isError, content: String(content).slice(0, 2000), sessionId: capturedSessionId });
    }
  };

  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data) => {
    if (activeProcesses.get(owner) !== task) return;
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'thread.started' && event.thread_id) {
        capturedSessionId = event.thread_id;
        onThread(capturedSessionId);
      } else if (event.type === 'turn.started') {
        turnStarted = true;
      } else if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
        handleItem(event.type, event.item);
      } else if (event.type === 'turn.completed') {
        usage = event.usage || null;
        failure = null;
      } else if (event.type === 'turn.failed') {
        failure = event.error?.message || 'Codex no pudo completar la tarea';
        authFailure ||= isAuthError(failure);
      } else if (event.type === 'error') {
        failure = event.message || 'Error de Codex';
        authFailure ||= isAuthError(failure);
      }
    }
  });

  child.stderr.on('data', (data) => {
    const str = data.toString().trim();
    if (str) accumulatedStderr += (accumulatedStderr ? '\n' : '') + str;
  });

  return new Promise(resolve => {
    child.on('close', code => {
      task.child = null;
      if (activeProcesses.get(owner) === task) {
        const markdown = generated.pending(capturedSessionId, accumulatedText);
        if (markdown) sendText({ id: 'generated-images', text: markdown });
      }
      const details = { exitCode: code, sessionId: capturedSessionId, didWork };
      if (code === 0 && !failure) {
        resolve({ ...details, success: true, result: usage ? { usage } : null });
      } else if (THREAD_BUSY.test([failure, accumulatedStderr].join('\n'))) {
        resolve({ ...details, threadBusy: !turnStarted && !didWork, message: THREAD_BUSY_MESSAGE });
      } else if (authFailure || isAuthError(accumulatedStderr)) {
        resolve({ ...details, authError: true, message: RECONNECT_MESSAGE });
      } else {
        resolve({
          ...details,
          stderr: accumulatedStderr,
          message: failure || lastLines(accumulatedStderr) || `Codex finalizó con código ${code}`
        });
      }
    });
    child.on('error', err => resolve({ message: err.message }));
    // Si falla al arrancar, el error de stdin puede llegar antes que el cierre del proceso.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Las últimas líneas del log de error (Codex escribe mucho en stderr)
function lastLines(text, n = 6) {
  return String(text || '').trim().split('\n').slice(-n).join('\n');
}
