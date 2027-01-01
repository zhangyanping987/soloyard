import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAccountManager } from '../worker/lib/accounts.mjs';
import { exportProjects, previewTransfer, readTransferFile, rolesFor, withoutCommands } from '../worker/lib/project-transfer.mjs';
import { isQuotaLow, parseAgyUsage, parseCodexLimits, parseCopilotUser, parseCursorCliUsage, parseGrokUsage, parseManualQuota, probeQuota, quotaWindows } from '../worker/lib/quota.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const makeTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-quota-'));

test('each platform reports its quota in its own unit', () => {
  const codex = parseCodexLimits({ rateLimits: { planType: 'free', primary: { usedPercent: 9, windowDurationMins: 43200, resetsAt: 1800855915 } } });
  assert.deepEqual([codex.windows[0].label, codex.windows[0].remainingPct, codex.plan], ['每月', 91, 'free']);
  assert.match(codex.windows[0].resetAt, /^2027-01-2/);

  const copilot = parseCopilotUser({ copilot_plan: 'individual', quota_reset_date: '2027-01-01', quota_snapshots: { premium_interactions: { entitlement: 200, quota_remaining: 199.5 } } });
  assert.equal(copilot.windows[0].remaining, 199.5);
  assert.equal(copilot.windows[0].limit, 200);

  // A switched-off limit reads as 100% left and must not be shown.
  const agy = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini models', buckets: [{ window: 'weekly', remaining_fraction: 0.012, reset_time: '2027-01-02T04:11:37Z' }, { window: '5h', remaining_fraction: 0.97 }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0 }, { window: '5h', remaining_fraction: 1, disabled: true }] },
  ] } } });
  assert.deepEqual(agy.windows.map(w => [w.group, w.label, w.remainingPct]), [['Gemini', '每周', 1.2], ['Gemini', '每 5 小时', 97], ['Claude、GPT', '每周', 0]]);
  assert.equal(isQuotaLow(agy.windows, { now: Date.parse('2026-12-28T00:00:00Z') }), true);

  for (const junk of [null, {}, { rateLimits: {} }]) assert.equal(parseCodexLimits(junk), null);
  assert.equal(parseCopilotUser({}), null);
  assert.equal(parseAgyUsage(null), null);
});

test('probeQuota for copilot uses saved token fetch first and runs gh api directly without bwrap', async () => {
  const payload = {
    copilot_plan: 'individual',
    quota_reset_date: '2027-02-01',
    quota_snapshots: {
      premium_interactions: { entitlement: 200, quota_remaining: 199.8, token_based_billing: true },
    },
  };
  let seenUrl = '';
  let seenAuth = '';
  const viaToken = await probeQuota('copilot', {
    bin: 'copilot',
    githubToken: 'gho_test_token',
    fetchFn: async (url, opts) => {
      seenUrl = url;
      seenAuth = opts?.headers?.Authorization;
      return { ok: true, json: async () => payload };
    },
    spawnFn: async () => { throw new Error('should not spawn gh when token fetch succeeds'); },
  });
  assert.equal(seenUrl, 'https://api.github.com/copilot_internal/user');
  assert.equal(seenAuth, 'Bearer gho_test_token');
  assert.deepEqual([viaToken.windows[0].remaining, viaToken.windows[0].limit, viaToken.windows[0].remainingPct], [199.8, 200, 99.9]);

  let seenCmd = '';
  let seenArgs = [];
  const viaGh = await probeQuota('copilot', {
    bin: 'copilot',
    fetchFn: async () => ({ ok: false, status: 401 }),
    spawnFn: async (cmd, args) => {
      seenCmd = cmd;
      seenArgs = args;
      return { code: 0, stdout: JSON.stringify(payload), stderr: '' };
    },
  });
  assert.doesNotMatch(seenCmd, /bwrap/i);
  assert.deepEqual(seenArgs, ['api', '/copilot_internal/user']);
  assert.deepEqual([viaGh.windows[0].remaining, viaGh.windows[0].limit], [199.8, 200]);
});

