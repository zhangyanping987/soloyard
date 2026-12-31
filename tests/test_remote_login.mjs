import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cancelCliLogin, finishCliLogin, getCliLoginStatus, loginCallback, startCliLogin } from '../worker/lib/cli-auth.mjs';
import { removeTempDir } from '../worker/lib/platform.mjs';

const until = async fn => { for (let i = 0; i < 200; i += 1) { if (fn()) return true; await new Promise(r => { setTimeout(r, 25); }); } return false; };

test('a login that waits on its own computer can be finished from a browser on another one', async () => {
  const cli = `const s=require('http').createServer((q,r)=>{const ok=q.url==='/callback?code=c1&state=s1';r.statusCode=ok?200:400;r.end();if(ok)setTimeout(()=>process.exit(0),20)});
s.listen(0,'127.0.0.1',()=>console.log('visit https://example.com/authorize?redirect_uri='+encodeURIComponent('http://127.0.0.1:'+s.address().port+'/callback')+'&state=s1'))`;
  try {
    await startCliLogin({ name: 'x', bin: process.execPath, loginArgs: ['-e', cli] });
    const st = getCliLoginStatus();
    assert.equal(st.needsCallback, true);
    const back = loginCallback(st.urls).href;
    await assert.rejects(finishCliLogin('随便写的'), /完整的网址/);
    await assert.rejects(finishCliLogin('http://127.0.0.1:1/callback?code=c1'), /开头的那个地址/);
    await assert.rejects(finishCliLogin(back.replace('/callback', '/other?code=c1')), /开头的那个地址/);
    await assert.rejects(finishCliLogin(`${back}?code=bad`), /没收下/);
    assert.deepEqual(await finishCliLogin(`${back}?code=c1&state=s1`), { ok: true });
    assert.ok(await until(() => getCliLoginStatus().state === 'success'));
    await assert.rejects(finishCliLogin(`${back}?code=c1&state=s1`), /重新点/);
  } finally { cancelCliLogin(); }
});

test('only a waiting address on the same computer counts', () => {
  assert.equal(loginCallback(['https://github.com/login/device']), null);
  assert.equal(loginCallback(['https://a.com/?redirect_uri=http%3A%2F%2F192.168.1.1%3A80%2Fx']), null);
  assert.equal(loginCallback(['https://a.com/?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth']).port, '1455');
});

test('a temp folder still in use is tried again later instead of losing the result', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rm-'));
  let tries = 0;
  const rm = (...a) => { tries += 1; if (tries === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); fs.rmSync(...a); };
  removeTempDir(d, { rm, laterMs: 10 });
  assert.ok(await until(() => !fs.existsSync(d)));
  assert.equal(tries, 2);
});
