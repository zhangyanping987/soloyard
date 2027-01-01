import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRelayServer } from '../relay/bell-relay.mjs';
import { createLoopDetector, evaluateDailyBudget, normalizeErrorLine } from '../worker/lib/run-guard.mjs';
import { computeCliQualityScores, rankNodesForTask, selectAvailableCli } from '../worker/lib/scheduler.mjs';
import { decryptTunnelPayload, encryptTunnelPayload } from '../worker/lib/tunnel-crypto.mjs';
import { BellSseTrigger } from '../worker/triggers/bell-sse.mjs';
import { callPeerTransport, classifyPeerError, refreshPeerCached } from '../worker/ui/peers-routes.mjs';

test('classifyPeerError separates key mismatch, relay timeout, and offline cleanly', () => {
  assert.equal(classifyPeerError('云隧道解密失败：访问密钥不匹配，请重新复制最新配对码'), 'key_mismatch');
  assert.equal(classifyPeerError('HTTP 401 Unauthorized'), 'key_mismatch');
  assert.equal(classifyPeerError('The operation was aborted due to timeout'), 'relay_timeout');
  assert.equal(classifyPeerError('云中继返回 HTTP 502'), 'relay_timeout');
  assert.equal(classifyPeerError('ECONNRESET'), 'relay_timeout');
  assert.equal(classifyPeerError('fetch failed'), 'offline');
});

test('refreshPeerCached keeps grace-window stale node on first transient timeout, offline on second or key mismatch', async () => {
  const runner = { config: { pc: 'hub' } };
  const peer = { id: 'w1', name: 'Worker 1', url: 'relay://w1', token: 'tok' };
  let now = 1_000_000;
  const goodNode = { id: 'w1', name: 'Worker 1', online: true, stale: false, rttMs: 42, lastSeenAt: new Date(now).toISOString(), projects: [{ repo: 'o/r' }], tasks: [{ id: 1, repo: 'o/r' }], doctor: { environment: { freeDiskGb: 20 } } };

  // Seed good snapshot
  const first = await refreshPeerCached(runner, peer, null, {
    fetchNodeFn: async () => goodNode,
    nowFn: () => now,
  });
  assert.equal(first.online, true);
  assert.equal(first.stale, false);

  // First transient timeout inside grace window -> stays online with stale: true
  now += 15_000;
  const grace = await refreshPeerCached(runner, peer, null, {
    fetchNodeFn: async () => { throw new Error('The operation was aborted due to timeout'); },
    nowFn: () => now,
    graceMs: 90_000,
  });
  assert.equal(grace.online, true);
  assert.equal(grace.stale, true);
  assert.equal(grace.disconnectKind, 'relay_timeout');
  assert.equal(grace.tasks.length, 1);

  // Second consecutive timeout -> goes offline with classified relay_timeout alert
  now += 10_000;
  const off = await refreshPeerCached(runner, peer, null, {
    fetchNodeFn: async () => { throw new Error('The operation was aborted due to timeout'); },
    nowFn: () => now,
    graceMs: 90_000,
  });
  assert.equal(off.online, false);
  assert.equal(off.disconnectKind, 'relay_timeout');
  assert.equal(off.alerts[0].code, 'node_offline');
  assert.match(off.alerts[0].conclusion, /超时/);

  // Re-seed and test key_mismatch -> goes offline immediately with peer_key_mismatch
  await refreshPeerCached(runner, peer, null, {
    fetchNodeFn: async () => goodNode,
    nowFn: () => now,
  });
  const mismatch = await refreshPeerCached(runner, peer, null, {
    fetchNodeFn: async () => { throw new Error('云隧道解密失败：访问密钥不匹配'); },
    nowFn: () => now + 5_000,
    graceMs: 90_000,
  });
  assert.equal(mismatch.online, false);
  assert.equal(mismatch.disconnectKind, 'key_mismatch');
  assert.equal(mismatch.alerts[0].code, 'peer_key_mismatch');
});

