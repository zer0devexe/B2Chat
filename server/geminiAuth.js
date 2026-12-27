import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { geminiPackageDir, toolBinary } from './toolsManager.js';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GEMINI_MANUAL_REDIRECT_URI = 'https://codeassist.google.com/authcode';
const DEFAULT_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
];

const PROACTIVE_REFRESH_BUFFER_MS = 15 * 60 * 1000;
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
// Bastante menor que el margen de renovación: si no, el token podía caducar entre dos comprobaciones
const DEFAULT_MONITOR_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_MONITOR_DELAY_MS = 5 * 1000;
const TRANSIENT_RETRY_BASE_MS = 10 * 1000;
const TRANSIENT_RETRY_MAX_MS = 5 * 60 * 1000;
const DEFAULT_WATCH_DEBOUNCE_MS = 200;
const LOGIN_FLOW_TTL_MS = 10 * 60 * 1000;
const CLI_REFRESH_TIMEOUT_MS = 25 * 1000;
const HTTP_TIMEOUT_MS = 15 * 1000;

const PERMANENT_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'unauthorized_client',
  'invalid_client',
  'access_denied'
]);

const PROXY_AUTH_PATTERN = /\b407\b|proxy authentication required/i;

const TRANSIENT_ERROR_PATTERN = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|fetch failed|network(?:\s+error|\s+timeout)?|socket hang up|timed?\s*out|status(?:\s+code)?\s*[:=]?\s*5\d\d|\b50[0234]\b|service unavailable|bad gateway|gateway timeout|too many requests|\b429\b/i;

const PERMANENT_CLI_AUTH_PATTERNS = [
  /manual authorization is required/i,
  /invalid_grant/i,
  /unauthorized_client/i,
  /invalid_client/i,
  /access_denied/i,
  /token has been expired or revoked/i,
  /refresh token.*(?:revoked|expired|invalid|missing)/i,
  /(?:revoked|expired|invalid|missing).*refresh token/i,
  /no cached credentials/i,
  /please run the gemini cli in an interactive terminal to log in/i
];

const AUTH_ERROR_PATTERNS = [
  ...PERMANENT_CLI_AUTH_PATTERNS,
  /invalid_token/i,
  /\bunauthenticated\b/i,
  /\b401\b.*(?:unauth|auth|credential|token)/i,
  /(?:unauth|auth|credential|token).*\b401\b/i,
  /authentication required/i,
  /failed to authenticate/i,
  /request had invalid authentication credentials/i,
  /could not refresh access token/i,
  /fatalauthenticationerror/i
];

const INELIGIBLE_TIER_PATTERN = /IneligibleTierError|no longer supported for Gemini Code Assist/i;

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hashSecret(value) {
  if (typeof value !== 'string' || !value) return null;
  return crypto.createHash('sha256').update(value).digest('hex');
}

function credentialsFingerprint(creds) {
  if (!creds || (!creds.access_token && !creds.refresh_token)) return null;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([
      typeof creds.access_token === 'string' ? creds.access_token : '',
      typeof creds.refresh_token === 'string' ? creds.refresh_token : '',
      Number.isFinite(Number(creds.expiry_date)) ? Number(creds.expiry_date) : ''
    ]))
    .digest('hex');
}

/**
 * Detecta si un error de ejecución de Gemini CLI corresponde a sesión/token OAuth caducado o inválido.
 * No marca como error de auth los errores de cuenta no elegible (IneligibleTierError), errores de proxy
 * ni errores temporales de red/servidor sin rechazo OAuth explícito.
 */
export function isGeminiAuthError({ exitCode = null, failure = '', stderr = '' } = {}) {
  const combined = `${failure || ''}\n${stderr || ''}`;
  if (INELIGIBLE_TIER_PATTERN.test(combined)) return false;
  if (PROXY_AUTH_PATTERN.test(combined)) return false;
  if (PERMANENT_CLI_AUTH_PATTERNS.some((pattern) => pattern.test(combined))) return true;
  if (TRANSIENT_ERROR_PATTERN.test(combined)) return false;
  if (exitCode === 41) return true;
  return AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Detecta si un fallo del respaldo por CLI confirma de forma inequívoca que la sesión fue revocada
 * o requiere autorización manual (evita falsos positivos con stderr genérico o fallos temporales).
 */
function isPermanentCliAuthError({ exitCode = null, stderr = '', timedOut = false } = {}) {
  if (timedOut) return false;
  const text = String(stderr || '');
  if (INELIGIBLE_TIER_PATTERN.test(text)) return false;
  if (PROXY_AUTH_PATTERN.test(text)) return false;
  if (PERMANENT_CLI_AUTH_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (TRANSIENT_ERROR_PATTERN.test(text)) return false;
  if (exitCode === 41 && /authentication required/i.test(text)) return true;
  return false;
}

/**
 * Extrae el correo electrónico del payload de un id_token JWT (sin registrar ni exponer el token).
 */
export function decodeJwtEmail(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const payload = JSON.parse(Buffer.from(normalized + '='.repeat(pad), 'base64').toString('utf-8'));
    return typeof payload?.email === 'string' && payload.email.includes('@') ? payload.email : null;
  } catch {
    return null;
  }
}

/**
 * Extrae el código de autorización (y opcionalmente el state) tanto si el admin pegó solo el código
 * como si pegó la URL completa de redirección de Google.
 */
export function extractAuthorizationCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return { code: null, state: null, error: null };
  if (/^https?:\/\//i.test(raw) || raw.includes('code=')) {
    try {
      const candidate = /^https?:\/\//i.test(raw) ? raw : `https://codeassist.google.com/authcode?${raw.replace(/^\?/, '')}`;
      const parsed = new URL(candidate);
      return {
        code: parsed.searchParams.get('code')?.trim() || null,
        state: parsed.searchParams.get('state')?.trim() || null,
        error: parsed.searchParams.get('error')?.trim() || null
      };
    } catch {
      // Si no es una URL válida, intentar tratarlo como código literal
    }
  }
  return { code: raw, state: null, error: null };
}

