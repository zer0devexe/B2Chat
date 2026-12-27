// Mantiene viva la sesión de la cuenta de Claude del servidor (OAuth del CLI de Claude Code).
//
// El token de acceso dura unas horas. El propio CLI lo renueva con el refresh token cuando hace una
// petición y al token le quedan menos de 5 minutos; aquí se le pide que lo haga (con «claude -p /usage», que
// no gasta cuota) justo antes de que caduque, y también cuando una tarea falla por autenticación. No sirve «claude auth status»:
// con una cuenta ya usada puede responder «loggedIn: true» sin renovar nada. Se deja la renovación al CLI
// a propósito: rota el refresh token y coordina varios procesos con su propio bloqueo; si BlueChat lo
// renovara por su cuenta, podría invalidar la sesión de una tarea en marcha.
//
// Si el servidor de Anthropic rechaza el refresh token, el CLI vacía los tokens del archivo: esa es la señal de que
// hay que volver a iniciar sesión. Cualquier otro fallo (sin red, tiempo agotado…) es pasajero y se reintenta.
//
// Nunca se leen ni se registran los tokens: solo sus fechas de caducidad.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { exec } from 'child_process';
import { retryWhileTemporary } from './authWait.js';
import { toolBinary } from './toolsManager.js';
import { DATA_DIR } from './paths.js';

const CHECK_EVERY_MS = 2 * 60 * 1000;
// El CLI solo renueva cuando al token le quedan 5 minutos o menos: pedirlo antes no haría nada
const RENEW_AHEAD_MS = 4.5 * 60 * 1000;
// Con el aviso puesto se mira a menudo si alguien ha vuelto a iniciar sesión (solo se lee el archivo)
const CHECK_WITH_NOTICE_MS = 10 * 1000;
// Espera entre intentos tras un fallo pasajero: 5 s, 10 s, 20 s… hasta 5 minutos
const RETRY_BASE_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
// Una tarea que espera la renovación insiste cada pocos segundos; si el fallo pasa, sigue sola
const TASK_RETRY_MS = 3 * 1000;
// «/usage» arranca el CLI entero: con margen para que no se corte a medias de guardar el token nuevo
const RENEW_TIMEOUT_MS = 60 * 1000;

export const CLAUDE_RELOGIN_MESSAGE = 'La sesión de la cuenta de Claude del servidor ha caducado y no se ha podido renovar automáticamente. '
  + 'Un administrador debe volver a iniciar sesión en el servidor con «pnpm auth:login» (o «claude auth login»).';

export const CLAUDE_TEMPORARY_AUTH_MESSAGE = 'No se ha podido renovar la sesión de la cuenta de Claude del servidor por un problema temporal '
  + '(la conexión o el propio Claude). El servidor lo sigue intentando solo: vuelve a probar en unos minutos.';

// Textos con los que Claude Code avisa de que la sesión o la clave no valen
const AUTH_ERROR_RE = /Failed to authenticate|Failed to refresh OAuth token|OAuth access token could not be refreshed|OAuth (?:session|token)[^\n]{0,60}(?:expired|revoked|invalid)|token (?:has )?expired|Invalid API key|invalid[_ ]x-api-key|Please run \/login|authentication_error|\b401\b[^\n]{0,40}(?:Unauthorized|authentication)/i;

export function isClaudeAuthError(text) {
  return AUTH_ERROR_RE.test(String(text || ''));
}

// Rechazo definitivo: solo se arregla iniciando sesión de nuevo
const PERMANENT_RE = /invalid_grant|token (?:has been |was |is )?revoked|refresh token (?:is no longer valid|has expired|expired|not found)|reached its time limit|session expired and could not be refreshed/i;
// Causa pasajera: manda sobre lo anterior, porque el CLI puede dar los dos mensajes a la vez
const TRANSIENT_RE = /\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ENOSPC)\b|network|fetch failed|socket hang up|timed? ?out|unable to connect|connection (?:error|refused|reset)|another Claude Code process|refresh lock|disk quota|Keychain|overloaded|rate.?limit|\b(?:429|50[0-4]|529)\b/i;

