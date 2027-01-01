import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewSelectionRole } from '../worker/lib/ai-review.mjs';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { recoveryAlert } from '../worker/lib/doctor.mjs';
import { toEnglish } from '../worker/lib/lang.mjs';
import { scanRecoveryWorkspaces } from '../worker/lib/maintenance.mjs';
import { buildWindowsScheduledTaskPs, chooseBestWindowsDataDir, WIN_TASK_NAME } from '../worker/lib/platform.mjs';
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

test('Windows interactive scheduled task script configures LogonType Interactive and escapes quotes', () => {
  const ps = buildWindowsScheduledTaskPs("C:\\Program Files\\Node's\\node.exe", 'C:\\Users\\a\\.agent-fleet\\bin\\agent-fleet.mjs', 'C:\\Users\\a\\.agent-fleet\\worker.json', { startNow: true });
  assert.match(ps, new RegExp(`-TaskName '${WIN_TASK_NAME}'`));
  assert.match(ps, /-LogonType Interactive/);
  assert.match(ps, /Node''s\\node\.exe/);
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

test('scanRecoveryWorkspaces and recoveryAlert report non-empty stale recovery dirs without deleting them', () => {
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
    assert.equal(scan.staleCount, 1);
    assert.equal(scan.dirs[0].name, '.recovery-old');
    assert.ok(fs.existsSync(path.join(full, 'keep.txt')), 'never deletes files');

    const alert = recoveryAlert(scan);
    assert.equal(alert?.code, 'recovery_leftovers');
    assert.equal(alert?.level, 'warn');
    assert.equal(toEnglish(alert.conclusion), '1 stale staging folder(s) are using 0GB of disk');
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