function defaultGeminiHomeDir() {
  const baseHome = process.env.GEMINI_CLI_HOME || os.homedir();
  return path.join(baseHome, '.gemini');
}

function defaultFindBundleDir(binaryResolver = () => toolBinary('gemini')) {
  const pkg = geminiPackageDir();
  if (pkg) {
    const bundle = path.join(pkg, 'bundle');
    if (fs.existsSync(bundle)) return bundle;
  }
  try {
    const bin = binaryResolver();
    if (bin && fs.existsSync(bin)) {
      const resolved = fs.realpathSync(bin);
      const dir = path.dirname(resolved);
      if (path.basename(dir) === 'bundle') return dir;
      const sibling = path.join(dir, 'bundle');
      if (fs.existsSync(sibling)) return sibling;
      const parentBundle = path.join(dir, '..', 'bundle');
      if (fs.existsSync(parentBundle)) return parentBundle;
    }
  } catch {
    // sin bundle detectable desde el binario
  }
  return null;
}

/**
 * Lee client_id, client_secret y scopes públicos del cliente OAuth de Gemini CLI directamente
 * desde el bundle instalado (evita incrustar credenciales OAuth en el repositorio).
 */
export function readGeminiOAuthClientConfig({ bundleDir = null, binaryResolver = () => toolBinary('gemini') } = {}) {
  const envId = process.env.GEMINI_OAUTH_CLIENT_ID?.trim();
  const envSecret = process.env.GEMINI_OAUTH_CLIENT_SECRET?.trim();
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret, scopes: DEFAULT_OAUTH_SCOPES };
  }

  const dir = bundleDir || defaultFindBundleDir(binaryResolver);
  if (!dir || !fs.existsSync(dir)) return null;

  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => {
        const full = path.join(dir, f);
        let size = 0;
        try { size = fs.statSync(full).size; } catch {}
        return { full, size };
      })
      // El chunk principal del core suele ser el más grande y contiene oauth2.ts
      .sort((a, b) => b.size - a.size);
  } catch {
    return null;
  }

  for (const { full } of files) {
    let text;
    try {
      text = fs.readFileSync(full, 'utf-8');
    } catch {
      continue;
    }
    if (!text.includes('OAUTH_CLIENT_ID')) continue;
    const idMatch = text.match(/OAUTH_CLIENT_ID\s*=\s*["']([^"']+\.apps\.googleusercontent\.com)["']/);
    const secretMatch = text.match(/OAUTH_CLIENT_SECRET\s*=\s*["']([^"']+)["']/);
    if (idMatch && secretMatch) {
      const scopeBlock = text.match(/OAUTH_SCOPE\s*=\s*\[([\s\S]*?)\]/);
      const scopes = scopeBlock
        ? [...scopeBlock[1].matchAll(/["'](https:\/\/[^"']+)["']/g)].map((m) => m[1])
        : DEFAULT_OAUTH_SCOPES;
      return {
        clientId: idMatch[1],
        clientSecret: secretMatch[1],
        scopes: scopes.length ? scopes : DEFAULT_OAUTH_SCOPES
      };
    }
  }
  return null;
}

function atomicWriteJson(filePath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify(data, null, 2);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    fs.writeFileSync(filePath, content, { mode });
  }
  try { fs.chmodSync(filePath, mode); } catch {}
}

function defaultRunCliRefresh(binary) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const args = ['models', 'list', '-o', 'json'];
    const env = { ...process.env, NO_BROWSER: 'true' };
    const opts = { timeout: CLI_REFRESH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env, windowsHide: true };
    const cb = (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: typeof err?.code === 'number' ? err.code : err ? 1 : 0,
        timedOut: Boolean(err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT'),
        stdout: String(stdout || ''),
        stderr: String(stderr || err?.message || '')
      });
    };
    if (isWin) execFile('cmd.exe', ['/c', binary, ...args], opts, cb);
    else execFile(binary, args, opts, cb);
  });
}

