import test from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_URL, vpsFromCookie, tokenKeyFor, vpsPath } from '../public/js/servers.js';

test('la cookie decide el VPS y, sin ella o con un valor raro, se usa el principal', () => {
  assert.equal(vpsFromCookie(''), '1');
  assert.equal(vpsFromCookie('otra=2; bluechat_vps=2'), '2');
  assert.equal(vpsFromCookie('bluechat_vps=1; x=2'), '1');
  assert.equal(vpsFromCookie('bluechat_vps=3'), '3');
  assert.equal(vpsFromCookie('bluechat_vps=9'), '1');
  assert.equal(vpsFromCookie('no_bluechat_vps=2'), '1');
});

test('cada VPS guarda su propia sesión y el principal conserva la clave de siempre', () => {
  assert.equal(tokenKeyFor('1'), 'bluechat_token');
  assert.equal(tokenKeyFor('2'), 'bluechat_token_vps2');
  assert.equal(tokenKeyFor('3'), 'bluechat_token_vps3');
});

test('la dirección de un VPS conserva la conversación que hay que abrir', () => {
  assert.equal(vpsPath('2'), '/vps/2');
  assert.equal(vpsPath('2', 'a&b'), '/vps/2?session=a%26b');
});

test('cerrar sesión llega al VPS de la pestaña y luego se respeta el elegido en otra', async (t) => {
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  globalThis.location = { origin: PUBLIC_URL };
  globalThis.document = { cookie: 'bluechat_vps=1' };
  const tab = await import('../public/js/servers.js?pestaña');
  document.cookie = 'bluechat_vps=2';
  assert.equal(tab.serverChanged(), true);

  let during;
  await assert.rejects(tab.onLoadedServer(async () => {
    during = vpsFromCookie(document.cookie);
    throw new Error('sin red');
  }));
  assert.equal(during, '1');
  assert.equal(vpsFromCookie(document.cookie), '2');
});
