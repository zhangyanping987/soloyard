import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { createRelayServer } from '../relay/bell-relay.mjs';
import { createRelayStore } from '../relay/store.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { BellSseTrigger } from '../worker/triggers/bell-sse.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

function sign(body, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

function post(port, path, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('bell-relay: HMAC rejection, dedup, SSE replay, ACK, RESYNC_REQUIRED, /healthz & /metrics', async () => {
  const store = await createRelayStore(':memory:');
  const secret = 'test-webhook-secret';
  const relay = await createRelayServer({
    store,
    webhookSecret: secret,
    nodeTokens: { 'node-1': 'tok-1' },
    statusToken: 'stat-tok',
    pingIntervalMs: 60_000,
    retryTickMs: 60_000,
  });
  const addr = await relay.listen(0, '127.0.0.1');
  try {
    // 1. /healthz (Node >= 22.5 uses native node:sqlite; older Node falls back to json-wal)
    let hasNodeSqlite = false;
    try {
      await import('node:sqlite');
      hasNodeSqlite = true;
    } catch { /* fallback expected on Node 18/20 */ }
    const hz = await get(addr.port, '/healthz');
    assert.equal(hz.status, 200);
    assert.equal(JSON.parse(hz.body).store, hasNodeSqlite ? 'sqlite' : 'json-wal');

    // 2. Bad HMAC -> 403
    const badBody = JSON.stringify({ ref: 'refs/heads/dev', after: 'aaa', repository: { full_name: 'org/repo' } });
    const bad = await post(addr.port, '/gh-hook', badBody, { 'X-Hub-Signature-256': 'sha256=deadbeef' });
    assert.equal(bad.status, 403);

    // 3. Valid push -> 202 seq=1
    const ok1 = await post(addr.port, '/gh-hook', badBody, {
      'X-Hub-Signature-256': sign(badBody, secret),
      'X-GitHub-Delivery': 'deliv-1',
    });
    assert.equal(ok1.status, 202);
    assert.equal(ok1.json.seq, 1);

    // Projects on dev and on main share one relay; other branches ring nobody.
    const push = async (ref, after) => {
      const body = JSON.stringify({ ref, after, repository: { full_name: 'org/branches' } });
      return (await post(addr.port, '/gh-hook', body, { 'X-Hub-Signature-256': sign(body, secret), 'X-GitHub-Delivery': `b-${after}` })).json;
    };
    assert.equal((await push('refs/heads/task/1-e1', 'b1')).ignored, true);
    assert.equal((await get(addr.port, '/metrics')).status, 401);

    // 4. Duplicate delivery ID -> 200 duplicate
    const dupDel = await post(addr.port, '/gh-hook', badBody, {
      'X-Hub-Signature-256': sign(badBody, secret),
      'X-GitHub-Delivery': 'deliv-1',
    });
    assert.equal(dupDel.status, 200);
    assert.equal(dupDel.json.duplicate, true);

    // 5. Duplicate (repo, sha) with new delivery ID -> 200 duplicate
    const dupSha = await post(addr.port, '/gh-hook', badBody, {
      'X-Hub-Signature-256': sign(badBody, secret),
      'X-GitHub-Delivery': 'deliv-2',
    });
    assert.equal(dupSha.status, 200);
    assert.equal(dupSha.json.seq, 1);

    // 6. Unauthorized SSE -> 401
    const unauth = await get(addr.port, '/events?node=node-1');
    assert.equal(unauth.status, 401);

    // 7. SSE replay from Last-Event-ID: 0 receives seq=1
    const chunk = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: addr.port,
        path: '/events?node=node-1',
        headers: { Authorization: 'Bearer tok-1', 'Last-Event-ID': '0' },
      }, res => {
        let buf = '';
        res.setEncoding('utf8').on('data', d => {
          buf += d;
          if (buf.includes('event: change')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
    assert.match(chunk, /id: 1/);
    assert.match(chunk, /org\/repo/);

    // 8. POST /ack advances cursor
    const ack = await post(addr.port, '/ack', { node_id: 'node-1', seq: 1 }, { Authorization: 'Bearer tok-1' });
    assert.equal(ack.status, 200);
    assert.equal(ack.json.ackSeq, 1);

    // 9. Overflow backlog (> 50) triggers RESYNC_REQUIRED
    for (let i = 2; i <= 60; i++) {
      const b = JSON.stringify({ repo: 'org/repo', sha: `sha-${i}` });
      await post(addr.port, '/gh-hook', b, { 'X-Hub-Signature-256': sign(b, secret) });
    }
    const resyncChunk = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: addr.port,
        path: '/events?node=node-1',
        headers: { Authorization: 'Bearer tok-1', 'Last-Event-ID': '1' },
      }, res => {
        let buf = '';
        res.setEncoding('utf8').on('data', d => {
          buf += d;
          if (buf.includes('RESYNC_REQUIRED')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
    assert.match(resyncChunk, /RESYNC_REQUIRED/);

    // 10. /metrics Prometheus format
    const m = await get(addr.port, '/metrics', { Authorization: 'Bearer stat-tok' });
    assert.equal(m.status, 200);
    assert.match(m.body, /bell_relay_latest_seq 60/);
    assert.match(m.body, /bell_relay_resyncs_total 1/);
  } finally {
    await relay.close();
  }
});

test('relay fallback pure-JS JsonWalStore works identically', async () => {
  const store = await createRelayStore(':memory:', { forceFallback: true });
  assert.equal(store.kind, 'json-wal');
  const first = store.appendEvent('o/r', 'abc');
  const dup = store.appendEvent('o/r', 'abc');
  assert.equal(first.duplicate, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.event.seq, first.event.seq);
  store.ackNode('n1', first.event.seq);
  assert.equal(store.getCursor('n1').ack_seq, 1);
  store.close();
});

test('BellSseTrigger safetySyncMs fires periodic safety_sync while RELAY_CONNECTED and stops cleanly', async () => {
  const relay = await createRelayServer({
    dbPath: ':memory:',
    webhookSecret: 'sec',
    statusToken: 'st',
    nodeTokens: { n1: 'tok' },
    forceFallback: true,
  });
  const addr = await relay.listen(0, '127.0.0.1');
  const reasons = [];
  const trigger = new BellSseTrigger({
    pc: 'n1',
    url: `http://127.0.0.1:${addr.port}/events`,
    ackUrl: `http://127.0.0.1:${addr.port}/ack`,
    token: 'tok',
    cursorFile: '/tmp/af-bell-safety-nonexistent.json',
    safetySyncMs: 40,
    onResync: evt => reasons.push(evt?.reason),
  });
  try {
    trigger.start();
    await new Promise(r => setTimeout(r, 170));
    assert.ok(reasons.includes('safety_sync'), `expected safety_sync in ${JSON.stringify(reasons)}`);
    const countAtStop = reasons.length;
    trigger.stop();
    await new Promise(r => setTimeout(r, 100));
    assert.equal(reasons.length, countAtStop);
  } finally {
    trigger.stop();
    await relay.close();
  }
});

test('FleetRunner.evaluateRepo merges single-repo results and UiServer.close terminates keep-alive promptly', async () => {
  const runner = new FleetRunner({
    pc: 'test-pc',
    dataDir: '/tmp',
    minFreeDiskGb: 0,
    projects: [
      { repo: 'org/repo-a', roles: [] },
      { repo: 'org/repo-b', roles: [] },
    ],
  }, { dryRun: true });
  runner.tasksCache = [{ id: 1, repo: 'org/repo-b', title: 'B task' }];
  runner.activeClaims = [{ task: 1, repo: 'org/repo-b', expiresAt: '2099-01-01T00:00:00Z' }];
  runner.inspectRepo = async project => ({
    mirrorPath: '/fake',
    source: { pickNext: () => ({ task: null, reason: 'none' }) },
    claims: [{ task: 2, repo: project.repo, expiresAt: '2099-01-01T00:00:00Z' }],
    parsed: { tasks: [{ id: 2, repo: project.repo, title: 'A task' }] },
  });

  const evalRes = await runner.evaluateRepo('org/repo-a');
  assert.equal(evalRes.skipped, false, `unexpected skip: ${JSON.stringify(evalRes)}`);
  assert.ok(runner.tasksCache.some(t => t.repo === 'org/repo-b' && t.id === 1));
  assert.ok(runner.tasksCache.some(t => t.repo === 'org/repo-a' && t.id === 2));
  assert.ok(runner.activeClaims.some(c => c.repo === 'org/repo-b' && c.task === 1));
  assert.ok(runner.activeClaims.some(c => c.repo === 'org/repo-a' && c.task === 2));

  const ui = createUiServer({ runner, port: 0, host: '127.0.0.1' });
  const addr = await ui.listen(0, '127.0.0.1');
  const sseReq = http.get({ host: '127.0.0.1', port: addr.port, path: '/api/events' });
  sseReq.on('error', () => {});
  await new Promise(r => setTimeout(r, 40));
  const t0 = Date.now();
  await ui.close();
  assert.ok(Date.now() - t0 < 1500, 'ui.close() should terminate keep-alive/SSE promptly');
});

test('tunnel-crypto AES-256-GCM round-trip and bell-relay /rpc <-> /rpc-reply tunnel', async () => {
  const { encryptTunnelPayload, decryptTunnelPayload } = await import('../worker/lib/tunnel-crypto.mjs');
  const box = encryptTunnelPayload({ method: 'GET', path: '/api/status', hello: '世界' }, 'SECRET_123');
  assert.equal(box.v, 1);
  assert.deepEqual(decryptTunnelPayload(box, 'SECRET_123'), { method: 'GET', path: '/api/status', hello: '世界' });
  assert.throws(() => decryptTunnelPayload(box, 'WRONG_KEY'));
  assert.throws(() => decryptTunnelPayload({ ...box, ct: 'AAAA' }, 'SECRET_123'));

  const relay = await createRelayServer({
    dbPath: ':memory:',
    webhookSecret: 'sec',
    statusToken: 'st',
    nodeTokens: { hub: 'hub-tok', worker: 'worker-tok' },
    forceFallback: true,
  });
  const addr = await relay.listen(0, '127.0.0.1');
  const workerTrigger = new BellSseTrigger({
    pc: 'worker',
    url: `http://127.0.0.1:${addr.port}/events`,
    ackUrl: `http://127.0.0.1:${addr.port}/ack`,
    token: 'worker-tok',
    cursorFile: '/tmp/af-bell-rpc-nonexistent.json',
    safetySyncMs: 0,
    onRpc: async ({ box: reqBox, sendReply }) => {
      const dec = decryptTunnelPayload(reqBox, 'PAIR_KEY');
      assert.equal(dec.path, '/api/status');
      await sendReply(encryptTunnelPayload({ status: 200, body: JSON.stringify({ pc: 'worker', ok: true }) }, 'PAIR_KEY'));
    },
  });

  try {
    // Offline node returns 502
    const offRes = await fetch(`http://127.0.0.1:${addr.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer hub-tok' },
      body: JSON.stringify({ from: 'hub', to: 'worker', timeoutMs: 2000, box }),
    });
    assert.equal(offRes.status, 502);

    workerTrigger.start();
    await new Promise(r => setTimeout(r, 80));

    // Online E2E encrypted round-trip succeeds
    const reqBox = encryptTunnelPayload({ method: 'GET', path: '/api/status' }, 'PAIR_KEY');
    const rpcRes = await fetch(`http://127.0.0.1:${addr.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer hub-tok' },
      body: JSON.stringify({ from: 'hub', to: 'worker', timeoutMs: 5000, box: reqBox }),
    });
    assert.equal(rpcRes.status, 200);
    const env = await rpcRes.json();
    const reply = decryptTunnelPayload(env.box, 'PAIR_KEY');
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body), { pc: 'worker', ok: true });
    assert.equal(relay.buildStatus().metrics.rpcCompleted, 1);

    // Unauthorized caller rejected
    const unauth = await fetch(`http://127.0.0.1:${addr.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad' },
      body: JSON.stringify({ from: 'hub', to: 'worker', timeoutMs: 2000, box: reqBox }),
    });
    assert.equal(unauth.status, 401);
  } finally {
    workerTrigger.stop();
    await relay.close();
  }
});

test('bell-relay: listens to dev and main unless told otherwise, and shows no numbers without a token', async () => {
  const secret = 's';
  const rings = async options => {
    const relay = await createRelayServer({ webhookSecret: secret, nodeTokens: { a: 't' }, dbPath: ':memory:', ...options });
    const { port } = await relay.listen(0, '127.0.0.1');
    try {
      const out = [];
      for (const b of ['dev', 'main', 'release']) {
        const body = JSON.stringify({ ref: `refs/heads/${b}`, after: b, repository: { full_name: 'o/r' } });
        out.push((await post(port, '/gh-hook', body, { 'X-Hub-Signature-256': sign(body, secret), 'X-GitHub-Delivery': b })).status);
      }
      return [...out, (await get(port, '/metrics')).status];
    } finally { await relay.close(); }
  };
  assert.deepEqual(await rings({}), [202, 202, 200, 401]);
  assert.deepEqual(await rings({ targetBranch: 'main, release' }), [200, 202, 202, 401]);
});
