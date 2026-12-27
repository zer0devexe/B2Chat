import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolBinary } from './toolsManager.js';

const CHECK_INTERVAL_MS = 5_000;
// account/read con refreshToken fuerza la renovación incluso antes de la caducidad.
const EXPIRY_MARGIN_MS = 15 * 60_000;
const RETRY_MAX_MS = 60_000;
let retry = null;
let refreshInProgress = null;
let reconnect = null;
const listeners = new Set();

export const getCodexBinary = () => toolBinary('codex');

export function readCodexAuth() {
  try {
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
    const { auth_mode, tokens, last_refresh } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (auth_mode ? auth_mode !== 'chatgpt' : !tokens) return { managed: false };
    const access = tokens?.access_token || '';
    let expiresAt = null;
    try {
      const { exp } = JSON.parse(Buffer.from(access.split('.')[1], 'base64url'));
      if (typeof exp === 'number' && Number.isFinite(exp)) expiresAt = exp * 1000;
    } catch {
      // Cuando no hay una fecha legible, el siguiente error de autenticación activa la renovación.
    }
    return {
      managed: true,
      expiresAt,
      version: createHash('sha256').update(JSON.stringify([access, tokens?.refresh_token, last_refresh])).digest('hex')
    };
  } catch {
    // Codex también puede guardar la sesión en el llavero del sistema.
    return {};
  }
}

function setReconnect(auth) {
  const changed = Boolean(reconnect) !== Boolean(auth);
  // En el llavero no hay versión que observar para detectar un nuevo inicio de sesión.
  reconnect = auth ? { version: auth.version, checkAt: auth.version ? Infinity : Date.now() + 60_000 } : null;
  clearTimeout(retry?.timer);
  retry = null;
  if (changed) for (const listener of listeners) listener(Boolean(reconnect));
}

export function onCodexReconnectChanged(listener) {
  listeners.add(listener);
}

export const codexReconnectRequired = () => Boolean(reconnect);

export function markCodexReconnectRequired() {
  if (!reconnect) console.warn('[codex] ChatGPT rechazó la sesión renovada. Reconecta ChatGPT.');
  setReconnect(readCodexAuth());
}

// No basta un 401 genérico ni un perfil en caché para dar por perdida la sesión.
function refreshOutcome(response) {
  if (response.error) {
    const error = JSON.stringify(response.error);
    return /invalid_grant|not logged in|login required|refresh[ _]token[^\n]{0,80}(?:expired|revoked|reused|invalidated|already (?:been )?used)/i.test(error)
      ? 'denied' : 'temporary';
  }
  const account = response.result?.account;
  if (account === null) return 'denied';
  return account?.type || 'temporary';
}

// El propio CLI renueva y guarda los tokens de su sesión gestionada.
function refreshWithCodex() {
  return new Promise(resolve => {
    const bin = getCodexBinary();
    const shell = process.platform === 'win32' && /\.cmd$/i.test(bin);
    const child = spawn(shell ? `"${bin}" app-server` : bin, shell ? [] : ['app-server'], {
      shell, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    let buffer = '';
    let finished = false;
    const finish = (outcome = 'temporary') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      resolve(outcome);
    };
    const timer = setTimeout(finish, 20_000);
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    child.on('error', () => finish());
    child.on('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return finish();
      let newline;
      while (!finished && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let response;
        try { response = JSON.parse(line); } catch { continue; }
        if (response.id === 1) {
          if (response.error) return finish();
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/read', params: { refreshToken: true } });
        } else if (response.id === 2) {
          return finish(refreshOutcome(response));
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'bluechat', version: '1.0.0' } } });
  });
}

function scheduleRetry(auth, rejected) {
  const delay = Math.min((retry?.delay || 2_500) * 2, RETRY_MAX_MS);
  clearTimeout(retry?.timer);
  const timer = setTimeout(() => ensureCodexAuth(), delay);
  timer.unref();
  retry = { version: auth.version, rejected, delay, at: Date.now() + delay, timer };
}

// Una sola renovación a la vez, compartida entre tareas y comprobaciones periódicas.
export function ensureCodexAuth({ rejected, manual = false } = {}) {
  if (refreshInProgress) {
    // Un 401 concurrente invalida el uso del token anterior si falla la renovación anticipada.
    if (rejected && rejected.version === refreshInProgress.version) refreshInProgress.refused = true;
    return refreshInProgress.promise;
  }
  const auth = readCodexAuth();
  const pending = reconnect || retry;
  // Una lectura fallida durante la escritura de auth.json no demuestra un nuevo inicio de sesión.
  if (auth.managed === false || (pending && auth.version && auth.version !== pending.version)) {
    setReconnect(null);
  }
  if (auth.managed === false) return 'unmanaged';
  const expiring = auth.expiresAt != null && auth.expiresAt <= Date.now() + EXPIRY_MARGIN_MS;
  if (rejected && auth.version && auth.version !== rejected.version && !expiring) return 'ready';
  if (!rejected && !expiring && !reconnect && !retry) return 'ready';
  if (retry && rejected) retry.rejected = true;
  const attempt = { version: auth.version, refused: Boolean(rejected || retry?.rejected) };
  // «reconnect» bloquea el intento si no hay credencial utilizable. Solo reconnect activa el aviso.
  const available = current => !attempt.refused && current.expiresAt > Date.now() ? 'ready' : 'reconnect';
  if (!manual && (Date.now() < reconnect?.checkAt || Date.now() < retry?.at)) return available(auth);

  console.info(`[codex] Renovando sesión de ChatGPT (${attempt.refused ? 'fallo de autenticación' : 'comprobación de sesión'}).`);
  refreshInProgress = attempt;
  attempt.promise = refreshWithCodex().catch(() => 'temporary').then(outcome => {
    const updated = readCodexAuth();
    if (updated.managed === false || outcome === 'apiKey') {
      setReconnect(null);
      return 'unmanaged';
    }
    // El RPC puede fallar después de guardar la renovación o devolver un perfil en caché.
    const renewed = updated.version && updated.version !== auth.version
      && (updated.expiresAt == null || updated.expiresAt > Date.now());
    if (renewed || (!auth.version && outcome === 'chatgpt')) {
      setReconnect(null);
      console.info('[codex] Sesión de ChatGPT renovada.');
      return 'ready';
    }
    if (outcome === 'denied') {
      if (!reconnect) console.warn('[codex] ChatGPT rechazó la renovación. Reconecta ChatGPT.');
      setReconnect(updated);
    } else if (reconnect) {
      reconnect.checkAt = Date.now() + 60_000;
    } else {
      scheduleRetry(updated, attempt.refused);
      console.warn('[codex] Renovación temporalmente no disponible. Se reintentará automáticamente.');
    }
    return available(updated);
  }).finally(() => { refreshInProgress = null; });
  return attempt.promise;
}

export function startCodexAuthChecks() {
  ensureCodexAuth();
  setInterval(ensureCodexAuth, CHECK_INTERVAL_MS).unref();
}