/**
 * Crea un gestor aislado del ciclo de vida OAuth de Gemini CLI (renovar tokens, detectar caducidad,
 * avisos al administrador y flujo «Cambiar cuenta de Gemini»).
 */
export function createGeminiAuthManager({
  getHomeDir = defaultGeminiHomeDir,
  getBinary = () => toolBinary('gemini'),
  getClientConfig = null,
  fetchImpl = globalThis.fetch,
  runCliRefresh = defaultRunCliRefresh,
  now = () => Date.now(),
  transientRetryBaseMs = TRANSIENT_RETRY_BASE_MS,
  transientRetryMaxMs = TRANSIENT_RETRY_MAX_MS,
  watchDebounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
  scheduleTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearScheduledTimer = (t) => clearTimeout(t)
} = {}) {
  let cachedClientConfig = null;
  let refreshPromise = null;
  let refreshing = false;
  let needsReauth = false;
  let reauthMarkedAt = 0;
  let rejectedFingerprint = null;
  let rejectedRefreshTokenHash = null;
  let lastWrittenFingerprint = null;
  let notice = null;
  let lastError = null;
  let lastRefreshAt = null;
  let transientFailures = 0;
  let nextRetryAt = 0;
  let retryTimer = null;
  let pendingFlow = null; // { id, codeVerifier, state, authUrl, redirectUri, startedAt, expiresAt, status, error }
  let monitorTimer = null;
  let initialTimer = null;
  let credsWatcher = null;
  let watchDebounceTimer = null;
  let monitorActive = false;
  let emitting = false;
  const listeners = new Set();

  const paths = () => {
    const dir = getHomeDir();
    return {
      dir,
      oauthCreds: path.join(dir, 'oauth_creds.json'),
      googleAccounts: path.join(dir, 'google_accounts.json'),
      settings: path.join(dir, 'settings.json')
    };
  };

  function resolveClientConfig() {
    if (getClientConfig) return getClientConfig();
    if (cachedClientConfig) return cachedClientConfig;
    cachedClientConfig = readGeminiOAuthClientConfig({ binaryResolver: getBinary });
    return cachedClientConfig;
  }

  function readCredentials() {
    const { oauthCreds } = paths();
    try {
      if (!fs.existsSync(oauthCreds)) return null;
      const parsed = JSON.parse(fs.readFileSync(oauthCreds, 'utf-8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeCredentials(nextTokens, { merge = true } = {}) {
    const { oauthCreds } = paths();
    const existing = merge ? (readCredentials() || {}) : {};
    const cleaned = Object.fromEntries(
      Object.entries(nextTokens || {}).filter(([, v]) => v !== null && v !== undefined)
    );
    const merged = { ...existing, ...cleaned };
    atomicWriteJson(oauthCreds, merged, { mode: 0o600 });
    lastWrittenFingerprint = credentialsFingerprint(merged);
    return merged;
  }

  function readGoogleAccountsFile() {
    const { googleAccounts } = paths();
    try {
      if (!fs.existsSync(googleAccounts)) return { active: null, old: [] };
      const parsed = JSON.parse(fs.readFileSync(googleAccounts, 'utf-8'));
      const active = typeof parsed?.active === 'string' ? parsed.active : null;
      const old = Array.isArray(parsed?.old) ? parsed.old.filter((x) => typeof x === 'string') : [];
      return { active, old };
    } catch {
      return { active: null, old: [] };
    }
  }

  function writeGoogleAccount(email) {
    if (!email || typeof email !== 'string') return;
    const { googleAccounts } = paths();
    const accounts = readGoogleAccountsFile();
    if (accounts.active && accounts.active !== email && !accounts.old.includes(accounts.active)) {
      accounts.old.push(accounts.active);
    }
    accounts.old = accounts.old.filter((e) => e !== email);
    accounts.active = email;
    atomicWriteJson(googleAccounts, accounts, { mode: 0o600 });
  }

  function clearGoogleAccountActive() {
    const { googleAccounts } = paths();
    if (!fs.existsSync(googleAccounts)) return;
    const accounts = readGoogleAccountsFile();
    if (accounts.active) {
      if (!accounts.old.includes(accounts.active)) accounts.old.push(accounts.active);
      accounts.active = null;
      atomicWriteJson(googleAccounts, accounts, { mode: 0o600 });
    }
  }

  function ensureOAuthPersonalSetting() {
    const { settings } = paths();
    let current = {};
    try {
      if (fs.existsSync(settings)) {
        const parsed = JSON.parse(fs.readFileSync(settings, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
      }
    } catch {
      current = {};
    }
    const security = current.security && typeof current.security === 'object' ? { ...current.security } : {};
    const auth = security.auth && typeof security.auth === 'object' ? { ...security.auth } : {};
    if (auth.selectedType === 'oauth-personal') return;
    auth.selectedType = 'oauth-personal';
    security.auth = auth;
    atomicWriteJson(settings, { ...current, security }, { mode: 0o600 });
  }

  function readConnectedAccount(creds = readCredentials()) {
    if (!creds || (!creds.access_token && !creds.refresh_token)) return null;
    const { active } = readGoogleAccountsFile();
    if (active) return active;
    return decodeJwtEmail(creds.id_token);
  }

  function isTokenExpired(creds = readCredentials(), bufferMs = EXPIRY_BUFFER_MS) {
    if (!creds) return true;
    if (!creds.access_token) return true;
    const expiry = Number(creds.expiry_date);
    if (!Number.isFinite(expiry) || expiry <= 0) return false;
    return now() >= expiry - bufferMs;
  }

  function cleanupExpiredFlow() {
    if (pendingFlow && pendingFlow.expiresAt <= now()) {
      pendingFlow = null;
    }
  }

  function getPublicLoginFlow() {
    cleanupExpiredFlow();
    if (!pendingFlow) {
      return { status: 'idle', authUrl: null, startedAt: null, expiresAt: null, error: null };
    }
    return {
      status: pendingFlow.status,
      authUrl: pendingFlow.authUrl,
      startedAt: pendingFlow.startedAt,
      expiresAt: pendingFlow.expiresAt,
      error: pendingFlow.error || null
    };
  }

  function clearTransientRetry({ resetCount = true } = {}) {
    if (retryTimer) {
      clearScheduledTimer(retryTimer);
      retryTimer = null;
    }
    nextRetryAt = 0;
    if (resetCount) transientFailures = 0;
  }

  function scheduleTransientRetry({ force = false, failedFingerprint = null } = {}) {
    if (retryTimer) {
      clearScheduledTimer(retryTimer);
      retryTimer = null;
    }
    transientFailures += 1;
    const delayMs = Math.min(transientRetryMaxMs, transientRetryBaseMs * (2 ** (transientFailures - 1)));
    nextRetryAt = now() + delayMs;
    retryTimer = scheduleTimer(() => {
      retryTimer = null;
      nextRetryAt = 0;
      const currentCreds = readCredentials();
      if (!currentCreds) return;
      syncCredentialsChange(currentCreds, { emit: true });
      if (needsReauth) return;
      const currentFp = credentialsFingerprint(currentCreds);
      if (failedFingerprint && currentFp !== failedFingerprint && !isTokenExpired(currentCreds, PROACTIVE_REFRESH_BUFFER_MS)) {
        transientFailures = 0;
        lastError = null;
        emitChange();
        return;
      }
      return refreshToken({ force, reason: 'retry', bufferMs: PROACTIVE_REFRESH_BUFFER_MS }).catch(() => {});
    }, delayMs);
    return delayMs;
  }

  /**
   * Comprueba si oauth_creds.json cambió tras una marca permanente de reauth y limpia el estado
   * automáticamente para recuperar la sesión sin intervención manual.
   */
  function syncCredentialsChange(creds = readCredentials(), { emit = true } = {}) {
    if (!needsReauth) return false;
    const hasCreds = !!(creds && (creds.access_token || creds.refresh_token));
    if (!hasCreds) return false;

    const currentFp = credentialsFingerprint(creds);
    const currentRtHash = hashSecret(creds.refresh_token);
    const expired = isTokenExpired(creds, 0);

    let recovered = false;
    if (rejectedFingerprint === null) {
      recovered = !!(creds.refresh_token || !expired);
    } else if (currentFp !== rejectedFingerprint) {
      if (rejectedRefreshTokenHash === null) {
        recovered = !!(creds.refresh_token || !expired);
      } else if (currentRtHash && currentRtHash !== rejectedRefreshTokenHash) {
        recovered = true;
      } else if (!expired) {
        recovered = true;
      }
    } else if (!expired && reauthMarkedAt > 0) {
      try {
        const mtimeMs = fs.statSync(paths().oauthCreds).mtimeMs;
        if (mtimeMs > reauthMarkedAt) recovered = true;
      } catch {}
    }

    if (!recovered) return false;

    needsReauth = false;
    reauthMarkedAt = 0;
    rejectedFingerprint = null;
    rejectedRefreshTokenHash = null;
    notice = null;
    lastError = null;
    clearTransientRetry({ resetCount: true });
    if (emit && !emitting) emitChange();
    return true;
  }

  function getState() {
    const creds = readCredentials();
    syncCredentialsChange(creds, { emit: !emitting });
    const hasCreds = !!(creds && (creds.access_token || creds.refresh_token));
    const expiresAt = Number.isFinite(Number(creds?.expiry_date)) && Number(creds.expiry_date) > 0
      ? Number(creds.expiry_date)
      : null;
    const expired = hasCreds ? isTokenExpired(creds, 0) : false;
    const account = hasCreds ? readConnectedAccount(creds) : null;
    return {
      loggedIn: hasCreds && !needsReauth,
      hasCredentials: hasCreds,
      account,
      expiresAt,
      expired,
      hasRefreshToken: !!(creds && creds.refresh_token),
      refreshing,
      needsReauth,
      notice,
      lastError,
      lastRefreshAt,
      loginFlow: getPublicLoginFlow()
    };
  }

  function emitChange() {
    if (emitting) return;
    emitting = true;
    try {
      const snapshot = getState();
      for (const listener of listeners) {
        try { listener(snapshot); } catch {}
      }
    } finally {
      emitting = false;
    }
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function markReauthRequired(detail, { reason = 'reauth_required', creds = readCredentials() } = {}) {
    clearTransientRetry({ resetCount: true });
    needsReauth = true;
    reauthMarkedAt = now();
    rejectedFingerprint = credentialsFingerprint(creds);
    rejectedRefreshTokenHash = hashSecret(creds?.refresh_token);
    lastError = detail || 'Sesión de Gemini caducada o revocada';
    notice = `La sesión de Gemini no se pudo renovar automáticamente${detail ? ` (${detail})` : ''}. Usa «Cambiar cuenta de Gemini» en Clave y modo → Herramientas del servidor para iniciar sesión de nuevo.`;
    emitChange();
    return { ok: false, refreshed: false, reauthRequired: true, reason, message: notice };
  }

  async function fetchUserEmail(accessToken) {
    if (!accessToken || typeof fetchImpl !== 'function') return null;
    try {
      const res = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
      if (!res.ok) return null;
      const info = await res.json();
      if (typeof info?.email === 'string' && info.email.includes('@')) {
        writeGoogleAccount(info.email);
        return info.email;
      }
    } catch {
      // No bloquear la renovación por un fallo consultando userinfo
    }
    return null;
  }

  async function refreshViaRefreshToken(creds) {
    const config = resolveClientConfig();
    if (!config?.clientId || !config?.clientSecret) {
      return { attempted: false, reason: 'missing_client_config' };
    }
    if (typeof fetchImpl !== 'function') {
      return { attempted: false, reason: 'no_fetch' };
    }

    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token'
    });

    let res;
    try {
      res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
    } catch (err) {
      return { attempted: true, ok: false, transient: true, error: err?.message || 'Error de red al renovar con Google' };
    }

    let payload = {};
    try {
      payload = await res.json();
    } catch {
      payload = {};
    }

    if (!res.ok || !payload.access_token) {
      const errCode = String(payload.error || '').toLowerCase();
      const errDesc = payload.error_description || payload.error || `HTTP ${res.status}`;
      // Si el cliente OAuth cambió tras actualizar Gemini CLI, invalidar caché para permitir respaldo
      if ((errCode === 'invalid_client' || errCode === 'unauthorized_client') && !getClientConfig) {
        cachedClientConfig = null;
      }
      const isPermanent = PERMANENT_OAUTH_ERRORS.has(errCode) || (res.status === 400 && /invalid_grant|expired|revoked/i.test(String(errDesc)));
      return {
        attempted: true,
        ok: false,
        permanent: isPermanent,
        transient: !isPermanent,
        code: errCode || `http_${res.status}`,
        error: String(errDesc)
      };
    }

    const expiresIn = Number(payload.expires_in);
    const updated = writeCredentials({
      access_token: payload.access_token,
      // Google normalmente no devuelve un nuevo refresh_token al refrescar: conservar el actual
      refresh_token: payload.refresh_token || creds.refresh_token,
      token_type: payload.token_type || creds.token_type || 'Bearer',
      scope: payload.scope || creds.scope,
      ...(payload.id_token ? { id_token: payload.id_token } : {}),
      expiry_date: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : creds.expiry_date
    });

    const emailFromJwt = decodeJwtEmail(updated.id_token);
    if (emailFromJwt) writeGoogleAccount(emailFromJwt);
    else if (!readGoogleAccountsFile().active) await fetchUserEmail(updated.access_token);

    return { attempted: true, ok: true, method: 'refresh_token', credentials: updated };
  }

  async function refreshViaCliFallback(previousExpiry) {
    const binary = getBinary();
    const res = await runCliRefresh(binary);
    const updated = readCredentials();
    const newExpiry = Number(updated?.expiry_date || 0);
    const refreshed = !!(updated?.access_token && !isTokenExpired(updated, EXPIRY_BUFFER_MS) && (newExpiry > (previousExpiry || 0) || res.ok));
    if (refreshed) {
      if (!readGoogleAccountsFile().active) {
        const jwtEmail = decodeJwtEmail(updated.id_token);
        if (jwtEmail) writeGoogleAccount(jwtEmail);
        else await fetchUserEmail(updated.access_token);
      }
      return { ok: true, method: 'cli', credentials: updated };
    }
    const permanentAuthFailure = isPermanentCliAuthError({
      exitCode: res.exitCode,
      stderr: res.stderr,
      timedOut: Boolean(res.timedOut)
    });
    return {
      ok: false,
      permanent: permanentAuthFailure,
      error: permanentAuthFailure
        ? 'Gemini CLI requiere autorización manual'
        : (res.stderr || `Gemini CLI finalizó con código ${res.exitCode}`).split('\n').slice(-2).join(' ').trim()
    };
  }

  async function doRefresh({ force = false, reason = 'manual', bufferMs = PROACTIVE_REFRESH_BUFFER_MS } = {}) {
    const creds = readCredentials();
    syncCredentialsChange(creds, { emit: true });

    if (!creds || (!creds.access_token && !creds.refresh_token)) {
      if (reason === 'on_error' || reason === 'manual') {
        return markReauthRequired('no hay credenciales de Google guardadas', { reason: 'no_credentials', creds: null });
      }
      return { ok: false, refreshed: false, reauthRequired: false, reason: 'no_credentials', message: 'Gemini no está conectado.' };
    }

    // No martillear a Google en cada tick con un refresh_token ya rechazado definitivamente
    if (needsReauth && reason !== 'manual') {
      return { ok: false, refreshed: false, reauthRequired: true, reason: 'reauth_required', message: notice };
    }

    if (!force && !needsReauth && !isTokenExpired(creds, bufferMs)) {
      // Aprovechar para completar el correo en caché si todavía no lo tenemos
      if (!readGoogleAccountsFile().active) {
        const jwtEmail = decodeJwtEmail(creds.id_token);
        if (jwtEmail) {
          writeGoogleAccount(jwtEmail);
          emitChange();
        } else if (creds.access_token) {
          const email = await fetchUserEmail(creds.access_token);
          if (email) emitChange();
        }
      }
      return { ok: true, refreshed: false, account: readConnectedAccount(creds) };
    }

    if (!creds.refresh_token) {
      return markReauthRequired('falta el refresh_token de Google', { reason: 'missing_refresh_token', creds });
    }

    clearTransientRetry({ resetCount: false });
    refreshing = true;
    emitChange();

    try {
      const previousExpiry = Number(creds.expiry_date || 0);
      const direct = await refreshViaRefreshToken(creds);
      if (direct.ok) {
        clearTransientRetry({ resetCount: true });
        needsReauth = false;
        reauthMarkedAt = 0;
        rejectedFingerprint = null;
        rejectedRefreshTokenHash = null;
        notice = null;
        lastError = null;
        lastRefreshAt = now();
        emitChange();
        return { ok: true, refreshed: true, method: 'refresh_token', account: readConnectedAccount(direct.credentials) };
      }

      if (direct.permanent) {
        return markReauthRequired(
          direct.code === 'invalid_grant' ? 'token revocado o caducado (invalid_grant)' : direct.error,
          { reason: direct.code || 'invalid_grant', creds }
        );
      }

      // Respaldo con Gemini CLI si el refresco HTTP directo no se pudo intentar o falló de forma no permanente
      const cli = await refreshViaCliFallback(previousExpiry);
      if (cli.ok) {
        clearTransientRetry({ resetCount: true });
        needsReauth = false;
        reauthMarkedAt = 0;
        rejectedFingerprint = null;
        rejectedRefreshTokenHash = null;
        notice = null;
        lastError = null;
        lastRefreshAt = now();
        emitChange();
        return { ok: true, refreshed: true, method: 'cli', account: readConnectedAccount(cli.credentials) };
      }

      if (cli.permanent) {
        return markReauthRequired(cli.error, { reason: 'cli_auth_required', creds });
      }

      // Fallo transitorio (red, 5xx, timeout o CLI sin rechazo OAuth definitivo):
      // nunca pedir reconexión manual; reintentar con backoff exponencial acotado.
      const detail = direct.error || cli.error || 'error temporal de conexión';
      lastError = detail;
      const retryInMs = scheduleTransientRetry({
        force: force || reason === 'on_error',
        failedFingerprint: credentialsFingerprint(creds)
      });
      emitChange();
      return {
        ok: false,
        refreshed: false,
        reauthRequired: false,
        reason: 'transient_error',
        retryInMs,
        message: `Error temporal al renovar la sesión de Gemini (${detail}). Se reintentará automáticamente.`
      };
    } finally {
      refreshing = false;
      emitChange();
    }
  }

  function refreshToken(options = {}) {
    if (refreshPromise) return refreshPromise;
    refreshPromise = doRefresh(options).finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  /**
   * Cierra sesión de la cuenta actual de Google en Gemini CLI (borra oauth_creds.json y limpia la cuenta activa).
   */
  function logoutAccount() {
    const { oauthCreds } = paths();
    try { fs.rmSync(oauthCreds, { force: true }); } catch {}
    try { clearGoogleAccountActive(); } catch {}
    clearTransientRetry({ resetCount: true });
    pendingFlow = null;
    needsReauth = false;
    reauthMarkedAt = 0;
    rejectedFingerprint = null;
    rejectedRefreshTokenHash = null;
    lastWrittenFingerprint = null;
    notice = null;
    lastError = null;
    emitChange();
    return { ok: true, auth: getState() };
  }

  /**
   * Inicia el flujo de administrador «Cambiar cuenta de Gemini»:
   * Conserva intacta la sesión actual mientras el admin completa el inicio de sesión en Google
   * (si se cancela, caduca o falla el código, la cuenta previa sigue funcionando sin cortes).
   * Genera URL de autorización Google OAuth (PKCE S256 + select_account consent).
   */
  function startAccountSwitch(_options = {}) {
    const config = resolveClientConfig();
    if (!config?.clientId || !config?.clientSecret) {
      throw new Error('No se encontró la configuración OAuth de Gemini CLI. Instala o actualiza Gemini CLI en Herramientas del servidor.');
    }

    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    const state = crypto.randomBytes(32).toString('hex');

    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: GEMINI_MANUAL_REDIRECT_URI,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'select_account consent',
      scope: (config.scopes || DEFAULT_OAUTH_SCOPES).join(' '),
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
      state
    });

    const authUrl = `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
    const startedAt = now();
    const expiresAt = startedAt + LOGIN_FLOW_TTL_MS;

    pendingFlow = {
      id: crypto.randomBytes(8).toString('hex'),
      codeVerifier,
      state,
      authUrl,
      redirectUri: GEMINI_MANUAL_REDIRECT_URI,
      startedAt,
      expiresAt,
      status: 'pending',
      error: null
    };

    emitChange();

    return {
      ok: true,
      authUrl,
      expiresAt,
      auth: getState()
    };
  }

  /**
   * Completa el inicio de sesión intercambiando el código de autorización pegado por el administrador.
   */
  async function completeAccountSwitch(codeInput) {
    cleanupExpiredFlow();
    if (!pendingFlow) {
      throw new Error('No hay ningún inicio de sesión de Gemini en curso o ha caducado. Pulsa «Cambiar cuenta de Gemini» para empezar de nuevo.');
    }

    const extracted = extractAuthorizationCode(codeInput);
    if (extracted.error) {
      pendingFlow.error = `Google devolvió un error: ${extracted.error}`;
      emitChange();
      throw new Error(pendingFlow.error);
    }
    if (!extracted.code) {
      throw new Error('Pega el código de autorización que te ha mostrado Google.');
    }
    if (extracted.state && extracted.state !== pendingFlow.state) {
      throw new Error('El parámetro state no coincide con el inicio de sesión en curso. Inicia el flujo de nuevo.');
    }

    const config = resolveClientConfig();
    if (!config?.clientId || !config?.clientSecret) {
      throw new Error('No se encontró la configuración OAuth de Gemini CLI.');
    }

    const flow = pendingFlow;
    flow.status = 'completing';
    flow.error = null;
    emitChange();

    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code: extracted.code,
      code_verifier: flow.codeVerifier,
      redirect_uri: flow.redirectUri,
      grant_type: 'authorization_code'
    });

    let res;
    try {
      res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
    } catch (err) {
      flow.status = 'pending';
      flow.error = `No se pudo contactar con Google: ${err?.message || 'error de red'}`;
      emitChange();
      throw new Error(flow.error);
    }

    let payload = {};
    try {
      payload = await res.json();
    } catch {
      payload = {};
    }

    if (!res.ok || !payload.access_token) {
      const desc = payload.error_description || payload.error || `HTTP ${res.status}`;
      flow.status = 'pending';
      flow.error = `Google rechazó el código de autorización (${desc}). Genera un enlace nuevo si el código ya se usó o caducó.`;
      emitChange();
      throw new Error(flow.error);
    }

    const existingCreds = readCredentials();
    syncCredentialsChange(existingCreds, { emit: false });
    const hasWorkingRefreshToken = !!(existingCreds?.refresh_token && !needsReauth);
    if (!payload.refresh_token && hasWorkingRefreshToken) {
      flow.status = 'pending';
      flow.error = 'Google no devolvió un refresh_token (necesario para mantener la sesión activa). Se ha conservado tu sesión actual; revoca el acceso previo en tu cuenta de Google o vuelve a aceptar los permisos e inténtalo de nuevo.';
      emitChange();
      throw new Error(flow.error);
    }

    const expiresIn = Number(payload.expires_in);
    const saved = writeCredentials({
      access_token: payload.access_token,
      refresh_token: payload.refresh_token || undefined,
      token_type: payload.token_type || 'Bearer',
      scope: payload.scope || (config.scopes || DEFAULT_OAUTH_SCOPES).join(' '),
      ...(payload.id_token ? { id_token: payload.id_token } : {}),
      expiry_date: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : undefined
    }, { merge: false });

    ensureOAuthPersonalSetting();

    let account = await fetchUserEmail(saved.access_token);
    if (!account) {
      account = decodeJwtEmail(saved.id_token);
      if (account) writeGoogleAccount(account);
      else clearGoogleAccountActive();
    }

    clearTransientRetry({ resetCount: true });
    pendingFlow = null;
    needsReauth = false;
    reauthMarkedAt = 0;
    rejectedFingerprint = null;
    rejectedRefreshTokenHash = null;
    notice = null;
    lastError = null;
    lastRefreshAt = now();
    emitChange();

    return {
      ok: true,
      account,
      hasRefreshToken: !!saved.refresh_token,
      auth: getState()
    };
  }

  function cancelAccountSwitch() {
    if (pendingFlow) {
      pendingFlow = null;
      emitChange();
    }
    return { ok: true, auth: getState() };
  }

  function ensureCredsWatcher() {
    if (credsWatcher || !monitorActive) return;
    const { dir } = paths();
    if (!fs.existsSync(dir)) return;
    try {
      credsWatcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename !== 'oauth_creds.json') return;
        if (watchDebounceTimer) clearScheduledTimer(watchDebounceTimer);
        watchDebounceTimer = scheduleTimer(() => {
          watchDebounceTimer = null;
          if (!monitorActive) return;
          const creds = readCredentials();
          const fp = credentialsFingerprint(creds);
          if (fp && fp === lastWrittenFingerprint) return;
          const recovered = syncCredentialsChange(creds, { emit: true });
          if (creds && (recovered || isTokenExpired(creds, PROACTIVE_REFRESH_BUFFER_MS))) {
            refreshToken({ force: false, reason: 'creds_changed', bufferMs: PROACTIVE_REFRESH_BUFFER_MS }).catch(() => {});
          }
        }, watchDebounceMs);
      });
      credsWatcher.on('error', () => {
        try { credsWatcher?.close(); } catch {}
        credsWatcher = null;
      });
      credsWatcher.unref?.();
    } catch {
      credsWatcher = null;
    }
  }

  function startMonitor({ intervalMs = DEFAULT_MONITOR_INTERVAL_MS, initialDelayMs = INITIAL_MONITOR_DELAY_MS } = {}) {
    stopMonitor();
    monitorActive = true;
    ensureCredsWatcher();
    const tick = () => {
      ensureCredsWatcher();
      const creds = readCredentials();
      if (!creds) return;
      syncCredentialsChange(creds, { emit: true });
      if (needsReauth) return;
      if (nextRetryAt > now()) return;
      refreshToken({ force: false, reason: 'periodic', bufferMs: PROACTIVE_REFRESH_BUFFER_MS }).catch(() => {});
    };
    if (initialDelayMs >= 0) {
      initialTimer = setTimeout(tick, initialDelayMs);
      initialTimer.unref?.();
    }
    monitorTimer = setInterval(tick, intervalMs);
    monitorTimer.unref?.();
  }

  function stopMonitor() {
    monitorActive = false;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    if (watchDebounceTimer) {
      clearScheduledTimer(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (credsWatcher) {
      try { credsWatcher.close(); } catch {}
      credsWatcher = null;
    }
    clearTransientRetry({ resetCount: false });
  }

  return {
    getState,
    readCredentials,
    readConnectedAccount,
    isTokenExpired,
    refreshToken,
    logoutAccount,
    startAccountSwitch,
    completeAccountSwitch,
    cancelAccountSwitch,
    startMonitor,
    stopMonitor,
    onChange
  };
}

const defaultManager = createGeminiAuthManager();

export const getGeminiAuthState = () => defaultManager.getState();
export const isGeminiTokenExpired = (creds, bufferMs) => defaultManager.isTokenExpired(creds, bufferMs);
export const refreshGeminiOAuthToken = (options) => defaultManager.refreshToken(options);
export const logoutGeminiAccount = () => defaultManager.logoutAccount();
export const startGeminiAccountSwitch = (options) => defaultManager.startAccountSwitch(options);
export const completeGeminiAccountSwitch = (codeInput) => defaultManager.completeAccountSwitch(codeInput);
export const cancelGeminiAccountSwitch = () => defaultManager.cancelAccountSwitch();
export const startGeminiAuthMonitor = (options) => defaultManager.startMonitor(options);
export const stopGeminiAuthMonitor = () => defaultManager.stopMonitor();
export const onGeminiAuthChange = (listener) => defaultManager.onChange(listener);
