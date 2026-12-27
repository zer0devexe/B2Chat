import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withPython } from '../server/pythonShim.js';

test('ofrece «python» solo cuando el sistema únicamente tiene python3', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bluechat-python-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const shim = path.join(root, 'shim');
  fs.mkdirSync(bin);
  assert.equal(withPython({ PATH: bin }, shim).PATH, bin, 'sin python3 no hay nada que enlazar');

  fs.writeFileSync(path.join(bin, 'python3'), '', { mode: 0o755 });
  assert.equal(withPython({ PATH: bin }, shim).PATH, `${bin}:${shim}`);
  assert.equal(fs.readlinkSync(path.join(shim, 'python')), path.join(bin, 'python3'));
  assert.equal(withPython({ PATH: bin }, shim).PATH, `${bin}:${shim}`, 'se puede repetir');

  fs.writeFileSync(path.join(bin, 'python'), '', { mode: 0o755 });
  assert.equal(withPython({ PATH: bin }, shim).PATH, bin, 'si ya existe no se toca');
});
