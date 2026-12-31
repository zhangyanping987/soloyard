import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gitExec, tryClaim } from '../worker/lib/git-engine.mjs';
import {
  finishQuotaWait,
  pendingQuotaWaits,
  protectManualWait,
  protectedQuotaWaits,
  recordQuotaWait,
  reserveCodexResume,
} from '../worker/lib/quota-wait.mjs';
import { parkQuotaClaim } from '../worker/lib/git-engine.mjs';
import { spawnProcess } from '../worker/lib/platform.mjs';

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-wait-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  const workspaceDir = path.join(dataDir, 'draft');
  const mirrorPath = path.join(dataDir, 'mirror.git');
  gitExec(dataDir, ['init', '-q', '-b', 'dev', workspaceDir]);
  const draft = path.join(workspaceDir, 'example.txt');
  fs.writeFileSync(draft, 'base');
  gitExec(workspaceDir, ['add', '.']);
  gitExec(workspaceDir, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base']);
  const baseSha = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
  gitExec(dataDir, ['clone', '-q', '--bare', workspaceDir, mirrorPath]);
  fs.writeFileSync(draft, 'staged');
  gitExec(workspaceDir, ['add', 'example.txt']);
  fs.writeFileSync(draft, 'local edit');
  fs.writeFileSync(path.join(workspaceDir, 'new.txt'), 'new work');
  const now = Date.now();
  const run = { repo: 'org/sample', task: 4, role: 'dev', pc: 'test', cli: 'codex',
    accountId: 'one', model: 'sample', runId: 'original', workspaceDir };
  const entry = { threadId: '01234567-89ab-7cde-8123-456789abcdef', failedAtMs: now - 60000, limitIds: ['codex'], baseSha };
  assert.equal(recordQuotaWait(dataDir, run, entry), true);
  assert.equal(recordQuotaWait(dataDir, run, entry), false);
  const claim = await tryClaim(mirrorPath, run.task, { ...run, runId: 'next' });
  const current = { ...run, eligible: true, runId: 'next', claimSha: claim.sha, baseSha };
  const window = { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor(now / 1000) + 400 };
  const sample = { accountId: run.accountId, model: run.model, sampledAtMs: now - 1000,
    result: { rateLimits: { primary: window, secondary: { ...window, windowDurationMins: 10080 } } } };
  return { dataDir, mirrorPath, run, current, sample, exit: { runId: run.runId, confirmed: true, closedAtMs: now - 50000 },
    prompt: 'continue', clock: () => now };
}

test('restart reloads the wait, concurrent triggers reserve once and keep staged, untracked and unstaged changes', async t => {
  const ctx = await fixture(t);
  assert.equal(pendingQuotaWaits(ctx.dataDir)[0].runId, 'original');
  const attempts = await Promise.all([reserveCodexResume(ctx), reserveCodexResume(ctx)]);
  assert.equal(attempts.filter(a => a.status === 'reserved').length, 1);
  assert.equal((await reserveCodexResume(ctx)).status, 'already_reserved');
  assert.deepEqual(pendingQuotaWaits(ctx.dataDir), []);
  const dir = ctx.run.workspaceDir;
  assert.equal(gitExec(dir, ['show', ':example.txt']), 'staged');
  assert.equal(fs.readFileSync(path.join(dir, 'example.txt'), 'utf8'), 'local edit');
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'new work');
});

test('missing process close, lost lease, offline machine or changed task cannot launch', async t => {
  const ctx = await fixture(t);
  for (const [patch, reason] of [
    [{ exit: null }, 'exit_unconfirmed'],
    [{ exit: { ...ctx.exit, confirmed: false } }, 'exit_unconfirmed'],
    [{ current: { ...ctx.current, eligible: false } }, 'task_changed'],
    [{ current: { ...ctx.current, claimSha: 'other' } }, 'claim_changed'],
    [{ mirrorPath: path.join(ctx.dataDir, 'missing') }, 'offline'],
  ]) assert.equal((await reserveCodexResume({ ...ctx, ...patch })).reason, reason);
  assert.equal(pendingQuotaWaits(ctx.dataDir).length, 1);
});

test('a new negative reading invalidates older positive evidence across a reload', async t => {
  const ctx = await fixture(t);
  const negative = structuredClone(ctx.sample);
  negative.result.rateLimits.primary.usedPercent = 100;
  negative.sampledAtMs += 300;
  assert.equal((await reserveCodexResume({ ...ctx, sample: negative })).reason, 'limit_reached');
  assert.equal((await reserveCodexResume(ctx)).reason, 'replayed_sample');
  ctx.sample.sampledAtMs += 500;
  assert.equal((await reserveCodexResume(ctx)).status, 'reserved');
});

