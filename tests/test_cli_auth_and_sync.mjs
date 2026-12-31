import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import agyAdapter from '../worker/adapters/agy.mjs';
import codexAdapter, { getBundledCodexPaths } from '../worker/adapters/codex.mjs';
import { detectLocalCliAuth } from '../worker/lib/cli-auth.mjs';
import { runDoctor } from '../worker/lib/doctor.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'af-cli-sync-'));
}

test('detectLocalCliAuth detects agy, doubao, copilot, workbuddy with mtimeMs and safe accountLabel', () => {
  const home = makeTempHome();
  try {
    // agy oauth token
    const agyTok = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.mkdirSync(path.dirname(agyTok), { recursive: true });
    fs.writeFileSync(agyTok, 'tok-placeholder');
    const agyRes = detectLocalCliAuth('agy', { homeDir: home, env: {} });
    assert.equal(agyRes.detected, true);
    assert.equal(agyRes.source, 'local-session');
    assert.ok(Number.isFinite(agyRes.mtimeMs) && agyRes.mtimeMs > 0);
    assert.match(agyRes.label, /已经登录过/);

    // doubao pc login account
    const dbAcct = path.join(home, '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login', 'account');
    fs.mkdirSync(path.dirname(dbAcct), { recursive: true });
    fs.writeFileSync(dbAcct, 'acct-marker');
    const dbRes = detectLocalCliAuth('doubao', { homeDir: home, env: {} });
    assert.equal(dbRes.detected, true);
    assert.ok(Number.isFinite(dbRes.mtimeMs));

    // copilot session-store.db fallback
    const copDb = path.join(home, '.copilot', 'session-store.db');
    fs.mkdirSync(path.dirname(copDb), { recursive: true });
    fs.writeFileSync(copDb, 'sqlite-bytes');
    const copRes = detectLocalCliAuth('copilot', { homeDir: home, env: {} });
    assert.equal(copRes.detected, true);
    assert.match(copRes.label, /已经登录过/);

    // workbuddy auth.json extracts safe nickname ONLY (never token)
    const wbAuth = path.join(home, '.workbuddy-cli', 'auth.json');
    fs.mkdirSync(path.dirname(wbAuth), { recursive: true });
    fs.writeFileSync(wbAuth, JSON.stringify({
      endpoint: 'https://www.workbuddy.cn',
      auth: { accessToken: 'super-secret-access', refreshToken: 'super-secret-refresh' },
      account: { uid: 'u-1', nickname: '测试昵称' },
    }));
    const wbRes = detectLocalCliAuth('workbuddy', { homeDir: home, env: {} });
    assert.equal(wbRes.detected, true);
    assert.equal(wbRes.accountLabel, '测试昵称');
    assert.ok(!wbRes.label.includes('super-secret'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('codex and agy adapters pass safe non-interactive flags and bundled fallback paths', () => {
  assert.ok(getBundledCodexPaths('linux').includes('/usr/lib/chatgpt/resources/codex'));
  assert.ok(getBundledCodexPaths('darwin').some(p => p.includes('Codex.app')));

  const codexCmd = codexAdapter.buildCommand({ bin: 'codex', prompt: 'hi', model: 'default' });
  assert.ok(codexCmd.args.includes('exec'));
  assert.ok(codexCmd.args.includes('--skip-git-repo-check'));
  assert.ok(codexCmd.args.includes('--sandbox'));
  assert.ok(codexCmd.args.includes('workspace-write'));
  assert.ok(!codexCmd.args.includes('--model'));

  const codexModelCmd = codexAdapter.buildCommand({ bin: 'codex', prompt: 'hi', model: 'gpt-5' });
  assert.ok(codexModelCmd.args.includes('--model'));
  assert.ok(codexModelCmd.args.includes('gpt-5'));

  const agyCmd = agyAdapter.buildCommand({ bin: 'agy', prompt: 'hi', title: 't1' });
  assert.ok(agyCmd.args.includes('--mode'));
  assert.ok(agyCmd.args.includes('auto'));
  assert.ok(agyCmd.args.includes('--no-server'));
  assert.ok(agyCmd.args.includes('--output-format'));
});

test('runDoctor auto-invalidates stale need_login smoke cache when local auth is newer', async () => {
  const tmp = makeTempHome();
  const dataDir = path.join(tmp, 'data');
  const home = os.homedir();
  const agyTok = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  // Only run strict timestamp check if this host actually has an agy token file.
  if (!fs.existsSync(agyTok)) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'cli-smoke.json'), JSON.stringify({
      agy: {
        testedAt: '2020-01-01T00:00:00.000Z',
        ok: false,
        kind: 'need_login',
        label: '未登录',
      },
    }));
    const report = await runDoctor({ dataDir, useBwrap: false }, { smoke: false });
    const agyEntry = report.clis.find(c => c.name === 'agy');
    if (agyEntry?.installed && agyEntry.localAuth?.detected) {
      assert.equal(agyEntry.lastSmoke, null);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/peers/sync-github supports peerId ALL across configured peers', async () => {
  const tmp = makeTempHome();
  const fakePeerCalls = [];
  const peerServer = (await import('node:http')).createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    fakePeerCalls.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, username: 'sync-user' }));
  });
  await new Promise(resolve => peerServer.listen(0, '127.0.0.1', resolve));
  const peerPort = peerServer.address().port;

  const runner = {
    dataDir: tmp,
    config: {
      pc: 'hub',
      ui: {
        accessToken: 'hub-tok',
        peers: [
          { id: 'w1', name: 'Worker 1', url: `http://127.0.0.1:${peerPort}`, token: 'tok-1' },
          { id: 'w2', name: 'Worker 2', url: `http://127.0.0.1:${peerPort}`, token: 'tok-2' },
        ],
      },
      projects: [],
    },
    getSnapshot: () => ({ pc: 'hub', nodeRole: 'hub', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], doctor: null }),
    getSanitizedConfig: () => ({ pc: 'hub', effectiveNodeRole: 'hub', projects: [] }),
  };

  const ui = createUiServer({
    runner,
    port: 0,
    host: '127.0.0.1',
    githubApi: {
      getStatus: async () => ({ loggedIn: true, username: 'hub-user' }),
      startDeviceLogin: async () => ({}),
      loginWithToken: async () => ({ ok: true }),
      logout: async () => ({ ok: true }),
      listRepos: async () => ({ available: true, repos: [] }),
      resolveToken: async () => ({ token: 'ghp_test_sync' }),
    },
  });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    const r = await fetch(`http://127.0.0.1:${addr.port}/api/peers/sync-github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peerId: 'ALL' }),
    });
    const data = await r.json();
    assert.equal(r.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.total, 2);
    assert.equal(data.synced, 2);
    assert.equal(fakePeerCalls.length, 2);
    assert.equal(fakePeerCalls[0].url, '/api/github/login/token');
  } finally {
    await ui.close();
    peerServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