/** 'permanent' si hay que volver a iniciar sesión; 'transient' en cualquier otro caso (también si no se sabe) */
export function classifyClaudeAuthFailure(text) {
  const value = String(text || '');
  return PERMANENT_RE.test(value) && !TRANSIENT_RE.test(value) ? 'permanent' : 'transient';
}

/** ¿El propio error dice que la causa es pasajera (red, bloqueo de otro proceso, servicio saturado…)? */
export function isTemporaryAuthError(text) {
  return TRANSIENT_RE.test(String(text || ''));
}

function hosterMode() {
  return (process.env.MODE || 'Hoster').trim().toLowerCase() !== 'client';
}

/** ¿La tarea usa la cuenta del servidor (y no una API key propia o del .env)? */
export function usesHostClaudeLogin(apiKey = null) {
  return hosterMode() && !String(apiKey || '').trim() && !String(process.env.ANTHROPIC_API_KEY || '').trim();
}

// Con un token de larga duración en el entorno el CLI no usa la sesión guardada: no hay nada que renovar
const usesEnvToken = () => !!String(process.env.CLAUDE_CODE_OAUTH_TOKEN || '').trim();

function credentialsPath() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, '.credentials.json');
}

/**
 * Estado de la sesión guardada en disco, sin los tokens. En macOS va en el llavero y no hay archivo.
 * { stored, changedAt, expiresAt, refreshExpiresAt, canRefresh }
 * `ended`: el CLI vació los tokens porque Anthropic rechazó el refresh token.
 */
export function readHostLoginState() {
  try {
    const file = credentialsPath();
    const oauth = JSON.parse(fs.readFileSync(file, 'utf-8')).claudeAiOauth;
    if (oauth?.refreshToken === '' && !oauth.accessToken) return { stored: false, ended: true };
    if (!oauth?.accessToken) return { stored: false };
    return {
      stored: true,
      changedAt: fs.statSync(file).mtimeMs,
      expiresAt: Number(oauth.expiresAt) || null,
      refreshExpiresAt: Number(oauth.refreshTokenExpiresAt) || null,
      canRefresh: !!oauth.refreshToken
    };
  } catch {
    return { stored: false };
  }
}

const isExpired = (state, now = Date.now()) => !!(state.expiresAt && state.expiresAt <= now);
// Identifica la sesión guardada sin tocar los tokens. No sirve la fecha del archivo: el CLI también guarda ahí
// las sesiones de los servidores MCP.
const signature = (state) => JSON.stringify([state.stored, state.expiresAt, state.refreshExpiresAt, state.canRefresh]);
const at = (ms) => new Date(ms).toLocaleString('es-ES');

// --------------------------------------------------------------------------
// Aviso para el administrador (null = todo en orden)
// --------------------------------------------------------------------------
let notice = null;
let noticeSignature = null; // sesión que había en disco al poner el aviso
const listeners = new Set();

export function onClaudeAuthChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setNotice(next) {
  const changed = (notice?.code || null) !== (next?.code || null);
  notice = next;
  if (!changed) return;
  for (const fn of listeners) {
    try {
      fn(notice);
    } catch (err) {
      console.warn('[Claude] Error avisando del estado de la sesión:', err.message);
    }
  }
}

/**
 * Aviso vigente. Si el administrador ya ha vuelto a iniciar sesión (hay otra sesión en disco, sin caducar),
 * desaparece sin esperar a la comprobación.
 */
export function getClaudeAuthNotice() {
  if (notice) {
    const state = readHostLoginState();
    if (state.stored && !isExpired(state) && signature(state) !== noticeSignature) {
      console.log(`[Claude] Sesión de la cuenta restablecida${state.expiresAt ? `; válida hasta ${at(state.expiresAt)}` : ''}.`);
      clearFailures();
    }
  }
  return notice;
}

const redact = (text) => String(text).replace(/sk-ant-[\w-]+/g, '[oculto]').slice(0, 160);

