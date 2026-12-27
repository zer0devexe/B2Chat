import { randomUUID } from 'node:crypto';
import { trackAgyImages, openLinkStart } from './generatedImages.js';
import { withPython } from './pythonShim.js';
import { agyJail, jailAvailable } from './jail.js';
import { retryWhileTemporary } from './authWait.js';
import { spawn } from 'child_process';
import { createInterface } from 'node:readline';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { agyBinaryPath } from './toolsManager.js';
import { activeProcesses, writeTempAttachments, removeTempDir, releaseProcess } from './claudeRunner.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Binario de Antigravity CLI (donde lo deja su instalador oficial, o el del PATH) */
export function getAgyBinary() {
  return agyBinaryPath() || 'agy';
}

export function hasAgy() {
  return !!agyBinaryPath();
}

const AGY_PROXY_AUTH_PATTERN = /\b407\b|proxy authentication required/i;
const AGY_TRANSIENT_PATTERN = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|network(?:\s+error|\s+timeout)?|socket hang up|timed?\s*out|status(?:\s+code)?\s*[:=]?\s*5\d\d|\b50[0234]\b|service unavailable|bad gateway|gateway timeout/i;
const AGY_EXPLICIT_AUTH_PATTERNS = [
  /authentication required/i,
  /invalid_grant/i,
  /not (?:logged|signed) in/i,
  /please (?:log|sign) in/i,
  /run [`'"]?agy (?:login|acp --login)[`'"]?/i
];
const AGY_AUTH_ERROR_PATTERNS = [
  ...AGY_EXPLICIT_AUTH_PATTERNS,
  /\bunauthenticated\b/i,
  /invalid_token/i,
  /failed to authenticate/i,
  /request had invalid authentication credentials/i,
  /token (?:has )?(?:been )?(?:expired|revoked)|expired token/i,
  /\b401\b.*(?:unauth|auth|credential|token)/i,
  /(?:unauth|auth|credential|token).*\b401\b/i
];

/**
 * Detecta si un fallo de Antigravity CLI corresponde a sesión no autenticada o caducada.
 */
export function isAgyAuthError({ exitCode = null, failure = '', stderr = '' } = {}) {
  const combined = `${failure || ''}\n${stderr || ''}`;
  if (AGY_PROXY_AUTH_PATTERN.test(combined)) return false;
  if (AGY_EXPLICIT_AUTH_PATTERNS.some((pattern) => pattern.test(combined))) return true;
  if (AGY_TRANSIENT_PATTERN.test(combined)) return false;
  return AGY_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

// session/list comprueba la sesión OAuth sin lanzar un turno ni consumir cuota (y activa el refresco interno del CLI).
export function probeAgyAuth(binary = getAgyBinary(), { spawnFn = spawn, timeoutMs = 5000 } = {}) {
  return new Promise(resolve => {
    const child = spawnFn(binary, ['acp'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    let finished = false;
    const complete = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.kill();
      resolve(value);
    };
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const timer = setTimeout(() => complete(null), timeoutMs);
    child.once('error', () => complete(null));
    child.once('close', () => complete(null));
    child.stdin.on('error', () => complete(null));
    lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (response.id === 1) {
        if (!response.result) return complete(null);
        send(2, 'session/list', { cwd: os.tmpdir() });
      }
      if (response.id === 2) {
        complete(response.result ? true : /authentication required/i.test(response.error?.message || '') ? false : null);
      }
    });
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

// Antigravity solo distingue entre aprobar todo o denegar (sin terminal) lo que pide aprobación
// Antigravity no aísla la terminal (su --sandbox deja escribir en todo el servidor): los usuarios aislados solo la
// tienen dentro de la jaula de BlueChat. Donde no se puede crear, se quedan sin ella; si el modelo no lo sabe, la intenta usar y la respuesta se queda en «acciones denegadas».
const NO_TERMINAL_HINT = 'No puedes usar la terminal ni ejecutar programas en esta tarea: no lo intentes. Si la petición lo necesita '
  + '(por ejemplo, crear un PDF o un documento de Office), dilo en una frase y recomienda elegir un modelo de Claude o ChatGPT, que sí pueden. '
  + 'Sí puedes generar imágenes y escribir archivos de texto en la carpeta de trabajo.';
const SKIP_PERMISSION_MODES = new Set(['auto', 'bypassPermissions']);
const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Herramientas de Antigravity -> nombre e input al estilo de Claude Code, para que la web las pinte igual
 */
function mapTool(name = '', p = {}) {
  switch (name) {
    case 'run_command':
    case 'run_shell_command': return { tool: 'Bash', input: { command: p.command || p.CommandLine, description: p.description || p.command || p.CommandLine } };
    case 'view_file':
    case 'read_file': return { tool: 'Read', input: { file_path: p.absolute_path || p.file_path || p.path || p.AbsolutePath } };
    case 'write_to_file':
    case 'write_file': return { tool: 'Write', input: { file_path: p.file_path || p.TargetFile || p.path, content: p.content || p.CodeContent } };
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'replace': return { tool: 'Edit', input: { file_path: p.file_path || p.TargetFile || p.path, old_string: p.old_string, new_string: p.new_string } };
    case 'find_by_name':
    case 'glob': return { tool: 'Glob', input: { pattern: p.pattern || p.Pattern } };
    case 'list_dir':
    case 'list_directory': return { tool: 'Glob', input: { pattern: p.dir_path || p.path || p.DirectoryPath } };
    case 'grep_search':
    case 'grep': return { tool: 'Grep', input: { pattern: p.pattern || p.Query } };
    case 'search_web':
    case 'google_web_search': return { tool: 'WebSearch', input: { query: p.query } };
    case 'read_url_content':
    case 'web_fetch': return { tool: 'WebFetch', input: { url: p.url || p.Url } };
    default: return { tool: name, input: p };
  }
}

/**
 * Ejecutar una tarea con Antigravity CLI (cuenta de Google con Google AI Pro/Ultra). Emite los mismos eventos que el runner de Claude.
 * @param {boolean} [options.restricted] - Usuario con carpetas limitadas: nunca aprueba comandos sin preguntar
 * @param {string} [options.sandboxDir] - Carpeta de un usuario aislado: Antigravity se ejecuta en una jaula que solo ve esa carpeta
 */
export function executeAgyTask({
  prompt,
  workspace,
  sessionId,
  owner,
  permissionMode = 'acceptEdits',
  restricted = false,
  sandboxDir,
  model,
  effort,
  attachments,
  onEvent,
  onDone,
  onError,
  authWaitMs,
  authRetryMs,
  _deps = {}
}) {
  if (activeProcesses.has(owner)) {
    throw new Error('Ya tienes una tarea en ejecución. Cancélala primero.');
  }

  const spawnFn = _deps.spawn || spawn;
  const binaryFn = _deps.getAgyBinary || getAgyBinary;
  const probeAuth = _deps.probeAgyAuth || probeAgyAuth;
  const checkAuthError = _deps.isAgyAuthError || isAgyAuthError;

  const targetDir = workspace && fs.existsSync(workspace) ? workspace : (sandboxDir || projectRoot);
  const jail = sandboxDir && (_deps.jailAvailable || jailAvailable)()
    ? agyJail({ binary: binaryFn(), dir: sandboxDir, workspace: targetDir, readOnly: permissionMode === 'plan' })
    : null;
  const temp = writeTempAttachments(attachments, sandboxDir ? path.join(sandboxDir, '.adjuntos') : null);
  if (temp) {
    prompt = `${prompt}\n\nArchivos adjuntos por el usuario (léelos): ${temp.files.join(' ')}`;
  }

  if (restricted && !jail) prompt = `${NO_TERMINAL_HINT}\n\n${prompt}`;

  const args = ['-p', prompt, '--output-format', 'stream-json', '--print-timeout', '60m'];
  if (model) args.push('--model', model.replace(/^agy:/, ''));
  if (permissionMode === 'plan') args.push('--mode', 'plan');
  if (effort && AGY_EFFORTS.has(effort)) args.push('--effort', effort);
  if (sessionId) args.push('--conversation', sessionId);
  if (SKIP_PERMISSION_MODES.has(permissionMode) && !restricted) args.push('--dangerously-skip-permissions');
  // Usuario aislado: puede escribir en su carpeta (fuera de ella Antigravity lo deniega), pero sin terminal
  if (restricted && ['auto', 'acceptEdits'].includes(permissionMode)) args.push('--mode', 'accept-edits');

  if (jail) args.push(...jail.permissions);

  const taskId = randomUUID();
  onEvent({ type: 'system_start', taskId, model: model || 'gemini', workspace: targetDir, timestamp: Date.now() });

  let capturedSessionId = sessionId || null;
  const generated = trackAgyImages(sessionId, targetDir);
  let canceled = false;
  const pendingHandle = {
    kill() {
      canceled = true;
    }
  };

  function formatFailureMessage({ code, failure, stderr, authError, temporary }) {
    if (temporary) return 'No se ha podido comprobar la sesión de Gemini por un problema temporal. Vuelve a probar en unos minutos.';
    if (authError) {
      return 'Gemini no está conectado en el servidor: ejecuta `agy acp --login` por SSH con el usuario que ejecuta BlueChat.';
    }
    return failure || String(stderr).replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-6).join('\n') || `Gemini finalizó con código ${code}`;
  }

  function runAttempt(attempt) {
    if (canceled) {
      releaseProcess(owner, pendingHandle);
      removeTempDir(temp?.dir);
      return;
    }

    const isWin = process.platform === 'win32';
    const bin = binaryFn();
    const env = jail ? jail.env : withPython(process.env);
    const child = isWin
      ? spawnFn(bin, args, { cwd: targetDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawnFn(jail?.command || bin, [...(jail?.prefix || []), ...args], { cwd: targetDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    activeProcesses.set(owner, child);

    let accumulatedText = '';
    let accumulatedStderr = '';
    let failure = null;
    let usage = null;
    let durationMs = null;
    let lastWasTool = false;
    let emittedOutput = false;
    let settled = false;
    const toolsStarted = new Set(); // step_index de las herramientas ya enviadas a la web

    // Texto hacia el chat, con las rutas internas de las imágenes generadas cambiadas por las de su copia
    let held = '';
    const sendText = (text, { flush = false } = {}) => {
      held += text;
      const cut = flush ? held.length : openLinkStart(held);
      const ready = generated.rewrite(capturedSessionId, held.slice(0, cut));
      held = held.slice(cut);
      if (!ready) return;
      emittedOutput = true;
      accumulatedText += ready;
      onEvent({ type: 'text_delta', text: ready, sessionId: capturedSessionId });
    };

    let buffer = '';
    const processLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      // Cada línea es { event: 'init' | 'step_update' | 'result', <ese mismo nombre>: { ...datos } }
      const p = event[event.event] || {};
      if (event.conversation_id) capturedSessionId = event.conversation_id;

      if (p.conversation_id) capturedSessionId = p.conversation_id;

      if (event.event === 'step_update') {
        if (p.step_type === 'agent_response' && p.text_delta) {
          // Texto nuevo tras herramientas: párrafo aparte
          if (lastWasTool && accumulatedText) {
            accumulatedText += '\n\n';
            onEvent({ type: 'text_delta', text: '\n\n', sessionId: capturedSessionId });
          }
          lastWasTool = false;
          sendText(p.text_delta);
        } else if (p.step_type === 'tool') {
          sendText('', { flush: true });
          lastWasTool = true;
          emittedOutput = true;
          const id = `agy-${p.step_index}`;
          const info = p.tool_info || {};
          if (!toolsStarted.has(id)) {
            toolsStarted.add(id);
            const { tool, input } = mapTool(p.tool_name, info.parameters || {});
            onEvent({ type: 'tool_use', id, tool, input, subagent: !!p.subagent_info, sessionId: capturedSessionId });
          }
          if (p.state === 'DONE') {
            // Antigravity no envía la salida de las herramientas, solo que han terminado
            onEvent({ type: 'tool_result', id, isError: false, content: '', sessionId: capturedSessionId });
          }
        }
      } else if (event.event === 'result') {
        usage = p.usage || null;
        if (p.duration_seconds) durationMs = Math.round(p.duration_seconds * 1000);
        if (p.status && p.status !== 'SUCCESS') failure = p.error || `Gemini terminó con estado ${p.status}`;
        // Si no llegó nada en streaming, la respuesta completa va en el resultado
        sendText(!accumulatedText && !held && p.response ? p.response : '', { flush: true });
        // Sin terminal, lo que necesita aprobación se deniega: se avisa en la respuesta
        const denied = (p.denied_actions || []).map(a => a.display_name || a.action);
        if (denied.length) {
          emittedOutput = true;
          const reason = jail
            ? 'Gemini no ha podido completar una parte porque necesitaba salir de tu carpeta.'
            : restricted
            ? 'Gemini no ha podido completar una parte porque necesitaba ejecutar programas o salir de tu carpeta. Prueba con un modelo de Claude o ChatGPT.'
            : `Acciones denegadas (necesitan el modo automático): ${[...new Set(denied)].join(', ')}`;
          const note = `${accumulatedText ? '\n\n' : ''}_${reason}_`;
          accumulatedText += note;
          onEvent({ type: 'text_delta', text: note, sessionId: capturedSessionId });
        }
      }
    };

    child.stdout.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) processLine(raw);
    });

    child.stderr.on('data', (data) => {
      const str = data.toString().trim();
      if (str) accumulatedStderr += (accumulatedStderr ? '\n' : '') + str;
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (buffer.trim()) processLine(buffer);
      sendText('', { flush: true });
      if (activeProcesses.get(owner) === child) {
        const images = generated.pending(capturedSessionId, accumulatedText);
        if (images) sendText(`${accumulatedText ? '\n\n' : ''}${images}`, { flush: true });
      }

      if (code === 0 && !failure) {
        releaseProcess(owner, child);
        removeTempDir(temp?.dir);
        onEvent({ type: 'result', result: accumulatedText, usage, sessionId: capturedSessionId });
        onDone({
          success: true,
          exitCode: code,
          sessionId: capturedSessionId,
          text: accumulatedText,
          result: durationMs || usage ? { usageSource: 'antigravity', ...(durationMs ? { duration_ms: durationMs } : {}), ...(usage ? { usage } : {}) } : null
        });
        return;
      }

      const stillOwned = activeProcesses.get(owner) === child;
      const authError = checkAuthError({ exitCode: code, failure, stderr: accumulatedStderr });
      const canRetryAuth = attempt === 0
        && !emittedOutput
        && !canceled
        && !signal
        && stillOwned
        && authError;

      if (canRetryAuth) {
        // Antigravity gestiona su OAuth en el llavero del sistema: comprobar/activar el refresco vía `agy acp`
        // antes de reintentar una vez si la sesión sigue viva.
        activeProcesses.set(owner, pendingHandle);
        // null = no contestó: puede ser la red, así que se insiste antes de dar la sesión por perdida
        retryWhileTemporary(() => probeAuth(bin), (alive) => alive === null, {
          isCanceled: () => canceled || activeProcesses.get(owner) !== pendingHandle,
          waitMs: authWaitMs,
          retryMs: authRetryMs
        })
          .then((alive) => {
            if (canceled || activeProcesses.get(owner) !== pendingHandle) {
              releaseProcess(owner, pendingHandle);
              removeTempDir(temp?.dir);
              return;
            }
            if (alive === true) {
              runAttempt(1);
              return;
            }
            releaseProcess(owner, pendingHandle);
            removeTempDir(temp?.dir);
            onError({
              success: false,
              exitCode: code,
              sessionId: capturedSessionId,
              text: accumulatedText,
              stderr: accumulatedStderr,
              message: formatFailureMessage({ code, failure, stderr: accumulatedStderr, authError: true, temporary: alive === null })
            });
          })
          .catch(() => {
            releaseProcess(owner, pendingHandle);
            removeTempDir(temp?.dir);
            onError({
              success: false,
              exitCode: code,
              sessionId: capturedSessionId,
              text: accumulatedText,
              stderr: accumulatedStderr,
              message: formatFailureMessage({ code, failure, stderr: accumulatedStderr, temporary: true })
            });
          });
        return;
      }

      releaseProcess(owner, child);
      removeTempDir(temp?.dir);
      onError({
        success: false,
        exitCode: code,
        sessionId: capturedSessionId,
        text: accumulatedText,
        stderr: accumulatedStderr,
        message: formatFailureMessage({ code, failure, stderr: accumulatedStderr, authError })
      });
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      releaseProcess(owner, child);
      removeTempDir(temp?.dir);
      onError({ success: false, message: err.message });
    });
  }

  runAttempt(0);

  return { taskId, sessionId: capturedSessionId };
}
