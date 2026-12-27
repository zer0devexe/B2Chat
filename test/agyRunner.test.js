import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { executeAgyTask, isAgyAuthError, probeAgyAuth } from '../server/agyRunner.js';
import { cancelActiveTask } from '../server/claudeRunner.js';

function createFakeChild() {
  const child = new EventEmitter();
  child.pid = 999998;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  return child;
}

test('isAgyAuthError detecta errores de autenticación y evita falsos positivos con red o proxy', () => {
  assert.equal(isAgyAuthError({ stderr: 'Authentication required' }), true);
  assert.equal(isAgyAuthError({ failure: 'UNAUTHENTICATED: token expired' }), true);
  assert.equal(isAgyAuthError({ stderr: 'OAuth error: invalid_grant' }), true);
  assert.equal(isAgyAuthError({ stderr: 'Please run agy login to continue' }), true);
  assert.equal(isAgyAuthError({ stderr: 'HTTP 401 unauthorized credential' }), true);
  assert.equal(isAgyAuthError({ stderr: '407 Proxy Authentication Required' }), false);
  assert.equal(isAgyAuthError({ stderr: 'Failed to authenticate: 503 Service Unavailable' }), false);
  assert.equal(isAgyAuthError({ stderr: 'Failed to authenticate: ECONNREFUSED' }), false);
  assert.equal(isAgyAuthError({ stderr: 'ENOENT: file not found' }), false);
});

test('probeAgyAuth distingue sesión válida, autenticación requerida y resultado inconcluyente', async () => {
  const runProbeWith = (sessionListResponse) => probeAgyAuth('agy', {
    timeoutMs: 500,
    spawnFn: () => {
      const child = createFakeChild();
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\n');
          } else if (msg.id === 2) {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, ...sessionListResponse }) + '\n');
          }
        }
      });
      return child;
    }
  });

  assert.equal(await runProbeWith({ result: { sessions: [] } }), true);
  assert.equal(await runProbeWith({ error: { code: -32000, message: 'Authentication required' } }), false);
  assert.equal(await runProbeWith({ error: { code: -32603, message: 'Internal error' } }), null);
});

test('executeAgyTask comprueba/refresca la sesión y reintenta una vez si falla por auth antes de emitir trabajo', async () => {
  let spawnCount = 0;
  let probeCount = 0;
  const result = await new Promise((resolve, reject) => {
    executeAgyTask({
      prompt: 'hola',
      owner: 'test-agy-retry-ok',
      onEvent: () => {},
      onDone: (res) => resolve(res),
      onError: (err) => reject(new Error(err.message)),
      _deps: {
        getAgyBinary: () => 'agy',
        probeAgyAuth: async () => {
          probeCount++;
          return true;
        },
        spawn: () => {
          spawnCount++;
          const child = createFakeChild();
          setImmediate(() => {
            if (spawnCount === 1) {
              child.stderr.write('Authentication required\n');
              child.emit('close', 1, null);
            } else {
              child.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-1' }) + '\n');
              child.stdout.write(JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', text_delta: 'Recuperado con agy' }
              }) + '\n');
              child.stdout.write(JSON.stringify({
                event: 'result',
                result: { status: 'SUCCESS', response: 'Recuperado con agy' }
              }) + '\n');
              child.emit('close', 0, null);
            }
          });
          return child;
        }
      }
    });
  });

  assert.equal(spawnCount, 2);
  assert.equal(probeCount, 1);
  assert.equal(result.success, true);
  assert.equal(result.text, 'Recuperado con agy');
  assert.equal(result.sessionId, 'conv-1');
});