test('BellSseTrigger applies jitter to reconnect delay and bell-relay stores opaque heartbeat ciphertexts', async () => {
  const trigger = new BellSseTrigger({
    pc: 'n1',
    url: 'http://127.0.0.1:1/events',
    token: 't1',
    jitterRatio: 0.25,
  });
  const d1 = trigger._computeReconnectDelay();
  assert.ok(d1 >= 750 && d1 <= 1250, `unexpected jittered delay ${d1}`);
  const d2 = trigger._computeReconnectDelay();
  assert.ok(d2 >= 1500 && d2 <= 2500, `unexpected jittered delay ${d2}`);
  trigger.stop();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-relay-hb-'));
  const relay = await createRelayServer({
    dbPath: path.join(tmp, 'relay.db'),
    nodeTokens: 'hub:tok-hub,worker:tok-worker',
    webhookSecret: 'wh-secret',
  });
  const addr = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    // Missing auth rejected
    const unauth = await fetch(`${base}/heartbeat`, { method: 'POST', body: JSON.stringify({ node_id: 'worker', box: { c: 'x' } }) });
    assert.equal(unauth.status, 401);

    // Worker cannot impersonate hub
    const wrongNode = await fetch(`${base}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-worker', 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: 'hub', box: { c: 'x' } }),
    });
    assert.equal(wrongNode.status, 401);

    // Valid opaque heartbeat POST + Hub GET
    const post = await fetch(`${base}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-worker', 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: 'worker', box: { v: 1, iv: 'abc', tag: 'def', ct: 'opaque' } }),
    });
    assert.equal(post.status, 200);
    const get = await fetch(`${base}/heartbeat?node=worker`, { headers: { Authorization: 'Bearer tok-hub' } });
    assert.equal(get.status, 200);
    const hb = await get.json();
    assert.equal(hb.ok, true);
    assert.equal(hb.box.ct, 'opaque');

    const miss = await fetch(`${base}/heartbeat?node=unknown`, { headers: { Authorization: 'Bearer tok-hub' } });
    assert.equal(miss.status, 404);
  } finally {
    await relay.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createLoopDetector catches repeated errors, mass deletes, and no-progress stalls without false positives', () => {
  assert.equal(normalizeErrorLine('2026-12-29T10:00:01Z TypeError: foo at file.js:12:3'), normalizeErrorLine('2026-12-29T10:05:99Z TypeError: foo at file.js:99:8'));

  // Repeated error with debounce
  const d1 = createLoopDetector({ maxRepeatErrors: 3, errorDebounceMs: 1000, idleMinutes: 0 }, { now: 0 });
  d1.onChunk('TypeError: cannot read x at a.js:10:2\n', 1000);
  d1.onChunk('TypeError: cannot read x at a.js:10:2\n', 1200); // debounced
  assert.equal(d1.check({ now: 1200 }), null);
  d1.onChunk('TypeError: cannot read x at a.js:12:4\n', 3000);
  assert.equal(d1.check({ now: 3000 }), null);
  d1.noteFileChange('a.js', 3500); // file progress resets streak
  assert.equal(d1.getState().repeatCount, 0);
  d1.onChunk('TypeError: cannot read x at a.js:12:4\n', 4000);
  d1.onChunk('TypeError: cannot read x at a.js:12:4\n', 6000);
  d1.onChunk('TypeError: cannot read x at a.js:12:4\n', 8000);
  assert.equal(d1.check({ now: 8000 })?.code, 'repeated_error');

  // Mass delete
  const d2 = createLoopDetector({ maxDeletedFiles: 10, maxDeletedLines: 500 }, { now: 0 });
  assert.equal(d2.check({ deletedFiles: 12, insertions: 2, deletions: 100 })?.code, 'mass_delete');
  assert.equal(d2.check({ deletedFiles: 1, insertions: 10, deletions: 600 })?.code, 'mass_delete');
  assert.equal(d2.check({ deletedFiles: 1, insertions: 400, deletions: 600, now: 1000 }), null); // large refactor OK

  // No progress + silent
  const d3 = createLoopDetector({ idleMinutes: 10 }, { now: 0 });
  assert.equal(d3.check({ now: 9 * 60_000 }), null);
  d3.onChunk('still thinking...', 8 * 60_000);
  assert.equal(d3.check({ now: 10 * 60_000 }), null); // recent output avoids false alarm
  assert.equal(d3.check({ now: 14 * 60_000 })?.code, 'no_progress');

  // A tool that only speaks when it is done, and heavy work such as recording, are not stuck after 25 minutes
  const quiet = createLoopDetector({}, { now: 0 });
  quiet.onChunk('session started', 10_000);
  assert.equal(quiet.check({ now: 26 * 60_000 }), null);
  assert.equal(quiet.check({ now: 60 * 60_000 })?.code, 'no_progress');
  const heavy = createLoopDetector({}, { now: 0, heavy: true });
  heavy.onChunk('recording...', 20 * 60_000);
  assert.equal(heavy.check({ now: 50 * 60_000 }), null);
  assert.equal(heavy.check({ now: 61 * 60_000 })?.code, 'no_progress');
  assert.equal(createLoopDetector({ idleMinutes: 0 }, { now: 0 }).check({ now: 600 * 60_000 }), null); // switched off stays off
});

