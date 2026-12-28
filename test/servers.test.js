import test from 'node:test';
import assert from 'node:assert/strict';
import { vpsFromCookie, tokenKeyFor } from '../public/js/servers.js';

test('la cookie decide el VPS y, sin ella o con un valor raro, se usa el principal', () => {
  assert.equal(vpsFromCookie(''), '1');
  assert.equal(vpsFromCookie('otra=2; bluechat_vps=2'), '2');
  assert.equal(vpsFromCookie('bluechat_vps=1; x=2'), '1');
  assert.equal(vpsFromCookie('bluechat_vps=9'), '1');
  assert.equal(vpsFromCookie('no_bluechat_vps=2'), '1');
});

test('cada VPS guarda su propia sesión y el principal conserva la clave de siempre', () => {
  assert.equal(tokenKeyFor('1'), 'bluechat_token');
  assert.equal(tokenKeyFor('2'), 'bluechat_token_vps2');
});