/** Una tarea ha fallado por autenticación y no se ha podido arreglar: mostrar el aviso */
export function reportClaudeAuthFailure(detail = '') {
  console.warn(`[Claude] La cuenta del servidor no está autenticada${detail ? ` (${redact(detail)})` : ''}.`);
  noticeSignature = signature(readHostLoginState());
  setNotice({ code: 'relogin_required', message: CLAUDE_RELOGIN_MESSAGE, at: notice?.at || Date.now() });
  scheduleCheck();
}

/** Una tarea ha terminado bien con la cuenta del servidor: la sesión funciona, sobra cualquier aviso */
export function reportClaudeAuthSuccess() {
  if (notice) clearFailures();
}

// --------------------------------------------------------------------------
// Renovación (una sola a la vez aunque fallen varias tareas juntas)
// --------------------------------------------------------------------------
let inflight = null;
let failures = 0; // fallos seguidos
let nextRetryAt = 0;
let failedSignature = null; // sesión con la que falló: si cambia, no hay que esperar

export const claudeRenewalDelay = (count) => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, count - 1));

function clearFailures() {
  failures = 0;
  nextRetryAt = 0;
  failedSignature = null;
  setNotice(null);
}

function failRenewal(kind, detail) {
  failures++;
  nextRetryAt = Date.now() + (kind === 'permanent' ? RETRY_MAX_MS : claudeRenewalDelay(failures));
  failedSignature = signature(readHostLoginState());
  if (kind === 'permanent') {
    reportClaudeAuthFailure(detail);
  } else {
    console.warn(`[Claude] No se ha podido renovar la sesión (${redact(detail)}): fallo temporal, se reintentará en ${Math.round((nextRetryAt - Date.now()) / 1000)} s.`);
    scheduleCheck();
  }
  return { ok: false, permanent: kind === 'permanent' };
}

/** Motivo por el que la sesión guardada no se puede renovar de ningún modo (null = se puede intentar) */
function unrenewableReason(state) {
  if (state.ended) return 'Anthropic ha rechazado el refresh token';
  if (state.stored && !state.canRefresh) return 'sin refresh token';
  if (state.refreshExpiresAt && state.refreshExpiresAt <= Date.now()) return `el refresh token caducó el ${at(state.refreshExpiresAt)}`;
  return null;
}

function runClaude(args) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // se renueva la sesión OAuth, no se comprueba una clave
    const command = [`"${toolBinary('claude')}"`, ...args].join(' ');
    const child = exec(command, { cwd: os.homedir(), env, timeout: RENEW_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    child.stdin?.end();
  });
}