test('executeAgyTask no reintenta si probeAgyAuth devuelve false ni entra en bucle si el reintento vuelve a fallar', async () => {
  // Caso 1: probeAgyAuth confirma false -> no lanza segundo intento
  let spawn1 = 0;
  let probe1 = 0;
  const errNoSession = await new Promise((resolve) => {
    executeAgyTask({
      prompt: 'hola',
      owner: 'test-agy-probe-false',
      onEvent: () => {},
      onDone: () => resolve({ unexpectedDone: true }),
      onError: (err) => resolve(err),
      _deps: {
        getAgyBinary: () => 'agy',
        probeAgyAuth: async () => {
          probe1++;
          return false;
        },
        spawn: () => {
          spawn1++;
          const child = createFakeChild();
          setImmediate(() => {
            child.stderr.write('Authentication required\n');
            child.emit('close', 1, null);
          });
          return child;
        }
      }
    });
  });

  assert.equal(spawn1, 1);
  assert.equal(probe1, 1);
  assert.equal(errNoSession.success, false);
  assert.match(errNoSession.message, /agy acp --login/);

  // Caso 2: probeAgyAuth devuelve true pero el reintento también falla por auth -> máximo 2 spawns, 1 probe
  let spawn2 = 0;
  let probe2 = 0;
  const errSecondAuth = await new Promise((resolve) => {
    executeAgyTask({
      prompt: 'hola',
      owner: 'test-agy-retry-limit',
      onEvent: () => {},
      onDone: () => resolve({ unexpectedDone: true }),
      onError: (err) => resolve(err),
      _deps: {
        getAgyBinary: () => 'agy',
        probeAgyAuth: async () => {
          probe2++;
          return true;
        },
        spawn: () => {
          spawn2++;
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

  assert.equal(spawn2, 2);
  assert.equal(probe2, 1);
  assert.equal(errSecondAuth.success, false);
  assert.match(errSecondAuth.message, /agy acp --login/);
});

test('executeAgyTask no reintenta si ya emitió trabajo antes del error de auth y respeta cancelación durante probe', async () => {
  // 1. Ya emitió texto -> sin probe ni reintento
  let spawnCount = 0;
  let probeCount = 0;
  const errAfterWork = await new Promise((resolve) => {
    executeAgyTask({
      prompt: 'hola',
      owner: 'test-agy-after-work',
      onEvent: () => {},
      onDone: () => resolve({ unexpectedDone: true }),
      onError: (err) => resolve(err),
      _deps: {
        getAgyBinary: () => 'agy',
        probeAgyAuth: async () => {
          probeCount++;
          return true;
        },
        spawn: () => {
          spawnCount++;
          const child = createFakeChild();
          setImmediate(() => {
            child.stdout.write(JSON.stringify({
              event: 'step_update',
              step_update: { step_type: 'agent_response', text_delta: 'Parte 1' }
            }) + '\n');
            child.stderr.write('Authentication required\n');
            child.emit('close', 1, null);
          });
          return child;
        }
      }
    });
  });

  assert.equal(spawnCount, 1);
  assert.equal(probeCount, 0);
  assert.equal(errAfterWork.success, false);

  // 2. Cancelación mientras probeAgyAuth está en curso -> no lanza intento 2 ni llama onError
  let spawnCancel = 0;
  let resolveProbe;
  let errorCalled = false;
  let doneCalled = false;
  executeAgyTask({
    prompt: 'hola',
    owner: 'test-agy-cancel-probe',
    onEvent: () => {},
    onDone: () => { doneCalled = true; },
    onError: () => { errorCalled = true; },
    _deps: {
      getAgyBinary: () => 'agy',
      probeAgyAuth: () => new Promise((resolve) => { resolveProbe = resolve; }),
      spawn: () => {
        spawnCancel++;
        const child = createFakeChild();
        setImmediate(() => {
          child.stderr.write('Authentication required\n');
          child.emit('close', 1, null);
        });
        return child;
      }
    }
  });

  await new Promise((r) => setTimeout(r, 20));
  const cancelRes = cancelActiveTask('test-agy-cancel-probe');
  assert.equal(cancelRes.canceled, true);
  resolveProbe(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCancel, 1);
  assert.equal(doneCalled, false);
  assert.equal(errorCalled, false);
});

test('executeAgyTask insiste si la comprobación no contesta y no pide iniciar sesión sin saberlo', async () => {
  const run = (answers, authWaitMs) => {
    let probes = 0;
    let spawns = 0;
    return new Promise((resolve) => executeAgyTask({
      prompt: 'hola',
      owner: 'test-agy-wait',
      authWaitMs,
      authRetryMs: 5,
      onEvent: () => {},
      onDone: (done) => resolve({ done, probes }),
      onError: (error) => resolve({ error, probes }),
      _deps: {
        getAgyBinary: () => 'agy',
        probeAgyAuth: async () => answers[probes++] ?? null,
        spawn: () => {
          const child = createFakeChild();
          const first = ++spawns === 1;
          setImmediate(() => {
            if (first) child.stderr.write('Authentication required\n');
            child.emit('close', first ? 1 : 0, null);
          });
          return child;
        }
      }
    }));
  };
  const recovered = await run([null, null, true], 5000);
  assert.equal(recovered.done?.success, true);
  assert.equal(recovered.probes, 3);

  const { error } = await run([], 0);
  assert.match(error.message, /problema temporal/);
  assert.doesNotMatch(error.message, /--login/);
});

test('las imágenes que genera Antigravity se copian a la carpeta de trabajo y se ven en el chat', { skip: process.platform === 'win32' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bluechat-agy-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const workspace = path.join(home, 'trabajo');
  const brain = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-img');
  fs.mkdirSync(workspace);
  fs.mkdirSync(brain, { recursive: true });
  const image = path.join(brain, 'gato_123.jpg');
  const deltas = [];
  const result = await new Promise((resolve, reject) => executeAgyTask({
    prompt: 'dibuja un gato', owner: 'test-agy-img', workspace,
    onEvent: (e) => { if (e.type === 'text_delta') deltas.push(e.text); },
    onDone: resolve, onError: (e) => reject(new Error(e.message)),
    _deps: {
      getAgyBinary: () => 'agy',
      spawn: () => {
        const child = createFakeChild();
        setImmediate(() => {
          fs.writeFileSync(image, 'jpg');
          // El enlace llega partido en varios trozos
          for (const text of ['Aquí está: [ga', `to](file://${image.slice(0, 20)}`, `${image.slice(20)}) ¿Te gusta?`]) {
            child.stdout.write(JSON.stringify({ event: 'step_update', conversation_id: 'conv-img', step_update: { step_type: 'agent_response', text_delta: text } }) + '\n');
          }
          child.emit('close', 0, null);
        });
        return child;
      }
    }
  }));
  const [copy] = fs.readdirSync(workspace);
  assert.match(copy, /^imagen-.*\.jpg$/);
  assert.equal(result.text, `Aquí está: [gato](${copy}) ¿Te gusta?\n\n![Imagen generada](${copy})`);
  assert.equal(deltas.join(''), result.text);
});

test('un usuario aislado usa Gemini sin terminal y con un aviso que se entiende', async () => {
  const run = (restricted) => new Promise((resolve) => {
    let args;
    executeAgyTask({
      prompt: 'haz un PDF', owner: 'test-agy-aislado', permissionMode: 'auto', restricted,
      onEvent: () => {}, onError: resolve, onDone: ({ text }) => resolve({ text, args }),
      _deps: {
        getAgyBinary: () => 'agy',
        spawn: (_bin, list) => {
          args = list;
          const child = createFakeChild();
          setImmediate(() => {
            child.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', denied_actions: [{ display_name: 'Bash' }] } }) + '\n');
            child.emit('close', 0, null);
          });
          return child;
        }
      }
    });
  });
  const isolated = await run(true);
  assert.ok(!isolated.args.includes('--dangerously-skip-permissions'));
  assert.equal(isolated.args[isolated.args.indexOf('--mode') + 1], 'accept-edits');
  assert.match(isolated.args[1], /No puedes usar la terminal[\s\S]*haz un PDF$/);
  assert.match(isolated.text, /Claude o ChatGPT/);
  assert.doesNotMatch(isolated.text, /Bash/);

  const admin = await run(false);
  assert.ok(admin.args.includes('--dangerously-skip-permissions'));
  assert.equal(admin.args[1], 'haz un PDF');
  assert.match(admin.text, /Bash/);
});