test('evaluateDailyBudget enforces global, per-project, and per-role caps', () => {
  const now = Date.parse('2026-12-29T12:00:00');
  const runs = [
    { kind: 'run', repo: 'o/a', role: 'dev-1', status: 'done', startedAt: '2026-12-29T08:00:00', endedAt: '2026-12-29T08:30:00' },
    { kind: 'run', repo: 'o/a', role: 'dev-1', status: 'done', startedAt: '2026-12-29T09:00:00', endedAt: '2026-12-29T09:20:00' },
    { kind: 'run', repo: 'o/a', role: 'dev-1', status: 'env_error', startedAt: '2026-12-29T10:00:00', endedAt: '2026-12-29T10:05:00' }, // ignored
    { kind: 'run', repo: 'o/b', role: 'dev-2', status: 'done', startedAt: '2026-12-28T09:00:00', endedAt: '2026-12-28T09:30:00' }, // yesterday
  ];
  assert.equal(evaluateDailyBudget({ budgets: null, runs, repo: 'o/a', roleId: 'dev-1', now }).ok, true);
  assert.equal(evaluateDailyBudget({ budgets: { dailyRuns: 2 }, runs, repo: 'o/a', roleId: 'dev-1', now }).scope, 'global');
  assert.equal(evaluateDailyBudget({ budgets: { perProject: { 'o/a': { dailyMinutes: 45 } } }, runs, repo: 'o/a', roleId: 'dev-1', now }).scope, 'project');
  assert.equal(evaluateDailyBudget({ budgets: { perRole: { 'dev-1': { dailyRuns: 2 } } }, runs, repo: 'o/a', roleId: 'dev-1', now }).scope, 'role');
  assert.equal(evaluateDailyBudget({ budgets: { perProject: { 'o/b': { dailyRuns: 1 } } }, runs, repo: 'o/b', roleId: 'dev-2', now }).ok, true);
});

test('computeCliQualityScores, selectAvailableCli, and rankNodesForTask integrate execution scoring safely', () => {
  const summaries = [
    { key: 'weak', runs: 5, blocked: 2, judged: 4, firstPass: 1, timedRuns: 4, minutes: 200 }, // passRate 0.25
    { key: 'strong', runs: 5, blocked: 0, judged: 4, firstPass: 4, timedRuns: 4, minutes: 40 }, // passRate 1.0
    { key: 'newbie', runs: 2, blocked: 2, judged: 1, firstPass: 0, timedRuns: 1, minutes: 50 }, // below minJudged=3
  ];
  const scores = computeCliQualityScores(summaries, { minJudged: 3 });
  assert.equal(scores.get('newbie').confident, false);
  assert.equal(scores.get('newbie').score, 0);
  assert.equal(scores.get('strong').confident, true);
  assert.ok(scores.get('strong').score > scores.get('weak').score);

  const adapters = new Map([
    ['weak', { name: 'weak', detect: () => ({ bin: 'weak' }) }],
    ['strong', { name: 'strong', detect: () => ({ bin: 'strong' }) }],
    ['newbie', { name: 'newbie', detect: () => ({ bin: 'newbie' }) }],
  ]);
  const doctorClis = [
    { name: 'weak', status: 'ready', bin: 'weak' },
    { name: 'strong', status: 'ready', bin: 'strong' },
    { name: 'newbie', status: 'ready', bin: 'newbie' },
  ];

  // Primary underperforming (<0.45) switches to stronger confident fallback
  const picked = selectAvailableCli({ role: { cli: 'weak', fallbackClis: ['strong'] }, adapters, doctorClis, cliStats: summaries });
  assert.equal(picked.adapter.name, 'strong');
  assert.equal(picked.scoreDetail.passRate, 1);

  // Sample too small keeps declared primary
  const keepNewbie = selectAvailableCli({ role: { cli: 'newbie', fallbackClis: ['strong'] }, adapters, doctorClis, cliStats: summaries });
  assert.equal(keepNewbie.adapter.name, 'newbie');

  // rankNodesForTask favors higher-quality CLI when hardware/load are equal, without overriding targetPc
  const nodes = [
    { id: 'n1', name: 'n1', online: true, capabilities: ['code'], slots: { total: 2 }, activeRuns: [], clis: [{ name: 'weak', installed: true, lastSmoke: { kind: 'ready_code' } }] },
    { id: 'n2', name: 'n2', online: true, capabilities: ['code'], slots: { total: 2 }, activeRuns: [], clis: [{ name: 'strong', installed: true, lastSmoke: { kind: 'ready_code' } }] },
  ];
  const ranked = rankNodesForTask({ task: {}, nodes, cliStats: summaries });
  assert.equal(ranked[0].node.id, 'n2');
  assert.ok(ranked[0].score > ranked[1].score);
  const pinned = rankNodesForTask({ task: { targetPc: 'n1' }, nodes, cliStats: summaries });
  assert.equal(pinned[0].node.id, 'n1');
});