test('parseGrokUsage and probeQuota for grok parse official percentage quota output', async () => {
  const sample = {
    status: 'ok',
    plan: 'Pro',
    period: 'monthly',
    usedPercent: 8.470588235294118,
    resetsAt: '2027-01-28T06:09:48Z',
    payAsYouGo: { mode: 'disabled' },
    partialFailure: null,
  };
  const parsed = parseGrokUsage(sample);
  assert.equal(parsed.plan, 'Pro');
  assert.equal(parsed.windows[0].label, '每月');
  assert.equal(parsed.windows[0].remainingPct, 91.5);
  assert.equal(parsed.windows[0].resetAt, '2027-01-28T06:09:48.000Z');
  assert.equal(parseGrokUsage({ status: 'error' }), null);
  assert.equal(parseGrokUsage(null), null);

  let seenArgs = [];
  const probed = await probeQuota('grok', {
    bin: '/mock/grok',
    sandboxOpts: { useBwrap: false },
    spawnFn: async (_cmd, args) => {
      seenArgs = args;
      return { code: 0, stdout: JSON.stringify(sample), stderr: '' };
    },
  });
  assert.deepEqual(seenArgs, ['usage', '--json']);
  assert.equal(probed.windows[0].remainingPct, 91.5);
  assert.equal(probed.plan, 'Pro');
});

test('parseCursorCliUsage parses third-party cursor-cli-usage usage-v1 JSON output', () => {
  const sample = {
    schema: 'usage-v1',
    provider: 'cursor',
    plan: 'Pro',
    status: 'live',
    windows: [
      {
        name: 'billing cycle',
        seconds: 2678400,
        used_pct: 8.470588235294118,
        resets_at: '2027-01-28T06:09:48+00:00',
      },
    ],
  };
  const parsed = parseCursorCliUsage(sample);
  assert.equal(parsed.plan, 'Pro');
  assert.equal(parsed.windows[0].label, '每月');
  assert.equal(parsed.windows[0].remainingPct, 91.5);
  assert.equal(parsed.windows[0].resetAt, '2027-01-28T06:09:48.000Z');
  assert.equal(parseCursorCliUsage({ status: 'error', windows: [] }), null);
  assert.equal(parseCursorCliUsage(null), null);
});

test('a low-quota warning needs every model group to be low, and stops after the reset', () => {
  const now = Date.parse('2026-12-28T00:00:00Z');
  const low = { group: 'a', remainingPct: 1, resetAt: '2027-01-02T00:00:00Z' };
  assert.equal(isQuotaLow([low], { now }), true);
  assert.equal(isQuotaLow([low, { group: 'b', remainingPct: 60 }], { now }), false);
  assert.equal(isQuotaLow([{ ...low, resetAt: '2026-12-27T00:00:00Z' }], { now }), false);
  assert.equal(isQuotaLow([{ remaining: 3, unit: '积分' }], { now }), false, 'credits without a total cannot be judged');
  assert.equal(isQuotaLow([], { now }), false);
});

test('quota typed in by hand accepts percent, credits and credits out of a total', () => {
  assert.equal(parseManualQuota('66%').windows[0].remainingPct, 66);
  assert.equal(parseManualQuota('剩 1,886.72 积分').windows[0].remaining, 1886.72);
  assert.deepEqual([parseManualQuota('1886/5000').windows[0].limit, parseManualQuota('1886/5000').windows[0].remainingPct], [5000, 37.7]);
  for (const bad of ['', 'abc', '120%', '-5']) assert.throws(() => parseManualQuota(bad), /只能填/);
  assert.deepEqual(quotaWindows({ quota: { remaining: 4527.02, limit: 6282, unit: '积分' } })[0].remaining, 4527.02);
});

