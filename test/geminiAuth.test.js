import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  createGeminiAuthManager,
  decodeJwtEmail,
  extractAuthorizationCode,
  isGeminiAuthError,
  readGeminiOAuthClientConfig
} from '../server/geminiAuth.js';
import { executeGeminiTask } from '../server/geminiRunner.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bluechat-gemini-auth-'));
}

function makeFakeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.fake-signature`;
}

function fakeClientConfig() {
  return {
    clientId: 'test-client.apps.googleusercontent.com',
    clientSecret: 'test-secret',
    scopes: [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ]
  };
}

function createFakeChild() {
  const child = new EventEmitter();
  child.pid = 999999;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  return child;
}

test('isGeminiAuthError detecta caducidad y rechaza IneligibleTierError, proxy y errores de red', () => {
  assert.equal(isGeminiAuthError({ exitCode: 41 }), true);
  assert.equal(isGeminiAuthError({ stderr: 'Manual authorization is required' }), true);
  assert.equal(isGeminiAuthError({ stderr: 'OAuth error: invalid_grant' }), true);
  assert.equal(isGeminiAuthError({ failure: 'Request had invalid authentication credentials (401)' }), true);
  assert.equal(isGeminiAuthError({ exitCode: 1, stderr: 'IneligibleTierError: no longer supported for Gemini Code Assist' }), false);
  assert.equal(isGeminiAuthError({ exitCode: 1, stderr: 'ENOENT: file not found' }), false);
  assert.equal(isGeminiAuthError({ exitCode: 1, stderr: '407 Proxy Authentication Required' }), false);
  assert.equal(isGeminiAuthError({ exitCode: 41, stderr: 'FatalAuthenticationError: Failed to authenticate: fetch failed (ECONNREFUSED)' }), false);
  assert.equal(isGeminiAuthError({ exitCode: 1, stderr: 'Could not refresh access token: 503 Service Unavailable' }), false);
});

test('decodeJwtEmail y extractAuthorizationCode procesan códigos y URLs completas', () => {
  const jwt = makeFakeJwt({ email: 'nueva.cuenta@gmail.com' });
  assert.equal(decodeJwtEmail(jwt), 'nueva.cuenta@gmail.com');
  assert.equal(decodeJwtEmail('not-a-jwt'), null);

  assert.deepEqual(extractAuthorizationCode('4/0ABC_raw_code'), { code: '4/0ABC_raw_code', state: null, error: null });
  assert.deepEqual(
    extractAuthorizationCode('https://codeassist.google.com/authcode?code=4%2F0XYZ&state=abc123'),
    { code: '4/0XYZ', state: 'abc123', error: null }
  );
  assert.deepEqual(
    extractAuthorizationCode('https://codeassist.google.com/authcode?error=access_denied'),
    { code: null, state: null, error: 'access_denied' }
  );
});

test('renovación automática por refresh_token conserva refresh_token, actualiza expiry y nunca expone tokens', async () => {
  const dir = makeTempDir();
  try {
    let currentTime = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'old-access-token',
      refresh_token: 'persisted-refresh-token',
      token_type: 'Bearer',
      expiry_date: currentTime - 60_000
    }));

    const calls = [];
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      now: () => currentTime,
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        if (url.includes('oauth2.googleapis.com/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: 'fresh-access-token',
              expires_in: 3600,
              token_type: 'Bearer',
              id_token: makeFakeJwt({ email: 'pro@gmail.com' })
            })
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      }
    });

    // Dos llamadas simultáneas deben fusionarse en una sola petición a Google
    const [r1, r2] = await Promise.all([
      manager.refreshToken({ force: false, reason: 'periodic' }),
      manager.refreshToken({ force: false, reason: 'periodic' })
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r1.refreshed, true);
    assert.equal(r2.ok, true);
    assert.equal(calls.length, 1);

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8'));
    assert.equal(saved.access_token, 'fresh-access-token');
    assert.equal(saved.refresh_token, 'persisted-refresh-token');
    assert.equal(saved.expiry_date, currentTime + 3_600_000);

    const state = manager.getState();
    assert.equal(state.loggedIn, true);
    assert.equal(state.account, 'pro@gmail.com');
    assert.equal(state.needsReauth, false);
    assert.equal(state.notice, null);

    // El estado público nunca debe contener tokens
    const serialized = JSON.stringify(state);
    assert.equal(serialized.includes('fresh-access-token'), false);
    assert.equal(serialized.includes('persisted-refresh-token'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid_grant marca needsReauth con aviso claro para el administrador', async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'expired',
      refresh_token: 'revoked-token',
      expiry_date: Date.now() - 10_000
    }));

    let notified = 0;
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
      })
    });
    manager.onChange(() => { notified++; });

    const res = await manager.refreshToken({ force: true, reason: 'on_error' });
    assert.equal(res.ok, false);
    assert.equal(res.reauthRequired, true);
    assert.ok(notified >= 1);

    const state = manager.getState();
    assert.equal(state.loggedIn, false);
    assert.equal(state.needsReauth, true);
    assert.match(state.notice, /Cambiar cuenta de Gemini/);
    assert.equal(JSON.stringify(state).includes('revoked-token'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('respaldo por CLI renueva credenciales cuando no se lee configuración del bundle', async () => {
  const dir = makeTempDir();
  try {
    const nowMs = Date.now();
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'old',
      refresh_token: 'rt',
      expiry_date: nowMs - 10_000
    }));

    let cliCalled = false;
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: () => null,
      runCliRefresh: async () => {
        cliCalled = true;
        fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
          access_token: 'cli-refreshed',
          refresh_token: 'rt',
          id_token: makeFakeJwt({ email: 'cli@gmail.com' }),
          expiry_date: nowMs + 3_600_000
        }));
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' };
      }
    });

    const res = await manager.refreshToken({ force: true, reason: 'periodic' });
    assert.equal(cliCalled, true);
    assert.equal(res.ok, true);
    assert.equal(res.method, 'cli');
    assert.equal(manager.getState().account, 'cli@gmail.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flujo «Cambiar cuenta de Gemini»: conserva la sesión previa hasta completar, genera URL PKCE y reemplaza atómicamente', async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'old-account-token',
      refresh_token: 'old-refresh',
      expiry_date: Date.now() + 3_600_000
    }));
    fs.writeFileSync(path.join(dir, 'google_accounts.json'), JSON.stringify({
      active: 'antigua@gmail.com',
      old: []
    }));

    let exchangedBody = null;
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      fetchImpl: async (url, opts) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          exchangedBody = new URLSearchParams(opts.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: 'new-account-access',
              refresh_token: 'new-account-refresh',
              expires_in: 3600,
              token_type: 'Bearer',
              scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email'
            })
          };
        }
        if (url.includes('oauth2/v2/userinfo')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ email: 'nueva@gmail.com' })
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      }
    });

    // 1. Iniciar cambio: conserva las credenciales previas activas hasta completar el nuevo login
    const started = manager.startAccountSwitch({ clearCurrent: true });
    assert.equal(started.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'oauth_creds.json')), true);
    const preservedCreds = JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8'));
    assert.equal(preservedCreds.refresh_token, 'old-refresh');
    const currentAccounts = JSON.parse(fs.readFileSync(path.join(dir, 'google_accounts.json'), 'utf-8'));
    assert.equal(currentAccounts.active, 'antigua@gmail.com');
    assert.equal(started.auth.loggedIn, true);
    assert.equal(started.auth.account, 'antigua@gmail.com');

    const authUrl = new URL(started.authUrl);
    assert.equal(authUrl.origin + authUrl.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://codeassist.google.com/authcode');
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.equal(authUrl.searchParams.get('prompt'), 'select_account consent');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const stateParam = authUrl.searchParams.get('state');
    assert.ok(stateParam && stateParam.length >= 32);

    // State erróneo debe ser rechazado sin romper la sesión previa
    await assert.rejects(
      () => manager.completeAccountSwitch('https://codeassist.google.com/authcode?code=bad&state=wrong-state'),
      /state no coincide/i
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8')).refresh_token, 'old-refresh');

    // 2. Completar con URL completa o código válido reemplaza atómicamente
    const completed = await manager.completeAccountSwitch(`https://codeassist.google.com/authcode?code=4%2FNEW_CODE&state=${stateParam}`);
    assert.equal(completed.ok, true);
    assert.equal(completed.account, 'nueva@gmail.com');
    assert.equal(completed.hasRefreshToken, true);
    assert.equal(exchangedBody.get('code'), '4/NEW_CODE');
    assert.equal(exchangedBody.get('grant_type'), 'authorization_code');
    assert.ok(exchangedBody.get('code_verifier'));

    const creds = JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8'));
    assert.equal(creds.access_token, 'new-account-access');
    assert.equal(creds.refresh_token, 'new-account-refresh');

    const accounts = JSON.parse(fs.readFileSync(path.join(dir, 'google_accounts.json'), 'utf-8'));
    assert.equal(accounts.active, 'nueva@gmail.com');
    assert.deepEqual(accounts.old, ['antigua@gmail.com']);

    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8'));
    assert.equal(settings.security.auth.selectedType, 'oauth-personal');

    const finalState = manager.getState();
    assert.equal(finalState.loggedIn, true);
    assert.equal(finalState.account, 'nueva@gmail.com');
    assert.equal(finalState.loginFlow.status, 'idle');
    assert.equal(JSON.stringify(finalState).includes('new-account-access'), false);
    assert.equal(JSON.stringify(finalState).includes('new-account-refresh'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelar, dejar caducar o fallar un cambio de cuenta mantiene intacta la sesión en marcha', async () => {
  const dir = makeTempDir();
  try {
    let currentTime = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'working-access',
      refresh_token: 'working-refresh',
      expiry_date: currentTime + 3_600_000
    }));
    fs.writeFileSync(path.join(dir, 'google_accounts.json'), JSON.stringify({
      active: 'actual@gmail.com',
      old: []
    }));

    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      now: () => currentTime,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'Code already used' })
      })
    });

    // 1. Cancelar deja todo intacto
    manager.startAccountSwitch({ clearCurrent: true });
    manager.cancelAccountSwitch();
    assert.equal(manager.getState().loggedIn, true);
    assert.equal(manager.getState().account, 'actual@gmail.com');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8')).refresh_token, 'working-refresh');

    // 2. Código rechazado por Google deja todo intacto
    manager.startAccountSwitch({ clearCurrent: true });
    await assert.rejects(() => manager.completeAccountSwitch('bad-code'), /Google rechazó el código/i);
    assert.equal(manager.getState().loggedIn, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8')).refresh_token, 'working-refresh');

    // 3. Flujo caducado deja todo intacto
    currentTime += 15 * 60 * 1000;
    assert.equal(manager.getState().loginFlow.status, 'idle');
    assert.equal(manager.getState().loggedIn, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8')).refresh_token, 'working-refresh');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('completeAccountSwitch nunca sobrescribe una sesión con refresh_token si Google omite refresh_token', async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'working-access',
      refresh_token: 'working-refresh',
      expiry_date: Date.now() + 3_600_000
    }));
    fs.writeFileSync(path.join(dir, 'google_accounts.json'), JSON.stringify({
      active: 'actual@gmail.com',
      old: []
    }));

    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'access-without-refresh',
          expires_in: 3600,
          token_type: 'Bearer'
        })
      })
    });

    manager.startAccountSwitch();
    await assert.rejects(
      () => manager.completeAccountSwitch('valid-code-no-refresh'),
      /refresh_token/i
    );

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8'));
    assert.equal(saved.access_token, 'working-access');
    assert.equal(saved.refresh_token, 'working-refresh');
    const state = manager.getState();
    assert.equal(state.loggedIn, true);
    assert.equal(state.account, 'actual@gmail.com');
    assert.equal(state.loginFlow.status, 'pending');
    assert.match(state.loginFlow.error, /refresh_token/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallos transitorios en on_error (red, 5xx, timeout) no piden reconexión y reintentan con backoff exponencial acotado', async () => {
  const dir = makeTempDir();
  try {
    let currentTime = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'old-access',
      refresh_token: 'good-refresh',
      expiry_date: currentTime - 10_000
    }));

    const scheduled = [];
    let attempt = 0;
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      now: () => currentTime,
      transientRetryBaseMs: 100,
      transientRetryMaxMs: 350,
      scheduleTimer: (fn, ms) => {
        const entry = { fn, ms, canceled: false };
        scheduled.push(entry);
        return entry;
      },
      clearScheduledTimer: (entry) => {
        if (entry) entry.canceled = true;
      },
      runCliRefresh: async () => ({ ok: false, exitCode: 1, stderr: 'fetch failed: ETIMEDOUT' }),
      fetchImpl: async () => {
        attempt++;
        if (attempt === 1) throw new Error('network error');
        if (attempt === 2) return { ok: false, status: 503, json: async () => ({ error: 'temporarily_unavailable' }) };
        if (attempt === 3) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        if (attempt === 4) return { ok: false, status: 502, json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'recovered-access',
            expires_in: 3600,
            id_token: makeFakeJwt({ email: 'ok@gmail.com' })
          })
        };
      }
    });

    // Fallo 1 (red) con reason 'on_error': NO marca needsReauth ni muestra aviso
    const r1 = await manager.refreshToken({ force: true, reason: 'on_error' });
    assert.equal(r1.ok, false);
    assert.equal(r1.reauthRequired, false);
    assert.equal(r1.reason, 'transient_error');
    assert.equal(r1.retryInMs, 100);
    assert.equal(manager.getState().needsReauth, false);
    assert.equal(manager.getState().notice, null);
    assert.equal(manager.getState().loggedIn, true);

    // Disparar backoff 2 (503) -> 200ms
    await scheduled[0].fn();
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].ms, 200);
    assert.equal(manager.getState().needsReauth, false);

    // Disparar backoff 3 (timeout) -> tope 350ms
    await scheduled[1].fn();
    assert.equal(scheduled.length, 3);
    assert.equal(scheduled[2].ms, 350);
    assert.equal(manager.getState().needsReauth, false);

    // Disparar backoff 4 (502) -> sigue acotado en 350ms
    await scheduled[2].fn();
    assert.equal(scheduled.length, 4);
    assert.equal(scheduled[3].ms, 350);
    assert.equal(manager.getState().needsReauth, false);

    // Disparar backoff 5 -> Google responde 200 y se recupera sin intervención
    await scheduled[3].fn();
    const finalState = manager.getState();
    assert.equal(finalState.loggedIn, true);
    assert.equal(finalState.needsReauth, false);
    assert.equal(finalState.notice, null);
    assert.equal(finalState.account, 'ok@gmail.com');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'oauth_creds.json'), 'utf-8')).access_token, 'recovered-access');
    manager.stopMonitor();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing_client_config con fallo genérico o temporal del CLI no marca needsReauth por falso positivo', async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'oauth_creds.json'), JSON.stringify({
      access_token: 'expired',
      refresh_token: 'rt-1',
      expiry_date: Date.now() - 10_000
    }));

    const nonPermanentCases = [
      { ok: false, exitCode: 1, stderr: 'Unknown command: models' },
      { ok: false, exitCode: 1, stderr: 'Could not refresh access token: ETIMEDOUT' },
      { ok: false, exitCode: 41, stderr: 'FatalAuthenticationError: Failed to authenticate: fetch failed' },
      { ok: false, exitCode: 41, stderr: '' },
      { ok: false, exitCode: 1, stderr: '407 Proxy Authentication Required' },
      { ok: false, exitCode: 1, timedOut: true, stderr: 'Manual authorization is required' }
    ];

    for (const cliResult of nonPermanentCases) {
      const manager = createGeminiAuthManager({
        getHomeDir: () => dir,
        getClientConfig: () => null,
        runCliRefresh: async () => cliResult,
        scheduleTimer: () => ({}),
        clearScheduledTimer: () => {}
      });
      const res = await manager.refreshToken({ force: true, reason: 'on_error' });
      assert.equal(res.reauthRequired, false, `No debe pedir reauth para: ${JSON.stringify(cliResult)}`);
      assert.equal(manager.getState().needsReauth, false);
      assert.equal(manager.getState().notice, null);
    }

    // En cambio un rechazo definitivo del CLI sí debe marcar needsReauth
    const permanentManager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: () => null,
      runCliRefresh: async () => ({ ok: false, exitCode: 41, stderr: 'FatalAuthenticationError: Manual authorization is required' })
    });
    const permRes = await permanentManager.refreshToken({ force: true, reason: 'periodic' });
    assert.equal(permRes.reauthRequired, true);
    assert.equal(permanentManager.getState().needsReauth, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tras invalid_grant no martillea a Google en cada tick y se recupera automáticamente cuando cambia oauth_creds.json', async () => {
  const dir = makeTempDir();
  try {
    let currentTime = 1_700_000_000_000;
    const credsFile = path.join(dir, 'oauth_creds.json');
    fs.writeFileSync(credsFile, JSON.stringify({
      access_token: 'expired-1',
      refresh_token: 'revoked-rt',
      expiry_date: currentTime - 10_000
    }));

    const seenRefreshTokens = [];
    const manager = createGeminiAuthManager({
      getHomeDir: () => dir,
      getClientConfig: fakeClientConfig,
      now: () => currentTime,
      watchDebounceMs: 25,
      fetchImpl: async (_url, opts) => {
        const body = new URLSearchParams(opts.body);
        const rt = body.get('refresh_token');
        seenRefreshTokens.push(rt);
        if (rt === 'revoked-rt') {
          return {
            ok: false,
            status: 400,
            json: async () => ({ error: 'invalid_grant', error_description: 'Token revoked' })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'fresh-after-recovery',
            expires_in: 3600,
            id_token: makeFakeJwt({ email: 'recuperada@gmail.com' })
          })
        };
      }
    });

    // 1. Primer intento: invalid_grant -> marca needsReauth
    const r1 = await manager.refreshToken({ force: false, reason: 'periodic' });
    assert.equal(r1.reauthRequired, true);
    assert.equal(seenRefreshTokens.length, 1);

    // 2. Ticks posteriores con el mismo refresh_token rechazado NO vuelven a llamar a Google
    const r2 = await manager.refreshToken({ force: false, reason: 'periodic' });
    const r3 = await manager.refreshToken({ force: true, reason: 'pre_task' });
    assert.equal(r2.reauthRequired, true);
    assert.equal(r3.reauthRequired, true);
    assert.equal(seenRefreshTokens.length, 1);

    // 3. Con el monitor activo, si oauth_creds.json cambia externamente a un nuevo refresh_token (aunque el access_token esté caducado),
    //    se detecta de inmediato, se limpia needsReauth y se renueva automáticamente.
    let recoveredResolve;
    const recoveredPromise = new Promise((resolve) => { recoveredResolve = resolve; });
    manager.onChange((snap) => {
      if (snap.loggedIn && !snap.needsReauth && snap.account === 'recuperada@gmail.com') {
        recoveredResolve(snap);
      }
    });
    manager.startMonitor({ intervalMs: 60_000, initialDelayMs: -1 });

    try {
      fs.writeFileSync(credsFile, JSON.stringify({
        access_token: 'expired-2',
        refresh_token: 'brand-new-rt',
        expiry_date: currentTime - 5_000
      }));

      let watchTimeout;
      const recovered = await Promise.race([
        recoveredPromise,
        new Promise((_, reject) => {
          watchTimeout = setTimeout(() => reject(new Error('No se recuperó automáticamente tras cambiar oauth_creds.json')), 2000);
        })
      ]).finally(() => clearTimeout(watchTimeout));
      assert.equal(recovered.loggedIn, true);
      assert.equal(recovered.needsReauth, false);
      assert.equal(recovered.notice, null);
      assert.equal(recovered.account, 'recuperada@gmail.com');
      assert.deepEqual(seenRefreshTokens, ['revoked-rt', 'brand-new-rt']);
    } finally {
      manager.stopMonitor();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGeminiOAuthClientConfig lee el cliente público desde el bundle sintético sin secretos en código', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'chunk-test.js'), `
      var OAUTH_CLIENT_ID = "123456-abc.apps.googleusercontent.com";
      var OAUTH_CLIENT_SECRET = "synthetic-public-secret";
      var OAUTH_SCOPE = ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email"];
    `);
    const cfg = readGeminiOAuthClientConfig({ bundleDir: dir });
    assert.equal(cfg.clientId, '123456-abc.apps.googleusercontent.com');
    assert.equal(cfg.clientSecret, 'synthetic-public-secret');
    assert.equal(cfg.scopes.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executeGeminiTask renueva el token al fallar por auth y reintenta la tarea exactamente una vez', async () => {
  const prevApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    let spawnCount = 0;
    let refreshCount = 0;
    const result = await new Promise((resolve, reject) => {
      executeGeminiTask({
        prompt: 'hola',
        owner: 'test-gemini-retry-ok',
        onEvent: () => {},
        onDone: (res) => resolve(res),
        onError: (err) => reject(new Error(err.message)),
        _deps: {
          getGeminiBinary: () => 'gemini',
          getGeminiAuthState: () => ({ hasCredentials: true, expired: false, needsReauth: false }),
          refreshGeminiOAuthToken: async () => {
            refreshCount++;
            return { ok: true, refreshed: true };
          },
          spawn: () => {
            spawnCount++;
            const child = createFakeChild();
            setImmediate(() => {
              if (spawnCount === 1) {
                child.stderr.write('FatalAuthenticationError: Manual authorization is required\n');
                child.emit('close', 41, null);
              } else {
                child.stdout.write(JSON.stringify({ type: 'init', session_id: 's-1' }) + '\n');
                child.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: 'Listo tras renovar' }) + '\n');
                child.stdout.write(JSON.stringify({ type: 'result', status: 'success' }) + '\n');
                child.emit('close', 0, null);
              }
            });
            return child;
          }
        }
      });
    });

    assert.equal(spawnCount, 2);
    assert.equal(refreshCount, 1);
    assert.equal(result.success, true);
    assert.equal(result.text, 'Listo tras renovar');
  } finally {
    if (prevApiKey !== undefined) process.env.GEMINI_API_KEY = prevApiKey;
  }
});

test('executeGeminiTask no entra en bucle si el reintento también falla por auth', async () => {
  const prevApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    let spawnCount = 0;
    let refreshCount = 0;
    const errResult = await new Promise((resolve) => {
      executeGeminiTask({
        prompt: 'hola',
        owner: 'test-gemini-retry-limit',
        onEvent: () => {},
        onDone: () => resolve({ unexpectedDone: true }),
        onError: (err) => resolve(err),
        _deps: {
          getGeminiBinary: () => 'gemini',
          getGeminiAuthState: () => ({ hasCredentials: true, expired: false, needsReauth: false }),
          refreshGeminiOAuthToken: async () => {
            refreshCount++;
            return { ok: true, refreshed: true };
          },
          spawn: () => {
            spawnCount++;
            const child = createFakeChild();
            setImmediate(() => {
              child.stderr.write('OAuth error: invalid_grant\n');
              child.emit('close', 41, null);
            });
            return child;
          }
        }
      });
    });

    assert.equal(spawnCount, 2);
    assert.equal(refreshCount, 1);
    assert.equal(errResult.success, false);
    assert.match(errResult.message, /Cambiar cuenta de Gemini/);
  } finally {
    if (prevApiKey !== undefined) process.env.GEMINI_API_KEY = prevApiKey;
  }
});

test('executeGeminiTask no reintenta si ya emitió trabajo antes del fallo de auth y respeta mensajes de error transitorio', async () => {
  const prevApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    let spawnCount = 0;
    let refreshCount = 0;
    const errAfterOutput = await new Promise((resolve) => {
      executeGeminiTask({
        prompt: 'hola',
        owner: 'test-gemini-no-retry-after-work',
        onEvent: () => {},
        onDone: () => resolve({ unexpectedDone: true }),
        onError: (err) => resolve(err),
        _deps: {
          getGeminiBinary: () => 'gemini',
          getGeminiAuthState: () => ({ hasCredentials: true, expired: false, needsReauth: false }),
          refreshGeminiOAuthToken: async () => {
            refreshCount++;
            return { ok: true, refreshed: true };
          },
          spawn: () => {
            spawnCount++;
            const child = createFakeChild();
            setImmediate(() => {
              child.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: 'Trabajo parcial' }) + '\n');
              child.stderr.write('OAuth error: invalid_grant\n');
              child.emit('close', 41, null);
            });
            return child;
          }
        }
      });
    });

    assert.equal(spawnCount, 1);
    assert.equal(refreshCount, 0);
    assert.equal(errAfterOutput.success, false);

    // Fallo transitorio al refrescar: no dice «Cambiar cuenta de Gemini»
    let transientSpawn = 0;
    const transientErr = await new Promise((resolve) => {
      executeGeminiTask({
        prompt: 'hola',
        owner: 'test-gemini-transient-refresh',
        authWaitMs: 0,
        onEvent: () => {},
        onDone: () => resolve({ unexpectedDone: true }),
        onError: (err) => resolve(err),
        _deps: {
          getGeminiBinary: () => 'gemini',
          getGeminiAuthState: () => ({ hasCredentials: true, expired: false, needsReauth: false }),
          refreshGeminiOAuthToken: async () => ({
            ok: false,
            refreshed: false,
            reauthRequired: false,
            reason: 'transient_error',
            message: 'Error temporal al renovar la sesión de Gemini (HTTP 503). Se reintentará automáticamente.'
          }),
          spawn: () => {
            transientSpawn++;
            const child = createFakeChild();
            setImmediate(() => {
              child.stderr.write('UNAUTHENTICATED\n');
              child.emit('close', 1, null);
            });
            return child;
          }
        }
      });
    });

    assert.equal(transientSpawn, 1);
    assert.equal(transientErr.success, false);
    assert.match(transientErr.message, /Error temporal/i);
    assert.doesNotMatch(transientErr.message, /Cambiar cuenta de Gemini/i);
  } finally {
    if (prevApiKey !== undefined) process.env.GEMINI_API_KEY = prevApiKey;
  }
});

test('executeGeminiTask espera un fallo pasajero y sigue sola cuando se renueva la sesión', async () => {
  const prevApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    let refreshCount = 0;
    const result = await new Promise((resolve, reject) => {
      executeGeminiTask({
        prompt: 'hola',
        owner: 'test-gemini-wait',
        authWaitMs: 5000,
        authRetryMs: 5,
        onEvent: () => {},
        onDone: resolve,
        onError: (err) => reject(new Error(err.message)),
        _deps: {
          getGeminiBinary: () => 'gemini',
          getGeminiAuthState: () => ({ hasCredentials: true, expired: true, needsReauth: false }),
          refreshGeminiOAuthToken: async () => (++refreshCount < 3 ? { ok: false, reason: 'transient_error' } : { ok: true }),
          spawn: () => {
            const child = createFakeChild();
            setImmediate(() => {
              child.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: 'Listo' }) + '\n');
              child.emit('close', 0, null);
            });
            return child;
          }
        }
      });
    });
    assert.equal(refreshCount, 3);
    assert.equal(result.text, 'Listo');
  } finally {
    if (prevApiKey !== undefined) process.env.GEMINI_API_KEY = prevApiKey;
  }
});