test('two new processes compete for a persisted wait and only one mock continuation runs its checks', async t => {
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const ctx = await fixture(t);
  const probe = path.join(ctx.dataDir, 'probe.mjs');
  const config = path.join(ctx.dataDir, 'fixture.json');
  fs.writeFileSync(config, JSON.stringify(ctx));
  fs.writeFileSync(probe, `
    import fs from 'node:fs';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import { pendingQuotaWaits, reserveCodexResume } from '${new URL('../worker/lib/quota-wait.mjs', import.meta.url).href}';
    const ctx = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    if (pendingQuotaWaits(ctx.dataDir).length) {
      const result = await reserveCodexResume(ctx);
      if (result.status === 'reserved') {
        assert.equal(result.args.at(-3), '01234567-89ab-7cde-8123-456789abcdef');
        assert.equal(fs.readFileSync(path.join(ctx.run.workspaceDir, 'example.txt'), 'utf8'), 'local edit');
        fs.appendFileSync(path.join(ctx.dataDir, 'mock-results'), 'passed\\n');
      }
    }
  `);
  const launch = () => promisify(execFile)(process.execPath, [probe, config], { timeout: 20000 });
  await Promise.all([launch(), launch()]);
  await launch();
  assert.equal(fs.readFileSync(path.join(ctx.dataDir, 'mock-results'), 'utf8'), 'passed\n');
});

test('parked claims reserve once, manual protection blocks dispatch, and finish clears pending wait', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-wait-park-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  const workspaceDir = path.join(dataDir, 'draft');
  const mirrorPath = path.join(dataDir, 'mirror.git');
  gitExec(dataDir, ['init', '-q', '-b', 'dev', workspaceDir]);
  fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'base');
  gitExec(workspaceDir, ['add', '.']);
  gitExec(workspaceDir, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base']);
  const baseSha = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
  gitExec(dataDir, ['clone', '-q', '--bare', workspaceDir, mirrorPath]);
  const now = Date.now();
  const run = {
    repo: 'org/park', task: 9, role: 'dev-1', pc: 'test', cli: 'codex',
    accountId: 'one', model: 'gpt-5-codex', runId: 'orig-9', workspaceDir,
  };
  recordQuotaWait(dataDir, run, {
    threadId: '01234567-89ab-7cde-8123-456789abcdef',
    failedAtMs: now - 5000,
    limitIds: ['codex'],
    baseSha,
  });
  const active = await tryClaim(mirrorPath, run.task, { ...run, runId: 'orig-9' });
  const parked = await parkQuotaClaim(mirrorPath, run.task, { ...run, runId: 'orig-9', expectedSha: active.sha });
  assert.equal(parked.acquired, true);
  const window = { usedPercent: 5, windowDurationMins: 300, resetsAt: Math.floor(now / 1000) + 600 };
  const sample = {
    accountId: run.accountId,
    model: run.model,
    sampledAtMs: now - 500,
    result: { rateLimits: { primary: window, secondary: { ...window, windowDurationMins: 10080 } } },
  };
  const res = await reserveCodexResume({
    dataDir,
    run,
    exit: { runId: 'orig-9', confirmed: true, closedAtMs: now - 4000 },
    current: { parked: true, eligible: true, repo: run.repo, task: run.task, baseSha, runId: 'next-9', claimSha: parked.sha },
    sample,
    prompt: 'continue parked',
    mirrorPath,
    clock: () => now,
  });
  assert.equal(res.status, 'reserved');
  finishQuotaWait(dataDir, run);
  assert.equal(protectedQuotaWaits(dataDir).length, 0);

  const manualRun = { ...run, task: 10, runId: 'manual-10' };
  protectManualWait(dataDir, manualRun, { reason: 'session_missing' });
  assert.equal(protectedQuotaWaits(dataDir).length, 1);
  assert.equal(pendingQuotaWaits(dataDir).length, 0);
  finishQuotaWait(dataDir, manualRun);
  assert.equal(protectedQuotaWaits(dataDir).length, 0);
});

test('spawnProcess reports onClose timestamp on normal close but not on timeout', async () => {
  let closedNormal = null;
  const okRes = await spawnProcess(process.execPath, ['-e', 'process.exit(0)'], {
    timeoutMs: 5000,
    onClose: ts => { closedNormal = ts; },
  });
  assert.equal(okRes.code, 0);
  assert.equal(Number.isSafeInteger(closedNormal), true);

  let closedTimeout = null;
  const toRes = await spawnProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    timeoutMs: 150,
    onClose: ts => { closedTimeout = ts; },
  });
  assert.equal(toRes.timedOut, true);
  assert.equal(closedTimeout, null);
});