test('a failed quota read keeps the last known number', async () => {
  const tmp = makeTmp();
  try {
    let out = '{"remaining":40,"limit":100,"unit":"积分"}';
    const manager = createAccountManager({
      dataDir: tmp,
      baseDir: tmp,
      config: { cliAccounts: { mock: { accounts: [{ id: 'default', quotaCommand: ['quota'] }] } } },
      spawnFn: async () => ({ code: 0, stdout: out, stderr: '' }),
    });
    const view = () => manager.listAccounts().clis.find(c => c.cli === 'mock').accounts[0];
    assert.equal((await manager.refreshQuota('mock')).ok, true);
    assert.equal(view().quotaWindows[0].remaining, 40);
    out = 'account not found';
    assert.equal((await manager.refreshQuota('mock')).ok, false);
    assert.equal(view().quotaWindows[0].remaining, 40);
    manager.setManualQuota('mock', 'default', '66%');
    assert.deepEqual([view().quotaWindows[0].remainingPct, view().quotaSource], [66, 'manual']);
    manager.setManualQuota('mock', 'default', '');
    assert.equal(view().quotaWindows.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const SAMPLE = {
  pc: 'old-pc',
  ui: { accessToken: 'SECRET-TOKEN' },
  projects: [{
    repo: 'org/app', displayName: '应用', branch: 'dev', setupCommand: ['npm', 'ci'], url: '/home/me/app.git', sshKeyPath: '/home/me/.ssh/id',
    roles: [{ id: 'dev-1', cli: 'copilot', model: 'm', workspaceDir: '/home/me/ws', cliHome: '/home/me/h', testCommand: ['npm', 'test'] }, { id: 'art', cli: 'doubao' }],
  }],
};

test('an exported file carries settings only, never keys or paths of the old computer', () => {
  const file = exportProjects(SAMPLE);
  assert.doesNotMatch(JSON.stringify(file), /SECRET|\/home\/me/);
  const back = readTransferFile(`\uFEFF${JSON.stringify(file)}`);
  assert.deepEqual(back.projects[0].roles.map(r => r.id), ['dev-1', 'art']);
  assert.throws(() => exportProjects(SAMPLE, ['org/none']), /没有可以导出/);
  assert.throws(() => readTransferFile('{"a":1}'), /不是从 Soloyard 导出/);
  assert.throws(() => readTransferFile({ ...file, version: 2 }), /更新/);
});

test('import preview names the missing tool, which can be swapped or left out', () => {
  const [project] = exportProjects(SAMPLE).projects;
  const [preview] = previewTransfer([project], { existing: [{ repo: 'org/app', roles: [{ id: 'art' }] }], usable: ['doubao', 'codex'] });
  assert.equal(preview.exists, true);
  assert.deepEqual(preview.roles.map(r => [r.id, r.hasCli, r.taken]), [['dev-1', false, false], ['art', true, true]]);
  assert.deepEqual([preview.setupCommand, preview.roles[0].testCommand], ['npm ci', 'npm test'], 'nothing that runs by itself stays hidden');
  const bare = withoutCommands(project);
  assert.deepEqual([bare.setupCommand, bare.roles[0].testCommand, bare.roles.length], [undefined, undefined, 2]);
  assert.throws(() => rolesFor(project, { usable: ['doubao'] }), /dev-1（copilot）/);
  const swapped = rolesFor(project, { usable: ['doubao', 'codex'], tools: { 'dev-1': 'codex' } });
  assert.deepEqual([swapped[0].cli, swapped[0].model], ['codex', ''], 'another tool does not know the old model name');
  assert.deepEqual(rolesFor(project, { usable: ['doubao'], tools: { 'dev-1': '' } }).map(r => r.id), ['art']);
});

test('removing a project clears only its own folders and is refused while it works', async () => {
  const tmp = makeTmp();
  try {
    const role = id => ({ id, cli: 'mock' });
    const runner = new FleetRunner({
      pc: 'pc-a', dataDir: path.join(tmp, 'data'), minFreeDiskGb: 0.01,
      projects: [{ repo: 'a/b', branch: 'dev', roles: [role('dev-1')] }, { repo: 'a/b-x', branch: 'dev', roles: [role('dev-1')] }],
    }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    const ws = n => path.join(runner.workspacesDir, n);
    for (const d of [ws('a_b-dev-1'), ws('a_b-x-dev-1'), path.join(runner.mirrorsDir, 'a_b.git'), path.join(runner.mirrorsDir, 'a_b-x.git')]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'f'), 'x');
    }
    runner.activeRuns.set('r1', { repo: 'a/b', task: 7, roleId: 'dev-1' });
    assert.throws(() => runner.removeProject('a/b'), /正在做 #7/);
    runner.activeRuns.clear();

    const { roles } = runner.removeProject('a/b');
    // Work that has not reached GitHub yet keeps the folder.
    fs.mkdirSync(path.dirname(runner.queueFile), { recursive: true });
    fs.writeFileSync(runner.queueFile, JSON.stringify([{ workspaceDir: ws('a_b-dev-1'), branch: 'task/1-e1' }]));
    assert.match(runner.cleanProjectFiles('a/b', roles).note, /没交上去/);
    assert.ok(fs.existsSync(ws('a_b-dev-1')));
    fs.writeFileSync(runner.queueFile, '[]');
    runner.cleanProjectFiles('a/b', roles);
    assert.deepEqual([fs.existsSync(ws('a_b-dev-1')), fs.existsSync(path.join(runner.mirrorsDir, 'a_b.git'))], [false, false]);
    assert.deepEqual([fs.existsSync(ws('a_b-x-dev-1')), fs.existsSync(path.join(runner.mirrorsDir, 'a_b-x.git'))], [true, true]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('moving a project adds it over there first, and never leaves it nowhere', async () => {
  const tmp = makeTmp();
  const servers = [];
  try {
    const adapters = path.join(tmp, 'adapters');
    fs.mkdirSync(adapters);
    fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: ['{prompt}'] }));
    const start = async (pc, nodeRole, projects, peers = []) => {
      const runner = new FleetRunner({
        pc, nodeRole, dataDir: path.join(tmp, pc), customAdaptersDir: adapters, minFreeDiskGb: 0.01, projects,
        ui: { accessToken: `tok-${pc}`, peers, remoteAccess: { enabled: true } },
      }, { baseDir: tmp, configPath: path.join(tmp, `${pc}.json`) });
      await runner.refreshDoctor();
      const ui = createUiServer({ runner, port: 0, host: '127.0.0.1', verifyRepoFn: async () => null });
      const { port } = await ui.listen(0, '127.0.0.1');
      servers.push(ui);
      return { runner, port };
    };
    const b = await start('pc-b', 'worker', []);
    const role = id => ({ id, cli: 'mock' });
    const a = await start('hub', 'hub', [{ repo: 'org/app', branch: 'dev', roles: [role('dev-1')] }], [{ id: 'pc-b', name: 'pc-b', url: `http://127.0.0.1:${b.port}`, token: 'tok-pc-b' }]);
    // No real repository behind it: reading the task list succeeds or fails as the test says.
    let readable = true;
    b.runner.evaluateRepo = async () => ({ skipped: false });
    const upsert = b.runner.upsertProject.bind(b.runner);
    b.runner.upsertProject = async p => ({ ...(await upsert(p)), syncError: readable ? null : '读不到' });
    const move = async body => {
      const res = await fetch(`http://127.0.0.1:${a.port}/api/projects/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'org/app', from: 'local', to: 'pc-b', ...body }) });
      return { status: res.status, data: await res.json() };
    };
    const roles = r => (r.config.projects.find(p => p.repo === 'org/app')?.roles ?? []).map(x => x.id);

    const plan = await move({});
    assert.equal(plan.status, 200, JSON.stringify(plan.data));
    assert.deepEqual([plan.data.to, plan.data.project.roles[0].hasCli, b.runner.config.projects.length], ['pc-b', true, 0], 'a preview changes nothing');

    a.runner.activeRuns.set('r1', { repo: 'org/app', task: 4, role: 'dev-1' });
    assert.match((await move({ dryRun: false })).data.error, /正在做 #4/);
    a.runner.activeRuns.clear();

    readable = false;
    assert.match((await move({ dryRun: false })).data.error, /读不到/);
    assert.deepEqual(roles(a.runner), ['dev-1'], 'still here after a failed move');

    readable = true;
    const done = await move({ dryRun: false });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual([roles(b.runner), a.runner.config.projects.length], [['dev-1'], 0]);
    assert.equal((await move({ dryRun: false })).status, 400, 'nothing left to move');
  } finally {
    for (const s of servers) await s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a paused computer still shows the current task list but starts nothing', async () => {
  const tmp = makeTmp();
  try {
    const bare = path.join(tmp, 'o.git');
    const seed = path.join(tmp, 'seed');
    gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    const push = text => {
      fs.writeFileSync(path.join(seed, 'plan.md'), text);
      gitExec(seed, ['add', '.']);
      gitExec(seed, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit', '-q', '-m', 'x']);
      gitExec(seed, ['push', '-q', 'origin', 'HEAD:dev']);
    };
    push('| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | 做登录页 | 代码 | 未做 | |\n');
    const runner = new FleetRunner({
      pc: 'pc-a', dataDir: path.join(tmp, 'data'), minFreeDiskGb: 0.01,
      projects: [{ repo: 'org/app', url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }] }],
    }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    runner.setPaused(true);
    await runner.evaluateRepo('org/app');
    assert.deepEqual(runner.getSnapshot().tasks.map(t => [t.id, t.title]), [[1, '做登录页']]);
    assert.equal(runner.activeRuns.size, 0);

    push('| 编号 | 任务 |\n|---|---|\n| 1 | x |\n');
    await runner.evaluateRepo('org/app').catch(() => {});
    assert.match(runner._evalErrors.get('org/app').message, /表头/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('commands in an imported file need a yes, and writing to a project is not for remote callers', async t => {
  const tmp = makeTmp();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const runner = new FleetRunner({ pc: 'a', dataDir: tmp, projects: [], ui: { accessToken: 'tok-1' } }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  runner.doctorReport = { clis: [{ name: 'mock', installed: true }] };
  runner.evaluateRepo = async () => ({ skipped: false });
  const asked = [];
  runner.prepareProject = async b => { asked.push(b.repo); return { files: [] }; };
  const ui = createUiServer({ runner, port: 0, host: '127.0.0.1', verifyRepoFn: async () => null });
  const { port } = await ui.listen(0, '127.0.0.1');
  try {
    const post = (route, body, headers = {}) => fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const file = { kind: 'agent-fleet-projects', version: 1, projects: [{ repo: 'org/app', setupCommand: ['sh', '-c', 'x'], roles: [{ id: 'dev-1', cli: 'mock', testCommand: ['npm', 'test'] }] }] };
    const bring = async more => {
      assert.equal((await post('/api/projects/import', { file, dryRun: false, projects: [{ repo: 'org/app', ...more }] })).status, 200);
      const p = runner.config.projects.find(x => x.repo === 'org/app');
      return [Boolean(p.setupCommand?.length), Boolean(p.roles[0].testCommand?.length)];
    };
    assert.deepEqual(await bring({}), [false, false]);
    assert.deepEqual(await bring({ commands: true }), [true, true]);

    const remote = { 'x-af-tunnel': '1', Authorization: 'Bearer tok-1' };
    for (const [route, body] of [['/api/config/project/prepare', { repo: 'org/app' }], ['/api/config/project', { repo: 'org/app', prepare: true }], ['/api/config/team-template', { label: 'x', roles: [] }]]) {
      assert.equal((await post(route, body, remote)).status, 403, route);
    }
    assert.deepEqual(asked, []);
    assert.equal((await post('/api/config/project/prepare', { repo: 'org/app' })).status, 200);
  } finally { await ui.close(); }
});
