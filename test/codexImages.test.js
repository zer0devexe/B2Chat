import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Imita a Codex: deja la imagen en generated_images sin emitir ningún evento sobre ella
const fakeCodex = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME;
const send = (message) => console.log(JSON.stringify(message));
fs.writeFileSync(path.join(home, 'args.json'), JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => {
  const mode = fs.readFileSync(path.join(home, 'mode'), 'utf8');
  send({ type: 'thread.started', thread_id: 'hilo-1' });
  const file = path.join(home, 'generated_images', 'hilo-1', 'exec-' + mode + '.png');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (mode !== 'nada') fs.writeFileSync(file, 'png-' + mode);
  const text = mode === 'enlace' ? '[Descargar](sandbox:' + file + ')' : mode === 'mostrada' ? '![Manzana](' + file + ')' : 'Aquí la tienes.';
  send({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } });
  send({ type: 'turn.completed', usage: { output_tokens: 1 } });
});
`;

test('las imágenes generadas por Codex llegan al chat', { skip: process.platform === 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bluechat-codex-images-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'trabajo');
  await fs.mkdir(workspace);
  process.env.BLUECHAT_DATA_DIR = dir;
  process.env.CODEX_HOME = dir;
  const { toolSpecs } = await import('../server/toolsManager.js');
  const codex = toolSpecs().codex;
  if (!codex) return t.skip('Plataforma sin binario de Codex');
  const bin = path.join(dir, 'tools', 'codex', codex.entry);
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.writeFile(path.join(dir, 'tools', 'codex', 'bluechat-tool.json'), '{}');
  await fs.writeFile(bin, `#!${process.execPath}\n${fakeCodex}`, { mode: 0o700 });
  const access = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7200 })).toString('base64url');
  await fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: `f.${access}.f` } }));

  const { executeCodexTask } = await import('../server/codexRunner.js');
  const run = async (mode, options = {}) => {
    await fs.writeFile(path.join(dir, 'mode'), mode);
    let streamed = '';
    const result = await new Promise(resolve => executeCodexTask({
      owner: 'admin', workspace, prompt: 'Haz una imagen',
      onEvent: event => { if (event.type === 'text_delta') streamed += event.text; },
      onDone: resolve, onError: resolve, ...options
    }));
    assert.equal(result.success, true, result.message);
    assert.equal(streamed, result.text);
    return { text: result.text, args: JSON.parse(await fs.readFile(path.join(dir, 'args.json'), 'utf8')) };
  };

  await t.test('solo el administrador usa las aplicaciones conectadas a la cuenta', async () => {
    assert.ok(!(await run('nada')).args.includes('features.apps=false'));
    const { args } = await run('nada', { owner: 'betita', restricted: true });
    assert.equal(args[args.indexOf('features.apps=false') - 1], '-c');
  });

  await t.test('copia la imagen a la carpeta de trabajo y la muestra', async () => {
    const { text } = await run('primera');
    assert.equal(text, 'Aquí la tienes.\n\n![Imagen generada](imagen-exec-primera.png)');
    assert.equal(await fs.readFile(path.join(workspace, 'imagen-exec-primera.png'), 'utf8'), 'png-primera');
  });

  await t.test('al retomar la conversación no repite las anteriores', async () => {
    assert.equal((await run('nada', { sessionId: 'hilo-1' })).text, 'Aquí la tienes.');
  });

  await t.test('sustituye las rutas internas y no duplica la que ya se muestra', async () => {
    const shown = await run('mostrada', { sessionId: 'hilo-1' });
    assert.match(shown.text, /^!\[Manzana\]\(imagen-[\w-]+\.png\)$/);
    const linked = await run('enlace', { sessionId: 'hilo-1' });
    assert.match(linked.text, /^\[Descargar\]\((imagen-[\w-]+\.png)\)\n\n!\[Imagen generada\]\(\1\)$/);
  });

  await t.test('no pisa archivos del usuario', async () => {
    await fs.writeFile(path.join(workspace, 'imagen-exec-ocupada.png'), 'mío');
    await run('ocupada', { sessionId: 'hilo-1' });
    assert.equal(await fs.readFile(path.join(workspace, 'imagen-exec-ocupada.png'), 'utf8'), 'mío');
  });

  await t.test('los adjuntos no dejan carpetas temporales guardadas en la conversación', async () => {
    const { args } = await run('nada', { attachments: [{ name: 'a.txt', data: Buffer.from('hola').toString('base64') }] });
    assert.ok(!args.includes('--add-dir'));
    assert.ok(args.includes('sandbox_workspace_write.writable_roots=[]'));
    await fs.writeFile(path.join(dir, 'config.toml'), '[sandbox_workspace_write]\nwritable_roots = ["/datos"]\n');
    assert.ok(!(await run('nada')).args.includes('sandbox_workspace_write.writable_roots=[]'));
  });
});
