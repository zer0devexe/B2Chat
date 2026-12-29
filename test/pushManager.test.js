import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';

test('cada aviso lleva el VPS en el que se activó y descarta valores raros', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2chat-push-'));
  process.env.BLUECHAT_DATA_DIR = dir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = {};
  t.mock.method(webpush, 'sendNotification', async (sub, body) => { sent[sub.endpoint] = JSON.parse(body); });
  const { addSubscription, notifyUser } = await import('../server/pushManager.js');

  const keys = { p256dh: 'x', auth: 'y' };
  addSubscription('ana', { endpoint: 'dos', keys }, '2');
  addSubscription('ana', { endpoint: 'tres', keys }, '3');
  addSubscription('ana', { endpoint: 'antigua', keys });
  addSubscription('ana', { endpoint: 'rara', keys }, '//otro.sitio');
  await notifyUser('ana', { title: 'Listo', sessionId: 's1' });

  assert.deepEqual(sent.dos, { title: 'Listo', sessionId: 's1', vps: '2' });
  assert.equal(sent.tres.vps, '3');
  assert.equal('vps' in sent.antigua, false);
  assert.equal('vps' in sent.rara, false);
});
