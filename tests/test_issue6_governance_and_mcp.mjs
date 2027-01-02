import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadAdapters } from '../worker/adapters/index.mjs';
import { createAccountManager } from '../worker/lib/accounts.mjs';
import { detectLocalCliAuth } from '../worker/lib/cli-auth.mjs';
import { assertCliEnabled, isCliDisabled } from '../worker/lib/config-store.mjs';
import { runDoctor, smokeTestCli } from '../worker/lib/doctor.mjs';
import { parseTmpDbusSocketPath } from '../worker/lib/platform.mjs';
import { dispatchPlanTask } from '../worker/lib/tasks-cli.mjs';
import { createMcpHandler, MCP_TOOLS } from '../worker/mcp-server.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

function makeTmp(prefix = 'af-i6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initBarePlanRepo(dir) {
  const bare = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'dev', bare]);
  execFileSync('git', ['init', '-b', 'dev', seed]);
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'tester']);
  execFileSync('git', ['-C', seed, 'config', 'user.email', 'tester@local']);
  fs.writeFileSync(path.join(seed, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n');
  execFileSync('git', ['-C', seed, 'add', 'plan.md']);
  execFileSync('git', ['-C', seed, 'commit', '-q', '-m', 'init']);
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', bare]);
  execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'dev']);
  return bare;
}