// Comando local del CLI que consulta la cuenta (y por eso renueva el token) sin llamar a ningún modelo.
// Sin hooks, servidores MCP ni transcripción en disco. Los ajustes van en un archivo por las comillas de cmd.exe.
function refreshLogin() {
  const settings = path.join(DATA_DIR, '.tmp', 'claude-renew-settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
  return runClaude(['-p', '/usage', '--no-session-persistence', '--strict-mcp-config', '--settings', `"${settings}"`]);
}

async function readAuthStatus() {
  const { stdout } = await runClaude(['auth', 'status']);
  try {
    const json = stdout.match(/\{[\s\S]*\}/);
    if (json) return JSON.parse(json[0]);
  } catch {}
  return null;
}

// Resumen del fallo para el registro (la salida del CLI no se vuelca entera)
function describeFailure({ error, stdout, stderr }) {
  if (error?.killed) return 'tiempo de espera agotado';
  if (error?.code === 127 || error?.code === 'ENOENT') return 'no se encuentra el ejecutable de Claude';
  return stderr.trim() || (error && stdout.trim()) || 'el CLI no renovó la sesión';
}

async function renew(reason) {
  const before = readHostLoginState();
  const blocked = unrenewableReason(before);
  if (blocked) return failRenewal('permanent', blocked);
  console.log(`[Claude] Renovando la sesión de la cuenta del servidor (${reason})…`);
  const run = await refreshLogin();
  const after = readHostLoginState();
  // Con archivo de credenciales se comprueba la nueva caducidad; en el llavero de macOS solo queda lo que diga el CLI
  const status = after.stored || after.ended ? null : await readAuthStatus();
  if (after.stored ? !isExpired(after) : status?.loggedIn === true) {
    const renewed = after.expiresAt && after.expiresAt !== before.expiresAt;
    console.log(`[Claude] Sesión ${renewed ? 'renovada' : 'vigente'}${after.expiresAt ? `; válida hasta ${at(after.expiresAt)}` : ''}.`);
    clearFailures();
    return { ok: true, expiresAt: after.expiresAt || null };
  }
  const ended = unrenewableReason(after) || (status?.loggedIn === false ? 'no hay ninguna sesión iniciada' : null);
  if (ended) return failRenewal('permanent', ended);
  const kind = run.error?.killed ? 'transient' : classifyClaudeAuthFailure(`${run.stdout}\n${run.stderr}`);
  return failRenewal(kind, describeFailure(run));
}

/**
 * Pedir al CLI que renueve la sesión. Devuelve { ok, expiresAt? }; si falla, `permanent` dice si hay que volver a
 * iniciar sesión (true) o es algo pasajero (false). `reason` solo sirve para el registro.
 */
export function renewClaudeLogin(reason = 'comprobación') {
  if (!hosterMode()) return Promise.resolve({ ok: false, skipped: true });
  if (inflight) return inflight;
  inflight = renew(reason)
    .catch((err) => failRenewal('transient', err.message))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Renovación para una tarea que está esperando: ante un fallo pasajero se insiste hasta `waitMs` */
export async function renewClaudeLoginForTask(reason, isCanceled = () => false, waitMs = undefined) {
  return retryWhileTemporary(
    () => renewClaudeLogin(reason),
    (result) => !result.ok && !result.permanent && !result.skipped,
    { isCanceled, waitMs, retryMs: TASK_RETRY_MS }
  );
}

/** ¿Hay que renovar la sesión antes de lanzar una tarea? (caducada o rechazada) */
export function claudeLoginNeedsRenewal() {
  if (!hosterMode() || usesEnvToken()) return false;
  const state = readHostLoginState();
  return !!state.ended || (state.stored && isExpired(state));
}

// --------------------------------------------------------------------------
// Comprobación periódica
// --------------------------------------------------------------------------
export async function checkClaudeLogin() {
  if (!hosterMode() || usesEnvToken()) return;
  const state = readHostLoginState();
  getClaudeAuthNotice(); // por si el administrador ya volvió a entrar
  if (!state.stored && !state.ended) return; // sin sesión en disco (llavero de macOS o sin conectar): lo resuelve cada tarea
  if (state.stored && !isExpired(state, Date.now() + RENEW_AHEAD_MS)) return;
  // Tras un fallo se espera, salvo que la sesión guardada ya sea otra
  if (Date.now() < nextRetryAt && signature(state) === failedSignature) return;
  if (state.stored && !state.canRefresh && !isExpired(state)) return; // aún sirve y no se puede renovar
  await renewClaudeLogin(state.stored ? `el token caduca el ${at(state.expiresAt)}` : 'sesión rechazada');
}

let started = false;
let timer = null;

// Próxima comprobación: antes de lo normal si hay un reintento pendiente o se espera un nuevo inicio de sesión
function scheduleCheck(delay = null) {
  if (!started) return;
  let wait = delay ?? (notice ? CHECK_WITH_NOTICE_MS : CHECK_EVERY_MS);
  if (delay === null && nextRetryAt > Date.now()) wait = Math.min(wait, nextRetryAt - Date.now());
  clearTimeout(timer);
  timer = setTimeout(() => {
    checkClaudeLogin()
      .catch((err) => console.warn('[Claude] Error comprobando la sesión:', err.message))
      .finally(() => scheduleCheck());
  }, wait);
  timer.unref?.();
}

export function startClaudeAuthKeeper() {
  if (started) return;
  started = true;
  scheduleCheck(5000);
}
