import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Como el CLI real: «auth status» dice que hay sesión pero no renueva; «-p /usage» sí. Si Anthropic rechaza el
// refresh token, el CLI vacía los tokens del archivo. `mode` (archivo) elige el comportamiento.
const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const file = path.join(dir, '.credentials.json');
const args = process.argv.slice(2);
const mode = fs.existsSync(path.join(dir, 'mode')) ? fs.readFileSync(path.join(dir, 'mode'), 'utf8') : 'ok';
fs.appendFileSync(path.join(dir, 'trace'), args.join(' ') + '\\n');
const save = (oauth) => fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: oauth }));
const out = (event) => console.log(JSON.stringify(event));
if (args[0] === 'auth') {
  out({ loggedIn: true });
} else if (args[1] === '/usage') {
  if (mode === 'revoked') save({ accessToken: '', refreshToken: '', expiresAt: 0 });
  else if (mode === 'offline' || mode === 'offline-once') {
    if (mode === 'offline-once') fs.writeFileSync(path.join(dir, 'mode'), 'ok');
    console.error('connect ECONNREFUSED sk-ant-secreto');
    process.exit(1);
  } else setTimeout(() => save({ accessToken: 'new', refreshToken: 'new', expiresAt: Date.now() + 3600000 }), 100);
} else {
  const { accessToken } = JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth;
  if (accessToken === 'new' && mode !== 'rejected') out({ type: 'result', result: 'hecho', session_id: 's1' });
  else {
    out({ type: 'assistant', error: 'authentication_failed', message: { content: [] } });
    out({ type: 'result', is_error: true, result: 'Failed to authenticate. API Error: 401' });
    process.exit(1);
  }
}
`;

const opts = { skip: process.platform === 'win32' };
const HOUR = 3600000;
let root, config, keeper, runner;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bluechat-claude-auth-'));
  config = path.join(root, 'config');
  const tool = path.join(root, 'data', 'tools', 'claude');
  await fs.mkdir(tool, { recursive: true });
  await fs.mkdir(config);
  await fs.writeFile(path.join(tool, 'claude'), fakeClaude, { mode: 0o755 });
  await fs.writeFile(path.join(tool, 'bluechat-tool.json'), '{"version":"0.0.0"}');
  process.env.BLUECHAT_DATA_DIR = path.join(root, 'data');
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.MODE = 'Hoster';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  keeper = await import('../server/claudeAuthKeeper.js');
  runner = await import('../server/claudeRunner.js');
});
after(() => fs.rm(root, { recursive: true, force: true }));

const mode = (value) => fs.writeFile(path.join(config, 'mode'), value);
const login = (accessToken, expiresIn, extra = {}) => fs.writeFile(path.join(config, '.credentials.json'), JSON.stringify({
  claudeAiOauth: { accessToken, refreshToken: accessToken, expiresAt: Date.now() + expiresIn, ...extra }
}));
const calls = async (match = '') => (await fs.readFile(path.join(config, 'trace'), 'utf8').catch(() => ''))
  .split('\n').filter((line) => line && line.includes(match));
const task = (owner, authWaitMs) => new Promise((resolve) => runner.executeTask({
  prompt: 'hola', owner, authWaitMs, workspace: root, onEvent() {},
  onDone: (result) => resolve({ done: result }), onError: (error) => resolve({ error })
}));

beforeEach(async () => {
  if (process.platform === 'win32') return;
  // Estado limpio: una renovación correcta borra avisos y esperas de la prueba anterior
  await mode('ok');
  await login('old', -1000);
  await keeper.renewClaudeLogin('test');
  await fs.rm(path.join(config, 'trace'), { force: true });
});

test('renueva la sesión caducada aunque «auth status» no lo haga', opts, async () => {
  await login('old', -1000);
  const renewed = await keeper.renewClaudeLogin('test');
  assert.equal(renewed.ok, true);
  assert.ok(renewed.expiresAt > Date.now());
  assert.equal(keeper.getClaudeAuthNotice(), null);
  assert.match((await calls())[0], /^-p \/usage --no-session-persistence --strict-mcp-config --settings /);
});

test('la comprobación renueva poco antes de caducar, no mucho antes', opts, async () => {
  await login('old', 10 * 60000);
  await keeper.checkClaudeLogin();
  assert.equal((await calls()).length, 0);
  await login('old', 4 * 60000);
  await keeper.checkClaudeLogin();
  assert.ok(keeper.readHostLoginState().expiresAt > Date.now() + HOUR / 2);
});

test('un fallo pasajero no pide iniciar sesión y se reintenta con espera creciente', opts, async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (line) => warnings.push(line));
  await login('old', -1000);
  await mode('offline');
  assert.deepEqual(await keeper.renewClaudeLogin('test'), { ok: false, permanent: false });
  assert.equal(keeper.getClaudeAuthNotice(), null);
  assert.ok(!warnings.join().includes('sk-ant-secreto'));

  await mode('ok');
  await keeper.checkClaudeLogin(); // aún en espera
  assert.equal((await calls('/usage')).length, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6000 });
  await keeper.checkClaudeLogin();
  assert.equal((await calls('/usage')).length, 2);
  assert.equal(keeper.readHostLoginState().stored, true);
  assert.deepEqual([1, 2, 3, 20].map(keeper.claudeRenewalDelay), [5000, 10000, 20000, 300000]);
});

test('sin el ejecutable de Claude el fallo es pasajero', opts, async (t) => {
  await login('old', -1000);
  const bin = path.join(root, 'data', 'tools', 'claude', 'claude');
  await fs.writeFile(bin, '#!/no/existe\n', { mode: 0o755 });
  t.after(() => fs.writeFile(bin, fakeClaude, { mode: 0o755 }));
  assert.equal((await keeper.renewClaudeLogin('test')).permanent, false);
  assert.equal(keeper.getClaudeAuthNotice(), null);
});

test('un rechazo definitivo avisa y se recupera solo al volver a iniciar sesión', opts, async () => {
  await login('old', -1000);
  await mode('revoked');
  assert.deepEqual(await keeper.renewClaudeLogin('test'), { ok: false, permanent: true });
  assert.equal(keeper.getClaudeAuthNotice()?.code, 'relogin_required');
  assert.equal((await task('ana')).error.message, keeper.CLAUDE_RELOGIN_MESSAGE);
  assert.equal((await calls()).length, 1); // con la sesión rechazada ya no se lanza el CLI

  await login('new', HOUR);
  await keeper.checkClaudeLogin();
  assert.equal(keeper.getClaudeAuthNotice(), null);
  assert.equal((await task('ana')).done.text, 'hecho');
});

test('avisa si otro proceso del CLI encontró la sesión rechazada o no hay refresh token', opts, async () => {
  await login('', 0, { expiresAt: 0 });
  await keeper.checkClaudeLogin();
  assert.equal(keeper.getClaudeAuthNotice()?.code, 'relogin_required');
  await login('new', HOUR);
  assert.equal(keeper.getClaudeAuthNotice(), null);
  await login('old', -1000, { refreshToken: undefined });
  await keeper.checkClaudeLogin();
  assert.equal(keeper.getClaudeAuthNotice()?.code, 'relogin_required');
});

test('clasifica los mensajes del CLI', () => {
  const kind = keeper.classifyClaudeAuthFailure;
  assert.equal(kind('Failed to authenticate: OAuth token revoked. Log in again.'), 'permanent');
  assert.equal(kind('Failed to authenticate: this login reached its time limit'), 'permanent');
  assert.equal(kind('OAuth session expired and could not be refreshed: ECONNRESET'), 'transient');
  assert.equal(kind('Failed to refresh OAuth token: another Claude Code process is refreshing it'), 'transient');
  assert.equal(kind(''), 'transient');
});

test('las tareas con el token caducado esperan a una única renovación', opts, async () => {
  await login('old', -1000);
  const results = await Promise.all([task('ana'), task('luis')]);
  assert.deepEqual(results.map((r) => r.done?.text), ['hecho', 'hecho']);
  assert.equal((await calls('/usage')).length, 1);
  assert.equal((await calls('stream-json')).length, 2);
});

test('una tarea rechazada con el token vigente renueva y se reintenta sola', opts, async () => {
  await login('old', HOUR);
  assert.equal((await task('ana')).done?.text, 'hecho');
  assert.equal((await calls('stream-json')).length, 2);
});

test('si la tarea vuelve a ser rechazada avisa, y una que acaba bien quita el aviso', opts, async () => {
  await mode('rejected');
  assert.equal((await task('ana')).error.authExpired, true);
  assert.equal(keeper.getClaudeAuthNotice()?.code, 'relogin_required');
  await login('new', HOUR);
  await mode('ok');
  assert.equal((await task('ana')).done?.text, 'hecho');
  assert.equal(keeper.getClaudeAuthNotice(), null);
});

test('una tarea insiste ante un corte breve y, si sigue, da un mensaje temporal', opts, async () => {
  await login('old', -1000);
  await mode('offline-once');
  assert.equal((await task('ana')).done?.text, 'hecho');

  await login('old', -1000);
  await mode('offline');
  const { error } = await task('ana', 1000);
  assert.equal(error.message, keeper.CLAUDE_TEMPORARY_AUTH_MESSAGE);
  assert.equal(error.authTemporary, true);
  assert.equal(keeper.getClaudeAuthNotice(), null);
  assert.equal(runner.isTaskActive('ana'), false);
});

test('una tarea sigue sola cuando vuelve la conexión tras varios intentos', opts, async () => {
  await login('old', -1000);
  await mode('offline');
  const running = task('ana');
  while ((await calls('/usage')).length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
  await mode('ok');
  assert.equal((await running).done?.text, 'hecho');
  assert.equal(keeper.getClaudeAuthNotice(), null);
});

test('cancelar mientras se renueva no lanza la tarea', opts, async () => {
  await login('old', -1000);
  const running = task('ana');
  assert.equal(runner.cancelActiveTask('ana').canceled, true);
  assert.equal((await running).error.message, 'Tarea cancelada.');
  assert.equal((await calls('stream-json')).length, 0);
});
