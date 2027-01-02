import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewSelectionRole } from '../worker/lib/ai-review.mjs';
import { cancelCliLogin, getCliLoginStatus, needsManualLoginInput, startCliLogin, submitCliLoginInput } from '../worker/lib/cli-auth.mjs';
import { applyLocalCliDefaults, readCodexLocalDefaults } from '../worker/lib/cli-info.mjs';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { recoveryAlert } from '../worker/lib/doctor.mjs';
import { buildEnvelope, signEnvelope, verifyEnvelopeSignature } from '../worker/lib/envelope.mjs';
import { toEnglish } from '../worker/lib/lang.mjs';
import { scanRecoveryWorkspaces } from '../worker/lib/maintenance.mjs';
import { buildAutoStartSpec, buildWindowsScheduledTaskPs, chooseBestWindowsDataDir, resolveLiveDbusAddress, WIN_TASK_NAME } from '../worker/lib/platform.mjs';
import { getRepoVersion, readPackageVersion } from '../worker/lib/upgrade.mjs';
import { dispatchPlanTask, dispatchPlanTasksBatch, editPlanTask } from '../worker/lib/tasks-cli.mjs';
import { applyProjectUpsert } from '../worker/lib/config-store.mjs';
import { parseClaudeUsage, probeQuota } from '../worker/lib/quota.mjs';
import { loadAdapters } from '../worker/adapters/index.mjs';
import { hasBwrap, wrapSandbox } from '../worker/lib/platform.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer, summarizeAuditEntries } from '../worker/ui/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function httpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
        catch { resolve({ status: res.statusCode, body }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('Windows interactive scheduled task script configures headless wrapper with LogonType Interactive and escapes quotes', () => {
  const ps = buildWindowsScheduledTaskPs("C:\\Program Files\\Node's\\node.exe", 'C:\\Users\\a\\.agent-fleet\\bin\\agent-fleet.mjs', 'C:\\Users\\a\\.agent-fleet\\worker.json', { startNow: true });
  assert.match(ps, new RegExp(`-TaskName '${WIN_TASK_NAME}'`));
  assert.match(ps, /-LogonType Interactive/);
  assert.match(ps, /-WindowStyle Hidden/);
  assert.match(ps, /soloyard-launch\.ps1/);
  assert.match(ps, /-RedirectStandardOutput/);
  assert.match(ps, /Node''''s\\node\.exe/);
  assert.match(ps, /Start-ScheduledTask/);
  const noStart = buildWindowsScheduledTaskPs('node.exe', 'entry.mjs', 'cfg.json', { startNow: false });
  assert.doesNotMatch(noStart, /Start-ScheduledTask/);
});

test('chooseBestWindowsDataDir recommends the largest non-system drive only when system drive is tight', () => {
  assert.equal(chooseBestWindowsDataDir([{ name: 'C', freeGb: 10 }, { name: 'D', freeGb: 50 }]), 'D:\\soloyard-data');
  assert.equal(chooseBestWindowsDataDir([{ name: 'C', freeGb: 12 }, { name: 'D', freeGb: 40 }, { name: 'E', freeGb: 120 }]), 'E:\\soloyard-data');
  assert.equal(chooseBestWindowsDataDir([{ name: 'C', freeGb: 40 }, { name: 'D', freeGb: 200 }]), '');
  assert.equal(chooseBestWindowsDataDir([{ name: 'C', freeGb: 10 }, { name: 'D', freeGb: 20 }]), '');
  assert.equal(chooseBestWindowsDataDir([{ name: 'C', freeGb: 10 }]), '');
});

test('scanRecoveryWorkspaces and recoveryAlert suppress tiny old dirs and format MB/GB cleanly without deleting', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rec-'));
  try {
    fs.mkdirSync(path.join(tmp, '.recovery-empty'));
    const full = path.join(tmp, '.recovery-old');
    fs.mkdirSync(full, { recursive: true });
    fs.writeFileSync(path.join(full, 'keep.txt'), 'important');
    const oldTime = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(full, oldTime, oldTime);

    const scan = scanRecoveryWorkspaces(tmp);
    assert.equal(scan.count, 1);
    assert.equal(scan.staleCount, 0, 'tiny leftover under 50MB is not flagged stale');
    assert.equal(scan.dirs[0].name, '.recovery-old');
    assert.ok(fs.existsSync(path.join(full, 'keep.txt')), 'never deletes files');
    assert.equal(recoveryAlert(scan), null);

    const mbAlert = recoveryAlert({ count: 2, totalBytes: 60 * 1024 * 1024, totalGb: 0.06, staleCount: 1 });
    assert.equal(mbAlert?.code, 'recovery_leftovers');
    assert.equal(mbAlert?.level, 'warn');
    assert.equal(mbAlert?.conclusion, '旧暂存目录（2 个）共占 60MB 磁盘');
    assert.equal(toEnglish(mbAlert.conclusion), '2 stale staging folder(s) are using 60MB of disk');

    const smallAlert = recoveryAlert({ count: 1, totalBytes: 120 * 1024, totalGb: 0, staleCount: 1 });
    assert.equal(smallAlert?.conclusion, '旧暂存目录（1 个）占不到 1MB 磁盘');
    assert.equal(toEnglish(smallAlert.conclusion), '1 stale staging folder(s) are using under 1MB of disk');

    const gbAlert = recoveryAlert({ count: 1, totalBytes: 1.5 * 1024 ** 3, totalGb: 1.5, staleCount: 1 });
    assert.equal(gbAlert?.conclusion, '旧暂存目录（1 个）共占 1.5GB 磁盘');
    assert.equal(toEnglish(gbAlert.conclusion), '1 stale staging folder(s) are using 1.5GB of disk');

    assert.equal(recoveryAlert({ count: 0, totalGb: 0, staleCount: 0 }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reviewPolicy.fallbackOnCooldown persists and preserves reviewer fallbackClis independently of onFailure', () => {
  const cfg = { pc: 'main-pc', projects: [] };
  applyRelayUpdate(cfg, { reviewPolicy: { onFailure: 'retry', fallbackOnCooldown: true } });
  const clean = sanitizeWorkerConfig(cfg);
  assert.equal(clean.reviewPolicy.onFailure, 'retry');
  assert.equal(clean.reviewPolicy.fallbackOnCooldown, true);

  const role = { id: 'lead', cli: 'codex', fallbackClis: ['agy', 'gemini'] };
  const withCooldownFb = reviewSelectionRole(role, { reviewerCli: 'codex', onFailure: 'retry', fallbackOnCooldown: true });
  assert.deepEqual(withCooldownFb.fallbackClis, ['agy', 'gemini']);
  const withoutCooldownFb = reviewSelectionRole(role, { reviewerCli: 'codex', onFailure: 'retry', fallbackOnCooldown: false });
  assert.deepEqual(withoutCooldownFb.fallbackClis, []);
});

test('summarizeAuditEntries strips raw fields and scrubs secrets; /api/audit/summary allows remote Bearer auth', async () => {
  const raw = [
    { ts: '2027-01-01T10:00:00Z', event: 'evaluate_error', repo: 'o/r', task: 1, error: 'token=ghp_1234567890abcdef', detail: 'SECRET_CMD', command: 'git push', note: 'private' },
    { ts: '2027-01-01T10:01:00Z', event: 'task_review', repo: 'o/r', task: 1, role: 'lead', cli: 'codex', verdict: 'accept' },
  ];
  const sum = summarizeAuditEntries(raw);
  assert.equal(sum.count, 2);
  assert.deepEqual(sum.counts, { evaluate_error: 1, task_review: 1 });
  assert.ok(!('detail' in sum.entries[0]) && !('command' in sum.entries[0]) && !('note' in sum.entries[0]));
  assert.ok(!String(sum.entries[0].error).includes('ghp_1234567890abcdef'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-audit-sum-'));
  const cfgPath = path.join(tmp, 'worker.json');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'audit.log'), raw.map(o => JSON.stringify(o)).join('\n') + '\n');
  const cfg = { pc: 'peer-a', dataDir, ui: { enabled: true, host: '127.0.0.1', port: 0, accessToken: 'tok-123' }, projects: [] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const ui = createUiServer({ runner: { dataDir, config: cfg, baseDir: tmp }, configPath: cfgPath });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    const res = await httpGet(addr.port, '/api/audit/summary?limit=10', { Authorization: 'Bearer tok-123' });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.count, 2);
    assert.ok(!JSON.stringify(res.body).includes('SECRET_CMD'));
    assert.ok(!JSON.stringify(res.body).includes('ghp_1234567890abcdef'));
    const noAuth = await httpGet(addr.port, '/api/audit/summary');
    assert.equal(noAuth.status, 200, 'loopback allowed');
  } finally {
    await ui.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('export-public.mjs --dry-run excludes extensions/ and .env files and exits cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-exp-test-'));
  try {
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    fs.mkdirSync(path.join(src, 'extensions', 'signin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'index.js'), 'export default 1;\n');
    fs.writeFileSync(path.join(src, 'extensions', 'signin', 'a.js'), 'secret\n');
    fs.writeFileSync(path.join(src, '.env.local'), 'TOKEN=1\n');
    execFileSync('git', ['init', '-q', src]);
    execFileSync('git', ['-C', src, 'add', '.']);
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/export-public.mjs'), '--source', src, '--out', dst, '--dry-run'], { encoding: 'utf8' });
    assert.match(out, /Included: 1 files/);
    assert.match(out, /Excluded: 2 files/);
    assert.match(out, /extensions\//);
    assert.match(out, /Dry run complete/);
    assert.equal(fs.existsSync(dst), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store_offline updated wording translates cleanly to English', () => {
  assert.equal(
    toEnglish('已领的任务不受影响、做完的活不会丢；确认 zhang 开机、未休眠且联网后会自动恢复'),
    'Claimed tasks are unaffected and finished work will not be lost; it resumes once zhang is on, awake, and online',
  );
});

test('resolveLiveDbusAddress keeps valid addresses and recovers from stale /tmp dbus sockets via runtimeDir', { skip: process.platform === 'win32' }, async () => {
  assert.equal(resolveLiveDbusAddress('unix:path=/run/user/1000/bus', ''), 'unix:path=/run/user/1000/bus');
  assert.equal(resolveLiveDbusAddress('unix:path=/tmp/dbus-nonexistent-xyz,guid=abc', ''), 'unix:path=/tmp/dbus-nonexistent-xyz,guid=abc');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-dbus-'));
  const rtDir = path.join(tmp, 'rt');
  fs.mkdirSync(rtDir, { recursive: true });
  const sockPath = path.join(tmp, 'live.sock');
  const server = net.createServer();
  await new Promise(resolve => server.listen(sockPath, resolve));
  try {
    const liveAddr = `unix:path=${sockPath},guid=live123`;
    fs.writeFileSync(path.join(rtDir, 'bus-address'), `${liveAddr}\n`, 'utf8');
    assert.equal(resolveLiveDbusAddress('unix:path=/tmp/dbus-stale-missing,guid=old', rtDir), liveAddr);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildAutoStartSpec on Linux does not hardcode ephemeral /tmp/dbus-* into Environment=', { skip: process.platform !== 'linux' }, () => {
  const prev = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/tmp/dbus-ephemeral-test,guid=123';
  try {
    const spec = buildAutoStartSpec('/app/bin/agent-fleet.mjs', '/app/worker.json');
    assert.doesNotMatch(spec.content, /Environment="DBUS_SESSION_BUS_ADDRESS=/);
    assert.match(spec.content, /PassEnvironment=DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR DISPLAY/);
  } finally {
    if (prev === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = prev;
  }
});

test('startCliLogin detects manual authorization code prompt and submits input to stdin', async () => {
  assert.equal(needsManualLoginInput('Paste the authorization code (or full callback URL) and press enter:'), true);
  assert.equal(needsManualLoginInput('请粘贴授权码后按回车'), true);
  assert.equal(needsManualLoginInput('Sign in completed'), false);

  const script = [
    'process.stdout.write("Open URL https://example.com/auth\\nPaste the authorization code and press enter:\\n");',
    'process.stdin.setEncoding("utf8");',
    'let buf = "";',
    'process.stdin.on("data", chunk => {',
    '  buf += chunk;',
    '  if (buf.includes("\\n")) process.exit(buf.trim() === "test-auth-code-123" ? 0 : 2);',
    '});',
  ].join('');
  try {
    await startCliLogin({
      name: 'mock-auth',
      displayName: 'Mock Auth',
      bin: process.execPath,
      loginArgs: ['-e', script],
    });
    let snap = getCliLoginStatus();
    for (let i = 0; i < 40 && !snap.needsInput; i += 1) {
      await new Promise(r => setTimeout(r, 25));
      snap = getCliLoginStatus();
    }
    assert.equal(snap.state, 'running');
    assert.equal(snap.needsInput, true);
    assert.deepEqual(submitCliLoginInput('test-auth-code-123'), { ok: true });
    for (let i = 0; i < 40 && getCliLoginStatus().state === 'running'; i += 1) {
      await new Promise(r => setTimeout(r, 25));
    }
    const done = getCliLoginStatus();
    assert.equal(done.state, 'success');
    assert.equal(done.code, 0);
  } finally {
    cancelCliLogin();
  }
});

test('buildEnvelope preserves effort when set, omits it when empty, and signs cleanly', () => {
  const base = {
    runId: 'r-effort-1',
    task: 12,
    epoch: 1,
    status: 'done',
    role: 'dev-1',
    pc: 'box-a',
    cli: 'codex',
    model: 'gpt-5',
    startedAt: '2027-01-01T10:00:00.000Z',
    finishedAt: '2027-01-01T10:05:00.000Z',
  };
  const withEffort = buildEnvelope({ ...base, effort: 'high' });
  assert.equal(withEffort.effort, 'high');
  withEffort.signature = signEnvelope(withEffort, 'sec-1');
  assert.equal(verifyEnvelopeSignature(withEffort, 'sec-1').ok, true);

  const withoutEffort = buildEnvelope({ ...base, effort: '' });
  assert.equal('effort' in withoutEffort, false);
  withoutEffort.signature = signEnvelope(withoutEffort, 'sec-1');
  assert.equal(verifyEnvelopeSignature(withoutEffort, 'sec-1').ok, true);
});

test('readCodexLocalDefaults and applyLocalCliDefaults read top-level Codex defaults only', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-codex-cfg-'));
  try {
    fs.mkdirSync(path.join(tmp, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.codex', 'config.toml'), [
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "medium"',
      '[profiles.other]',
      'model = "should-be-ignored"',
      'model_reasoning_effort = "max"',
    ].join('\n'));
    assert.deepEqual(readCodexLocalDefaults(tmp), { model: 'gpt-6.3-astra', effort: 'medium' });

    const enriched = applyLocalCliDefaults('codex', [
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high'], effort: 'low' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
    ], { homeDir: tmp });
    assert.equal(enriched[0].isDefault, true);
    assert.equal(enriched[0].effort, 'medium');
    assert.equal(enriched[1].isDefault, undefined);

    const inserted = applyLocalCliDefaults('codex', [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }], { homeDir: tmp });
    assert.equal(inserted[0].id, 'gpt-6.3-astra');
    assert.equal(inserted[0].isDefault, true);
    assert.equal(inserted[0].effort, 'medium');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getRepoVersion and readPackageVersion include appVersion from package.json', () => {
  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(readPackageVersion(ROOT), pkgVer);
  const v = getRepoVersion(ROOT);
  assert.equal(v.appVersion, pkgVer);
  if (fs.existsSync(path.join(ROOT, '.git'))) {
    assert.equal(v.isGit, true);
    assert.match(String(v.sha), /^[0-9a-f]{7}$/);
  } else {
    assert.equal(v.isGit, false);
    assert.equal(v.sha, null);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ver-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '1.2.3-rc.1' }));
    const nonGit = getRepoVersion(tmp);
    assert.equal(nonGit.isGit, false);
    assert.equal(nonGit.sha, null);
    assert.equal(nonGit.appVersion, '1.2.3-rc.1');

    execFileSync('git', ['init', '-b', 'main', tmp], { stdio: 'ignore' });
    execFileSync('git', ['-C', tmp, 'add', 'package.json'], { stdio: 'ignore' });
    execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { stdio: 'ignore' });
    const withGit = getRepoVersion(tmp);
    assert.equal(withGit.isGit, true);
    assert.equal(withGit.branch, 'main');
    assert.match(String(withGit.sha), /^[0-9a-f]{7}$/);
    assert.equal(withGit.appVersion, '1.2.3-rc.1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatchPlanTask and editPlanTask reuse persistent plan-edit cache and heal corrupted cache', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-plan-cache-'));
  try {
    const bareDir = path.join(tmp, 'remote.git');
    const seedDir = path.join(tmp, 'seed');
    const dataDir = path.join(tmp, 'data');
    execFileSync('git', ['init', '--bare', '-b', 'dev', bareDir], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'dev', seedDir], { stdio: 'ignore' });
    fs.writeFileSync(path.join(seedDir, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n');
    execFileSync('git', ['-C', seedDir, 'add', 'plan.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'remote', 'add', 'origin', `file://${bareDir}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'push', '-q', 'origin', 'dev'], { stdio: 'ignore' });

    const url = `file://${bareDir}`;
    const added = await dispatchPlanTask({ repo: 'o/r', url, branch: 'dev', title: 'Cache task', dataDir });
    assert.equal(added.ok, true);
    assert.equal(added.id, 1);

    const cacheRoot = path.join(dataDir, 'plan-edit');
    const entries = fs.readdirSync(cacheRoot);
    assert.equal(entries.length, 1);
    const workDir = path.join(cacheRoot, entries[0]);
    const marker = path.join(workDir, '.git', 'af-reuse-marker');
    fs.writeFileSync(marker, 'ok');

    const dropped = await editPlanTask({ repo: 'o/r', url, branch: 'dev', id: 1, action: 'drop', note: 'test', dataDir });
    assert.equal(dropped.ok, true);
    assert.equal(dropped.status, '放弃');
    assert.equal(fs.existsSync(marker), true, 'expected persistent cache directory to be reused');

    // Corrupt cached .git/HEAD and confirm automatic self-heal via fresh clone
    fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'not-a-valid-ref\n');
    const restored = await editPlanTask({ repo: 'o/r', url, branch: 'dev', id: 1, action: 'restore', dataDir });
    assert.equal(restored.ok, true);
    assert.equal(restored.status, '未做');
    assert.equal(fs.existsSync(marker), false, 'expected corrupted cache to be replaced cleanly');
    assert.match(fs.readFileSync(path.join(workDir, 'plan.md'), 'utf8'), /放回/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FleetRunner.upsertProject skips blocking evaluateRepo for existing healthy project edits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-upsert-fast-'));
  try {
    const configPath = path.join(tmp, 'worker.json');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ pc: 'box-a', dataDir, projects: [] }));
    const runner = new FleetRunner({ configPath });

    let pendingResolve = null;
    let calls = 0;
    runner.evaluateRepo = () => {
      calls += 1;
      return new Promise(resolve => {
        pendingResolve = () => resolve({ decisions: [] });
      });
    };

    // 1. New project: must await evaluateRepo
    let newDone = false;
    const newPromise = runner.upsertProject({ repo: 'o/r', branch: 'dev', roles: [] }).then(r => { newDone = true; return r; });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(calls, 1);
    assert.equal(newDone, false);
    pendingResolve();
    const newRes = await newPromise;
    assert.equal(newRes.syncError, null);

    // 2. Existing healthy project edit (same branch/url): returns immediately without awaiting evaluateRepo
    let editDone = false;
    const editPromise = runner.upsertProject({ repo: 'o/r', branch: 'dev', displayName: 'Renamed', roles: [] }).then(r => { editDone = true; return r; });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(calls, 2);
    assert.equal(editDone, true);
    const editRes = await editPromise;
    assert.equal(editRes.syncError, null);
    pendingResolve();

    // 3. Branch changed: must await evaluateRepo again
    let branchDone = false;
    const branchPromise = runner.upsertProject({ repo: 'o/r', branch: 'main', roles: [] }).then(r => { branchDone = true; return r; });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(calls, 3);
    assert.equal(branchDone, false);
    pendingResolve();
    await branchPromise;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatchPlanTasksBatch appends multiple tasks with intra-batch deps in one commit and deduplicates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-batch-dispatch-'));
  try {
    const bareDir = path.join(tmp, 'remote.git');
    const seedDir = path.join(tmp, 'seed');
    const dataDir = path.join(tmp, 'data');
    execFileSync('git', ['init', '--bare', '-b', 'dev', bareDir], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'dev', seedDir], { stdio: 'ignore' });
    fs.writeFileSync(path.join(seedDir, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n');
    execFileSync('git', ['-C', seedDir, 'add', 'plan.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'remote', 'add', 'origin', `file://${bareDir}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'push', '-q', 'origin', 'dev'], { stdio: 'ignore' });

    const url = `file://${bareDir}`;
    const res1 = await dispatchPlanTasksBatch({
      repo: 'o/r',
      url,
      branch: 'dev',
      dataDir,
      tasks: [
        { title: 'Step A', idempotencyKey: 'g-1' },
        { title: 'Step B', afterIndices: [0], idempotencyKey: 'g-2' },
        { title: 'Step C', afterIndices: [0, 1], idempotencyKey: 'g-3' },
      ],
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.tasks.length, 3);
    assert.deepEqual(res1.tasks.map(t => t.id), [1, 2, 3]);
    assert.match(res1.tasks[1].row, /等 1/);
    assert.match(res1.tasks[2].row, /等 1、2/);

    // Verify only ONE new commit was pushed (init + 1 batch commit = 2 total)
    const count = execFileSync('git', ['--git-dir', bareDir, 'rev-list', '--count', 'dev'], { encoding: 'utf8' }).trim();
    assert.equal(count, '2');

    // Re-running with same idempotencyKeys deduplicates without creating a third commit
    const res2 = await dispatchPlanTasksBatch({
      repo: 'o/r',
      url,
      branch: 'dev',
      dataDir,
      tasks: [
        { title: 'Step A', idempotencyKey: 'g-1' },
        { title: 'Step B', afterIndices: [0], idempotencyKey: 'g-2' },
        { title: 'Step C', afterIndices: [0, 1], idempotencyKey: 'g-3' },
      ],
    });
    assert.equal(res2.pushed, false);
    assert.equal(res2.tasks.every(t => t.deduplicated), true);
    const countAfter = execFileSync('git', ['--git-dir', bareDir, 'rev-list', '--count', 'dev'], { encoding: 'utf8' }).trim();
    assert.equal(countAfter, '2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/peers/sync-projects skips unchanged projects and syncs changed ones', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-sync-skip-'));
  try {
    const upsertCalls = [];
    const peerRunner = {
      config: {
        pc: 'worker-a',
        ui: { accessToken: 'PEER_TOK' },
        projects: [
          { repo: 'org/same', displayName: 'Same', branch: 'dev', taskSource: 'markdown-plan', roles: [{ id: 'dev-1', cli: 'codex' }] },
          { repo: 'org/changed', displayName: 'Old', branch: 'dev', taskSource: 'markdown-plan', roles: [{ id: 'art-1', cli: 'doubao' }] },
        ],
      },
      dataDir: tmp,
      runtimeDir: tmp,
      getSanitizedConfig() { return { pc: 'worker-a', projects: this.config.projects }; },
      upsertProject(input) {
        upsertCalls.push(input.repo);
        return applyProjectUpsert(this.config, input);
      },
      getSnapshot() { return { pc: 'worker-a', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
    };
    const peerUi = createUiServer({ runner: peerRunner, requireAuthForAll: true });
    const peerAddr = await peerUi.listen(0, '127.0.0.1');

    const hubRunner = {
      config: {
        pc: 'hub',
        ui: {
          accessToken: 'HUB_TOK',
          peers: [{ id: 'worker-a', name: 'worker-a', url: `http://127.0.0.1:${peerAddr.port}`, token: 'PEER_TOK' }],
        },
        projects: [
          { repo: 'org/same', displayName: 'Same', branch: 'dev', taskSource: 'markdown-plan', roles: [] },
          { repo: 'org/changed', displayName: 'New Name', branch: 'main', taskSource: 'markdown-plan', roles: [] },
        ],
      },
      dataDir: tmp,
      runtimeDir: tmp,
      getSnapshot() { return { pc: 'hub', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
    };
    const hubUi = createUiServer({ runner: hubRunner });
    const hubAddr = await hubUi.listen(0, '127.0.0.1');

    try {
      const res = await fetch(`http://127.0.0.1:${hubAddr.port}/api/peers/sync-projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.peersOk, 1);
      const byRepo = Object.fromEntries(body.results[0].projects.map(p => [p.repo, p]));
      assert.equal(byRepo['org/same'].action, 'unchanged');
      assert.equal(byRepo['org/changed'].action, 'updated');
      assert.deepEqual(upsertCalls, ['org/changed']);
    } finally {
      await hubUi.close();
      await peerUi.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseClaudeUsage and probeQuota(claude) parse OAuth usage windows and handle 401 cleanly', async () => {
  const parsed = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: '2027-01-02T07:00:00Z' },
    seven_day: { utilization: 13, resets_at: '2027-01-08T00:00:00Z' },
    seven_day_sonnet: { utilization: 5, resets_at: '2027-01-08T00:00:00Z' },
    seven_day_opus: { utilization: 20, resets_at: '2027-01-08T00:00:00Z' },
    extra_usage: { is_enabled: true, utilization: 25, monthly_limit: 100, used_credits: 25 },
  }, { plan: 'pro' });
  assert.equal(parsed.plan, 'pro');
  assert.equal(parsed.windows.length, 5);
  assert.equal(parsed.windows[0].remainingPct, 67);
  assert.equal(parsed.windows[1].remainingPct, 87);
  assert.equal(parsed.windows[2].group, 'Sonnet');
  assert.equal(parsed.windows[3].group, 'Opus');
  assert.equal(parsed.windows[4].label, '额外额度');
  assert.equal(parsed.windows[4].remaining, 75);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-claude-quota-'));
  try {
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'sk-ant-oat01-mock', subscriptionType: 'max' },
    }));
    let seenUrl = '';
    let seenHeaders = null;
    const okOut = await probeQuota('claude', {
      bin: '/bin/true',
      sandboxOpts: { cliHome: tmp },
      fetchFn: async (u, opts) => {
        seenUrl = u;
        seenHeaders = opts.headers;
        return { ok: true, json: async () => ({ five_hour: { utilization: 10, resets_at: '2027-01-02T09:00:00Z' } }) };
      },
    });
    assert.equal(seenUrl, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(seenHeaders.Authorization, 'Bearer sk-ant-oat01-mock');
    assert.equal(seenHeaders['anthropic-beta'], 'oauth-2025-04-20');
    assert.match(seenHeaders['User-Agent'], /^claude-code\//);
    assert.equal(okOut.plan, 'max');
    assert.equal(okOut.windows[0].remainingPct, 90);

    const errOut = await probeQuota('claude', {
      bin: '/bin/true',
      sandboxOpts: { cliHome: tmp },
      fetchFn: async () => ({ ok: false, status: 401 }),
    });
    assert.equal(errOut, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadAdapters includes built-in claude and wrapSandbox exposes .claude only when activeCli is claude', async () => {
  const adapters = await loadAdapters();
  const claude = adapters.get('claude');
  assert.ok(claude, 'expected built-in claude adapter');
  assert.equal(claude.displayName, 'Claude Code');
  const cmd = claude.buildCommand({ bin: 'claude', prompt: 'hi', model: 'sonnet', effort: 'high' });
  assert.ok(cmd.args.includes('--output-format'));
  assert.ok(cmd.args.includes('json'));
  assert.ok(cmd.args.includes('--model'));
  assert.ok(cmd.args.includes('sonnet'));
  assert.ok(cmd.args.includes('--effort'));
  assert.ok(cmd.args.includes('high'));

  if (hasBwrap()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-claude-bwrap-'));
    try {
      const home = path.join(tmp, 'home');
      const workdir = path.join(tmp, 'work');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(workdir, { recursive: true });
      fs.writeFileSync(path.join(home, '.claude.json'), '{}');

      const other = wrapSandbox('/bin/true', [], { workdir, homeDir: home, useBwrap: true, activeCli: 'codex' }).args.join(' ');
      assert.match(other, /--tmpfs \S*\.claude(\s|$)/);
      assert.match(other, /--ro-bind \/dev\/null \S*\.claude\.json/);

      const self = wrapSandbox('/bin/true', [], { workdir, homeDir: home, useBwrap: true, activeCli: 'claude' }).args.join(' ');
      assert.match(self, /--bind \S*\.claude(\s|$)/);
      assert.match(self, /--bind \S*\.claude\.json/);
      assert.doesNotMatch(self, /--tmpfs \S*\.claude(\s|$)/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
