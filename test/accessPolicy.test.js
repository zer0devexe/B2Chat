import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathAllowed, toolPathViolation } from '../server/accessPolicy.js';

test('un enlace simbólico no saca a un usuario de su carpeta', { skip: process.platform === 'win32' }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bluechat-acceso-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'betita');
  const outside = path.join(base, 'privado');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(outside);
  const user = { role: 'user', roots: [root] };
  const allowed = (...parts) => isPathAllowed(user, path.join(root, ...parts));

  assert.equal(allowed(), true);
  assert.equal(allowed('docs'), true);
  assert.equal(allowed('docs', 'nuevo', 'archivo.pdf'), true, 'un archivo por crear');
  assert.equal(allowed('..', 'privado'), false);

  fs.symlinkSync(outside, path.join(root, 'fuera'));
  fs.symlinkSync(path.join(outside, 'aun-no-existe'), path.join(root, 'roto'));
  fs.symlinkSync(path.join(root, 'bucle'), path.join(root, 'bucle'));
  fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'dentro'));
  assert.equal(allowed('fuera'), false);
  assert.equal(allowed('fuera', 'nuevo.txt'), false);
  assert.equal(allowed('roto'), false);
  assert.equal(allowed('bucle'), false);
  assert.equal(allowed('dentro', 'a.txt'), true, 'los enlaces internos siguen valiendo');
  assert.match(toolPathViolation(user, 'Read', { file_path: 'fuera/x' }, root), /fuera de las carpetas/);

  // La propia carpeta del usuario puede ser un enlace puesto por el administrador
  const alias = path.join(base, 'alias');
  fs.symlinkSync(root, alias);
  assert.equal(isPathAllowed({ role: 'user', roots: [alias] }, path.join(alias, 'docs')), true);
  assert.equal(isPathAllowed({ role: 'admin' }, outside), true);
});
