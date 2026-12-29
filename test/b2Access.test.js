import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scryptSync } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { serveB2Access } from '../server/b2Access.js';

test('B2 aliases preserve ownership and limit access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'b2-fixture-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  Object.assign(process.env, { BLUECHAT_DATA_DIR: dir, BLUECHAT_USER: 'owner', BLUECHAT_PASSWORD: 'fixture-owner-only', B2_SHARED_ACCOUNTS: '1' });
  delete process.env.B2_VERIFY_DIR;
  delete process.env.BLUECHAT_AUTH_MIRROR_OF;
  const password = {salt:'fixture',hash:scryptSync('fixture-member-only','fixture',64).toString('hex')};
  writeFileSync(join(dir,'users.json'), JSON.stringify({betita:{password},test:{password}}));
  const auth = await import('../server/auth.js');
  assert.equal(auth.login('blue','fixture-owner-only').username,'owner');
  assert.equal(auth.login('beta','fixture-member-only').username,'betita');
  assert.equal(auth.login('test','fixture-member-only').success,false);
  assert.equal(auth.login('owner','fixture-owner-only').success,false);
  assert.equal(auth.login('beta','fixture-owner-only').success,false);
  assert.equal(auth.listUsers().length,2);
  assert.throws(() => auth.createUser({username:'extra'}));
  const server = serveB2Access(dir,(name,pass)=>name==='beta' && pass==='fixture-member-only');
  t.after(() => server.close());
  await once(server,'listening');
  const verify = username => new Promise((resolve,reject) => {
    const req=request({ socketPath:join(dir,'verify.sock'),method:'POST',path:'/verify',agent:false },res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);
    req.end(JSON.stringify({username,password:'fixture-member-only'}));
  });
  assert.equal(await verify('beta'),204);
  assert.equal(await verify('other'),401);
});