test('tunnel-crypto gzip compression shrinks large payloads and separates AUTH_FAILED vs INVALID_ENVELOPE', () => {
  const big = {
    status: 'ok',
    tasks: Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      repo: 'org/demo-project',
      title: 'Standardized task item description payload',
      note: 'Repeated execution note content for compression ratio verification',
    })),
  };
  const plainBox = encryptTunnelPayload(big, 'SECRET_TOK');
  const gzBox = encryptTunnelPayload(big, 'SECRET_TOK', { compress: true });
  assert.equal(plainBox.z, undefined);
  assert.equal(gzBox.z, 1);
  assert.ok(gzBox.ct.length < plainBox.ct.length * 0.25, `expected strong gzip ratio: ${gzBox.ct.length} vs ${plainBox.ct.length}`);
  assert.deepEqual(decryptTunnelPayload(plainBox, 'SECRET_TOK'), big);
  assert.deepEqual(decryptTunnelPayload(gzBox, 'SECRET_TOK'), big);

  assert.throws(() => decryptTunnelPayload(gzBox, 'WRONG_TOK'), err => err?.code === 'AUTH_FAILED');
  assert.throws(() => decryptTunnelPayload(null, 'SECRET_TOK'), err => err?.code === 'INVALID_ENVELOPE');
  assert.throws(() => decryptTunnelPayload({ v: 1 }, 'SECRET_TOK'), err => err?.code === 'INVALID_ENVELOPE');
});

test('callPeerTransport never misclassifies mid-body timeout or truncated relay envelope as key_mismatch', async () => {
  const runner = {
    config: {
      pc: 'hub',
      trigger: { mode: 'bell-sse', url: 'https://relay.example.invalid/events', token: 'hub-tok' },
    },
  };
  const peer = { id: 'w1', name: 'Worker 1', url: 'relay://w1', token: 'peer-tok' };
  const origFetch = globalThis.fetch;
  try {
    // 1. Mid-body TimeoutError after HTTP 200 headers
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => {
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        throw e;
      },
    });
    await assert.rejects(
      () => callPeerTransport(runner, peer, '/api/node-snapshot', { timeoutMs: 2000 }),
      err => classifyPeerError(err.message) === 'relay_timeout',
    );

    // 2. HTTP 200 with missing box envelope
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => '{}',
    });
    await assert.rejects(
      () => callPeerTransport(runner, peer, '/api/node-snapshot', { timeoutMs: 2000 }),
      err => classifyPeerError(err.message) === 'relay_timeout',
    );

    // 3. Relay nginx HTTP 403 -> relay_timeout (not peer key mismatch)
    assert.equal(classifyPeerError('云中继返回 HTTP 403'), 'relay_timeout');

    // 4. Genuine wrong key -> AUTH_FAILED -> key_mismatch
    const wrongKeyBox = encryptTunnelPayload({ status: 200, body: '{}' }, 'different-peer-tok');
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, box: wrongKeyBox }),
    });
    await assert.rejects(
      () => callPeerTransport(runner, peer, '/api/node-snapshot', { timeoutMs: 2000 }),
      err => classifyPeerError(err.message) === 'key_mismatch' && /访问密钥不匹配/.test(err.message),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('reading files that mention errors is not a loop; the same failed step again and again is', () => {
  const event = (id, text, isError = false) => JSON.stringify({ type: 'user', session_id: '38462972636194306', message: { id: `65323835252184322:tool_result:${id}`, role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ text }] }] } });
  const id = n => `${n}2f56c56-6865-4b46-ae22-19009af4e6af`;
  const reading = createLoopDetector({ errorDebounceMs: 0 }, { now: 0 });
  for (let i = 1; i < 9; i++) reading.onChunk(`${event(id(i), `${i} throw new Error("图片解析失败"); // file ${i}`)}\n`, i * 5000);
  assert.equal(reading.check({ now: 50_000 }), null);

  const stuck = createLoopDetector({ errorDebounceMs: 0 }, { now: 0 });
  for (let i = 1; i < 5; i++) {
    const line = `${event(id(i), 'building\nError: cannot find module x', true)}\n`;
    stuck.onChunk(line.slice(0, 90), i * 5000); // arrives in pieces
    stuck.onChunk(line.slice(90), i * 5000 + 1);
  }
  const hit = stuck.check({ now: 50_000 });
  assert.equal(hit?.code, 'repeated_error');
  assert.match(hit.action, /cannot find module x/);

  const codex = createLoopDetector({ errorDebounceMs: 0 }, { now: 0 });
  for (let i = 1; i < 5; i++) codex.onChunk(`${JSON.stringify({ type: 'item.completed', item: { id: `item_${i}`, type: 'command_execution', aggregated_output: 'npm ERR! missing script', exit_code: 1 } })}\n`, i * 5000);
  assert.equal(codex.check({ now: 50_000 })?.code, 'repeated_error');
});
