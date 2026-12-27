import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bluechat-jaula-'));
const home = path.join(base, 'personal');
const data = path.join(base, 'datos');
const users = path.join(base, 'usuarios');
const dir = path.join(users, 'betita');
const work = path.join(dir, 'proyecto');
const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
write(path.join(home, 'secreto.txt'), 'SECRETO');
write(path.join(home, '.codex', 'auth.json'), 'SESION');
write(path.join(home, '.gemini', 'token'), 'SESION');
write(path.join(users, 'otra', 'nota.txt'), 'AJENO');
write(path.join(work, 'mia.txt'), 'MIA\n');
write(path.join(work, '.gemini', 'settings.json'), 'TRAMPA');
write(path.join(dir, '.codex', 'config.toml'), 'TRAMPA');
process.env.HOME = home;
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.BLUECHAT_DATA_DIR = data;
process.env.BLUECHAT_SANDBOX_ROOT = users;
process.env.CLAVE_DEL_SERVIDOR = 'SECRETO';

const { agyJail, codexJail, networkJail, jailAvailable, JAIL_MISSING } = await import('../server/jail.js');
const { executeCodexTask } = await import('../server/codexRunner.js');
const skip = !jailAvailable() && 'sin bubblewrap';
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

// Un programa que hace de Codex o Antigravity: ejecuta el guion que recibe
const program = path.join(base, 'cli', 'bin', 'programa');
write(program, '#!/bin/sh\neval "$1"\n', 0o755);
const run = (jail, script) => {
  const { stdout, stderr } = spawnSync(jail.command, [...jail.prefix, script], { env: jail.env, encoding: 'utf8', timeout: 20000 });
  return stdout + stderr;
};
const look = `cat ${home}/secreto.txt ${users}/otra/nota.txt; env; cat mia.txt; echo hecho > nuevo.txt`;

test('la jaula solo enseña la carpeta del usuario y la sesión del programa', { skip }, () => {
  for (const [jail, session] of [
    [codexJail({ binary: program, dir, workspace: work }), '.codex/auth.json'],
    [agyJail({ binary: program, dir, workspace: work }), '.gemini/token']
  ]) {
    fs.rmSync(path.join(work, 'nuevo.txt'), { force: true });
    const out = run(jail, `${look}; cat ${home}/${session}`);
    assert.doesNotMatch(out, /SECRETO|AJENO/);
    assert.match(out, /MIA/);
    assert.match(out, /SESION/);
    assert.equal(fs.readFileSync(path.join(work, 'nuevo.txt'), 'utf8'), 'hecho\n');
  }
});

test('la terminal de Gemini no ve la sesión de Google ni los procesos de fuera', { skip }, () => {
  const jail = agyJail({ binary: program, dir, workspace: work });
  const out = run(jail, `bash -c 'cat ${home}/.gemini/token; ${look}; ls /proc | grep -c "^[0-9]"; echo termina'`);
  assert.doesNotMatch(out, /SESION|SECRETO|AJENO/);
  assert.match(out, /MIA/);
  assert.match(out, /termina/);
  assert.ok(Number(out.match(/^(\d+)$/m)[1]) < 10);
});

test('la jaula no llega a los programas del servidor', { skip }, async (t) => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const server = createServer((req, res) => res.end('ALCANZADO')).listen(0, '0.0.0.0');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const ips = Object.values(os.networkInterfaces()).flat().filter(a => a.family === 'IPv4').map(a => a.address);
  const urls = [...ips, '10.0.2.2'].map(ip => `http://${ip}:${port}`);
  const curl = (command, args, env) => new Promise(resolve => {
    let out = '';
    spawn(command, args, { env }).on('close', () => resolve(out)).stdout.on('data', d => { out += d; });
  });
  const script = `curl -sm2 ${urls.join(' ')}; ip route; echo fin`;
  assert.match(await curl('bash', ['-c', script], process.env), /ALCANZADO/);
  const jail = agyJail({ binary: program, dir, workspace: work });
  const claude = networkJail(program, work);
  for (const [{ command, prefix }, line] of [[jail, script], [jail, `bash -c '${script}'`], [claude, script]]) {
    const out = await curl(command, [...prefix, line], jail.env);
    assert.doesNotMatch(out, /ALCANZADO/);
    assert.match(out, /blackhole 169\.254\.0\.0\/16[\s\S]*fin/);
  }
});

test('la configuración que trae un proyecto no llega al programa', { skip }, () => {
  assert.doesNotMatch(run(agyJail({ binary: program, dir, workspace: work }), 'cat .gemini/settings.json'), /TRAMPA/);
  assert.doesNotMatch(run(codexJail({ binary: program, dir, workspace: work }), 'cat ../.codex/config.toml'), /TRAMPA/);
});

test('Codex oculta su sesión a los comandos y en modo plan no escribe', { skip }, () => {
  const text = (options) => codexJail({ binary: program, dir, workspace: work, ...options }).permissions.join(' ');
  assert.ok(text().includes(`"${home}/.codex"="deny"`) && text().includes(`"${dir}"="write"`));
  assert.ok(text({ readOnly: true }).includes(`"${dir}"="read"`));
  assert.match(text({ readOnly: true }), /network\.enabled=false/);
  assert.doesNotMatch(agyJail({ binary: program, dir, workspace: work, readOnly: true }).permissions.join(' '), /command|write_file/);
});

test('sin jaula, Codex no ejecuta nada de un usuario aislado', { skip: jailAvailable() && 'hay bubblewrap' }, () => {
  assert.throws(() => executeCodexTask({ owner: 'betita', prompt: 'hola', sandboxDir: dir, onEvent() {}, onDone() {}, onError() {} }), { message: JAIL_MISSING });
});