test('Issue #6 P0: disabledClis blocks all paths (doctor, smokeTestCli, interveneTask, checkAccount, startCliLogin)', async () => {
  const tmp = makeTmp();
  try {
    const adapters = await loadAdapters({ baseDir: tmp });
    assert.equal(adapters.has('claude'), true, 'built-in claude adapter is registered');
    assert.equal(isCliDisabled({ disabledClis: ['Claude'] }, 'claude'), true);
    assert.throws(() => assertCliEnabled({ disabledClis: ['claude'] }, 'claude', '测试'), /disabledClis/);
    assert.equal(isCliDisabled({ disabledClis: ['Codex'] }, 'codex'), true);
    assert.throws(() => assertCliEnabled({ disabledClis: ['codex'] }, 'codex', '测试'), /disabledClis/);

    const report = await runDoctor({ dataDir: tmp, disabledClis: ['codex'], useBwrap: false }, { smoke: true });
    const codex = report.clis.find(c => c.name === 'codex');
    assert.ok(codex);
    assert.equal(codex.disabled, true);
    assert.equal(codex.installed, false);
    assert.equal(codex.bin, null);
    assert.equal(codex.version, null);
    assert.equal(codex.status, 'disabled');
    assert.equal(codex.smoke, undefined);

    await assert.rejects(
      () => smokeTestCli('codex', { dataDir: tmp, disabledClis: ['codex'] }),
      /disabledClis/
    );

    const runner = new FleetRunner({
      pc: 'hub',
      dataDir: tmp,
      disabledClis: ['codex'],
      projects: [],
    }, { baseDir: tmp });
    await assert.rejects(() => runner.checkAccount('codex'), /disabledClis/);
    await assert.rejects(() => runner.startCliLogin('codex'), /disabledClis/);
    await assert.rejects(() => runner.smokeTestCli('codex'), /disabledClis/);
    await assert.rejects(
      () => runner.interveneTask({ repo: 'o/r', taskId: 1, cli: 'codex' }),
      err => /本机未接入项目|disabledClis/.test(err.message)
    );
    // With project present, interveneTask explicitly rejects disabled CLI
    runner.config.projects = [{ repo: 'o/r', branch: 'dev', roles: [] }];
    runner.inspectRepo = async () => ({
      mirrorPath: tmp,
      source: { specPath: () => 'plan.md' },
      claims: [],
      parsed: { tasks: [{ id: 1, title: 'T1', status: 'todo' }] },
    });
    await assert.rejects(
      () => runner.interveneTask({ repo: 'o/r', taskId: 1, cli: 'codex' }),
      /disabledClis/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Local login reuse: parseTmpDbusSocketPath and accounts local_auth sync', () => {
  assert.equal(parseTmpDbusSocketPath('unix:path=/tmp/dbus-AbC123,guid=deadbeef'), '/tmp/dbus-AbC123');
  assert.equal(parseTmpDbusSocketPath('unix:path=/run/user/1000/bus'), null);
  assert.equal(parseTmpDbusSocketPath('unix:path=/tmp/../etc/passwd'), null);
  assert.equal(parseTmpDbusSocketPath(''), null);

  const tmp = makeTmp();
  try {
    const mgr = createAccountManager({ config: { cliAccounts: {} }, dataDir: tmp, baseDir: tmp });
    // Fresh local auth with no prior account-state shows local_auth / 本机已登录
    const v1 = mgr.listAccounts({
      clis: [{
        name: 'agy',
        displayName: 'Antigravity',
        installed: true,
        localAuth: { detected: true, source: 'local-session', label: '已检测到本机已登录软件', mtimeMs: Date.now(), accountLabel: 'alice' },
      }],
    });
    const agy1 = v1.clis[0].accounts[0];
    assert.equal(agy1.status, 'local_auth');
    assert.equal(agy1.statusLabel, '本机已登录');
    assert.equal(agy1.accountLabel, 'alice');

    // Older need_login smoke record is superseded by newer localAuth.mtimeMs
    fs.writeFileSync(path.join(tmp, 'account-state.json'), JSON.stringify({
      accounts: {
        'agy:default': {
          status: 'need_login',
          statusLabel: '未登录',
          lastCheckedAt: '2020-01-01T00:00:00.000Z',
          lastError: '登录失效',
        },
      },
    }));
    const v2 = mgr.listAccounts({
      clis: [{
        name: 'agy',
        displayName: 'Antigravity',
        installed: true,
        localAuth: { detected: true, source: 'local-session', label: '已检测到本机已登录软件', mtimeMs: Date.now() },
      }],
    });
    const agy2 = v2.clis[0].accounts[0];
    assert.equal(agy2.status, 'local_auth');
    assert.equal(agy2.lastError, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Issue #6 P2: detectLocalCliAuth ignores non-auth extraEnv keys', () => {
  const home = makeTmp();
  try {
    const res1 = detectLocalCliAuth('codex', { homeDir: home, env: {}, extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', LOG_LEVEL: 'debug' } });
    assert.equal(res1.detected, false);
    const res2 = detectLocalCliAuth('codex', { homeDir: home, env: {}, extraEnv: { OPENAI_API_KEY: 'sk-test-fake' } });
    assert.equal(res2.detected, true);
    assert.equal(res2.source, 'saved-key');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Issue #6 P1: 10 concurrent dispatchPlanTask calls produce unique sequential IDs 1..10 + idempotencyKey dedups', async () => {
  const tmp = makeTmp();
  try {
    const bare = initBarePlanRepo(tmp);
    const dataDir = path.join(tmp, 'data');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => dispatchPlanTask({
        repo: `file://${bare}`,
        branch: 'dev',
        title: `Concurrent task ${i + 1}`,
        dataDir,
      }))
    );
    const ids = results.map(r => r.id).sort((a, b) => a - b);
    assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const planText = execFileSync('git', ['--git-dir', bare, 'show', 'dev:plan.md'], { encoding: 'utf8' });
    for (let i = 1; i <= 10; i++) {
      assert.match(planText, new RegExp(`\\| ${i} \\|`));
    }

    // idempotencyKey returns original task without pushing a duplicate row
    const first = await dispatchPlanTask({
      repo: `file://${bare}`,
      branch: 'dev',
      title: 'Idempotent task',
      idempotencyKey: 'req-abc-123',
      dataDir,
    });
    const second = await dispatchPlanTask({
      repo: `file://${bare}`,
      branch: 'dev',
      title: 'Idempotent task retry',
      idempotencyKey: 'req-abc-123',
      dataDir,
    });
    assert.equal(first.id, 11);
    assert.equal(second.id, 11);
    assert.equal(second.deduplicated, true);
    const afterPlan = execFileSync('git', ['--git-dir', bare, 'show', 'dev:plan.md'], { encoding: 'utf8' });
    assert.ok(!afterPlan.includes('| 12 |'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Issue #6 P1/P2: worker guard, account loopback guard, forceRelease reason, and role APIs', async () => {
  const tmp = makeTmp();
  const auditEntries = [];
  const workerCfg = {
    pc: 'w-1',
    nodeRole: 'worker',
    disabledClis: ['claude'],
    ui: { accessToken: 'secret-tok', peers: [] },
    projects: [{ repo: 'o/r', branch: 'dev', roles: [] }],
  };
  const runner = new FleetRunner(workerCfg, { baseDir: tmp });
  runner.dataDir = tmp;
  runner._writeAudit = e => auditEntries.push(e);

  const ui = createUiServer({
    runner,
    port: 0,
    host: '127.0.0.1',
    dispatchTaskFn: async p => ({ ok: true, id: 1, row: `| 1 | ${p.title} |`, pushed: true }),
  });
  const addr = await ui.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    // 1. Worker node blocks tasks/add & loopback intervene
    const rAdd = await fetch(`${base}/api/tasks/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'o/r', title: 'X' }),
    });
    assert.equal(rAdd.status, 403);

    const rInt = await fetch(`${base}/api/control/intervene`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'o/r', task: 1, forceRelease: true }),
    });
    assert.equal(rInt.status, 403);

    // 2. Non-loopback Bearer (simulated via X-AF-Tunnel: 1) blocks destructive account routes
    const rDelAcct = await fetch(`${base}/api/accounts?cli=codex&id=alt`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer secret-tok', 'X-AF-Tunnel': '1' },
    });
    assert.equal(rDelAcct.status, 403);
    const rSwAcct = await fetch(`${base}/api/accounts/switch`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-tok', 'X-AF-Tunnel': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', accountId: 'default' }),
    });
    assert.equal(rSwAcct.status, 403);
    const rListAcct = await fetch(`${base}/api/accounts`, {
      headers: { Authorization: 'Bearer secret-tok', 'X-AF-Tunnel': '1' },
    });
    assert.equal(rListAcct.status, 200);

    // 3. Switch to hub mode: MCP forceRelease without reason -> 400
    workerCfg.nodeRole = 'hub';
    const rForceNoReason = await fetch(`${base}/api/control/intervene`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AF-Source': 'mcp' },
      body: JSON.stringify({ repo: 'o/r', task: 1, forceRelease: true, operator: 'gm' }),
    });
    assert.equal(rForceNoReason.status, 400);

    // 4. Role presets & node-role APIs
    const rPreset = await fetch(`${base}/api/roles/presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AF-Source': 'mcp' },
      body: JSON.stringify({ key: 'docs', id: 'docs-1', label: '文档工程师', operator: 'gm' }),
    }).then(r => r.json());
    assert.equal(rPreset.ok, true);
    assert.ok(rPreset.presets.some(p => p.key === 'docs'));
  } finally {
    await ui.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP server exposes 22 tools, omits default branch in fleet_task_add, and guards fleet_roles against disabledClis', async () => {
  assert.equal(MCP_TOOLS.length, 22);
  const expectedNames = ['fleet_roles', 'fleet_cli_toggle', 'fleet_remove_project', 'fleet_signin_run', 'fleet_ops'];
  for (const n of expectedNames) assert.ok(MCP_TOOLS.some(t => t.name === n), `missing ${n}`);

  let receivedTaskPayload = null;
  const mockDispatch = async p => { receivedTaskPayload = p; return { ok: true, id: 1 }; };
  const tmp = makeTmp();
  const runner = new FleetRunner({
    pc: 'hub',
    nodeRole: 'hub',
    disabledClis: ['codex'],
    dataDir: tmp,
    projects: [{ repo: 'o/custom-branch', branch: 'main-dev', roles: [] }],
  }, { baseDir: tmp });
  const ui = createUiServer({ runner, port: 0, host: '127.0.0.1' });
  const addr = await ui.listen(0, '127.0.0.1');
  const handler = createMcpHandler({ baseUrl: `http://127.0.0.1:${addr.port}`, dispatchTask: mockDispatch });
  try {
    // fleet_task_add must omit branch when not provided
    await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_task_add', arguments: { repo: 'o/custom-branch', title: 'Test branch' } },
    });
    assert.equal(receivedTaskPayload.branch, undefined);

    // fleet_roles assign_project_roles must reject disabled CLI
    const badRole = await handler({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'fleet_roles', arguments: { action: 'assign_project_roles', repo: 'o/custom-branch', roles: [{ id: 'dev-1', cli: 'codex' }] } },
    });
    assert.equal(badRole.result.isError, true);
    assert.match(badRole.result.content[0].text, /disabledClis/);

    // fleet_roles list_presets works
    const presetsRes = await handler({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'fleet_roles', arguments: { action: 'list_presets' } },
    });
    assert.equal(presetsRes.result.isError, false);
    assert.ok(JSON.parse(presetsRes.result.content[0].text).presets.length >= 6);

    // fleet_ops config works
    const opsCfg = await handler({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'fleet_ops', arguments: { action: 'config' } },
    });
    assert.equal(opsCfg.result.isError, false);
    assert.equal(JSON.parse(opsCfg.result.content[0].text).effectiveNodeRole, 'hub');
  } finally {
    await ui.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
