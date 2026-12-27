import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeAuthStatus } from '../server/claudeRunner.js';
import { codexLoginFromStatus } from '../server/providers.js';

test('Codex solo pasa a desconectado cuando el CLI dice que no hay sesión', () => {
  assert.equal(codexLoginFromStatus(null, false), true);
  assert.equal(codexLoginFromStatus({ status: 1, stderr: 'Not logged in\n' }, true), false);
  assert.equal(codexLoginFromStatus({ code: 'ENOENT' }, true), false);
  // Un tiempo agotado o un fallo suelto no desconecta la cuenta
  assert.equal(codexLoginFromStatus({ code: 'ETIMEDOUT', stderr: '' }, true), true);
  assert.equal(codexLoginFromStatus({ status: 1, stderr: 'text file busy' }, true), true);
  assert.equal(codexLoginFromStatus({ code: 'ETIMEDOUT' }, false), false);
});

test('una respuesta incompleta de Claude no cuenta como sesión cerrada', () => {
  assert.equal(parseClaudeAuthStatus('{ "loggedIn": true }').loggedIn, true);
  assert.equal(parseClaudeAuthStatus('aviso\n{ "loggedIn": false }\n').loggedIn, false);
  assert.equal(parseClaudeAuthStatus(''), null);
  assert.equal(parseClaudeAuthStatus('{ "loggedIn": tr'), null);
});
