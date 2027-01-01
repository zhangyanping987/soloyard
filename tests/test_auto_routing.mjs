import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeWhenIdle, waitForRuns, writeMockCli } from './mock-cli-fixture.mjs';
import {
  deduplicateAccountSnapshots,
  evaluateAutoRouting,
  resolveCandidateCost,
  sanitizeAutoDecision,
} from '../worker/lib/auto-router.mjs';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { inspectModelSelection, resolveModelPolicy } from '../worker/lib/model-policy.mjs';
import { probeQuota } from '../worker/lib/quota.mjs';
import { prepareQuotaResume } from '../worker/lib/quota-dispatch.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';
import { gitExec, readClaim, tryClaim } from '../worker/lib/git-engine.mjs';
import { createMarkdownPlanSource } from '../worker/sources/markdown-plan.mjs';
import { appendPlanTask } from '../worker/lib/tasks-cli.mjs';
import { runTask } from '../worker/task-executor.mjs';
import { createSimpleAdapter } from '../worker/adapters/base.mjs';

function mockProbeSandbox(homeDir) {
  const linux = process.platform === 'linux';
  const backend = linux ? 'bwrap' : 'docker';
  const program = `/mock/${backend}`;
  return {
    program,
    options: {
      useBwrap: true,
      sandboxBackend: linux ? 'auto' : 'container',
      containerConfig: { runtime: 'docker', image: 'fleet-test:local' },
      findBinaryFn: name => (name === backend ? program : null),
      homeDir,
      gpuDevices: [],
    },
  };
}

function makeAdapter(name, extra = {}) {
  return {
    name,
    builtin: true,
    supportsModel: true,
    detect: () => ({ installed: true, bin: `/mock/${name}`, version: '1.0' }),
    ...extra,
  };
}

function baseCtx(overrides = {}) {
  const now = Date.parse('2030-06-01T12:00:00Z');
  const codex = makeAdapter('codex');
  const gemini = makeAdapter('gemini');
  return {
    now,
    config: {
      autoRouting: { enabled: true, minJudged: 3 },
      modelProfiles: {
        codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'auto', fallbackModels: [] },
        gemini: { models: ['gemini-2.5-pro', 'gemini-2.5-flash'], defaultModel: '', fallbackModels: [] },
      },
      quotaPolicy: { preferExpiring: false, reservedClis: [], expiresAt: {} },
    },
    project: { repo: 'org/app', branch: 'dev' },
    role: { id: 'dev-1', cli: 'codex', fallbackClis: ['gemini'] },
    task: { id: 1, title: 'Implement security auth refactor', note: '', reviewMode: 'step' },
    adapters: new Map([['codex', codex], ['gemini', gemini]]),
    doctorClis: [
      { name: 'codex', status: 'ready', bin: '/mock/codex', installed: true },
      { name: 'gemini', status: 'ready', bin: '/mock/gemini', installed: true },
    ],
    accountSnapshots: [
      {
        cli: 'codex', pc: 'pc-a', accountId: 'acct-raw-secret-1', accountFingerprint: 'fp-codex-1',
        status: 'ready_code', quotaUpdatedAtMs: now - 60_000,
        quotaWindows: [{ id: '5h', remainingPct: 80 }, { id: '7d', remainingPct: 60 }],
      },
      {
        cli: 'gemini', pc: 'pc-a', accountId: 'acct-raw-secret-2', accountFingerprint: 'fp-gemini-1',
        status: 'ready_code', quotaUpdatedAtMs: now - 60_000,
        quotaWindows: [{ id: '5h', remainingPct: 40 }, { id: '7d', remainingPct: 40 }],
      },
    ],
    ...overrides,
  };
}

test('explicit task/role/project/cli models, default/native locks and quota resumes are never overridden', () => {
  const ctx = baseCtx();
  // Quota resume is always locked.
  const resumed = evaluateAutoRouting({ ...ctx, isQuotaResume: true });
  assert.equal(resumed.action, 'locked');
  assert.equal(resumed.lockedBy, 'quota_resume');
  assert.equal(resumed.selected, null);

  // Explicit locks at every precedence level win over auto.
  for (const [label, patch] of [
    ['task', { task: { ...ctx.task, model: 'o4-mini' } }],
    ['role', { role: { ...ctx.role, model: 'o4-mini' } }],
    ['project', { project: { ...ctx.project, modelDefaults: { codex: 'o4-mini' } } }],
    ['cli', { config: { ...ctx.config, modelProfiles: { ...ctx.config.modelProfiles, codex: { models: ['o4-mini'], defaultModel: 'o4-mini', fallbackModels: [] } } } }],
    ['task-default', { task: { ...ctx.task, model: 'default' } }],
    ['native-unset', { config: { ...ctx.config, modelProfiles: { codex: { models: ['gpt-5-codex'], defaultModel: '', fallbackModels: [] } } } }],
  ]) {
    const res = evaluateAutoRouting({ ...ctx, ...patch });
    assert.equal(res.action, 'locked', label);
    assert.equal(res.selected, null, label);
  }

  // When Auto is disabled, resolveModelPolicy treats 'auto' as native default.
  const adapter = ctx.adapters.get('codex');
  assert.equal(inspectModelSelection({ config: ctx.config, project: ctx.project, role: ctx.role, task: ctx.task, adapter }).mode, 'auto');
  assert.deepEqual(resolveModelPolicy({
    config: { ...ctx.config, autoRouting: { enabled: false } },
    project: ctx.project,
    role: ctx.role,
    task: ctx.task,
    adapter,
  }), { model: undefined, source: 'native' });
});

test('same account across multiple machines is deduplicated, never summed, and cooling blocks the pool', () => {
  const now = Date.parse('2030-06-01T12:00:00Z');
  const pools = deduplicateAccountSnapshots([
    { cli: 'codex', pc: 'pc-a', accountId: 'secret-a', accountFingerprint: 'shared-fp', status: 'ready_code', quotaUpdatedAtMs: now - 30_000, quotaWindows: [{ id: '5h', remainingPct: 60 }, { id: '7d', remainingPct: 70 }] },
    { cli: 'codex', pc: 'pc-b', accountId: 'secret-b', accountFingerprint: 'shared-fp', status: 'ready_code', quotaUpdatedAtMs: now - 20_000, quotaWindows: [{ id: '5h', remainingPct: 50 }, { id: '7d', remainingPct: 65 }] },
  ], { now });
  assert.equal(pools.length, 1);
  assert.equal(pools[0].deduplicated, true);
  assert.equal(pools[0].minRemainingPct, 50, 'must take conservative min, NEVER sum 60+50=110');
  assert.equal(pools[0].windows['5h'], 50);
  assert.equal(pools[0].windows['7d'], 65);
  assert.doesNotMatch(JSON.stringify(pools), /shared-fp|secret-a|secret-b/);

  // Cooling/exhausted on one machine blocks the shared account across machines.
  const blocked = deduplicateAccountSnapshots([
    { cli: 'codex', pc: 'pc-a', accountFingerprint: 'shared-fp', status: 'ready_code', quotaUpdatedAtMs: now - 30_000, quotaWindows: [{ id: '5h', remainingPct: 80 }] },
    { cli: 'codex', pc: 'pc-b', accountFingerprint: 'shared-fp', status: 'rate_limited', coolingDown: true, quotaUpdatedAtMs: now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 0 }] },
  ], { now });
  assert.equal(blocked[0].quotaState, 'exhausted');
  assert.equal(blocked[0].minRemainingPct, 0);

  // Conflicting fresh readings mark quota unknown conservatively.
  const conflict = deduplicateAccountSnapshots([
    { cli: 'codex', pc: 'pc-a', accountFingerprint: 'shared-fp', status: 'ready_code', quotaUpdatedAtMs: now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 90 }] },
    { cli: 'codex', pc: 'pc-b', accountFingerprint: 'shared-fp', status: 'ready_code', quotaUpdatedAtMs: now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 20 }] },
  ], { now });
  assert.equal(conflict[0].windowConflict, true);
  assert.equal(conflict[0].quotaState, 'unknown');
});

test('two quota windows: exhausted secondary excludes candidate; bottleneck window governs ranking', () => {
  const ctx = baseCtx();
  ctx.accountSnapshots = [
    { cli: 'codex', pc: 'pc-a', accountFingerprint: 'fp-c', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 95 }, { id: '7d', remainingPct: 0 }] },
    { cli: 'gemini', pc: 'pc-a', accountFingerprint: 'fp-g', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 90 }, { id: '7d', remainingPct: 35 }] },
  ];
  const res = evaluateAutoRouting(ctx);
  assert.equal(res.excluded.some(e => e.cli === 'codex' && e.reason === 'quota_exhausted'), true);
  assert.equal(res.selected.cli, 'gemini');
  assert.equal(res.selected.minRemainingPct, 35);
});

test('unknown/stale quota is conservative; unknown cost is labeled unknown and never treated as free', () => {
  const ctx = baseCtx();
  ctx.accountSnapshots = [
    { cli: 'codex', pc: 'pc-a', accountFingerprint: 'fp-c', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 60 * 60_000, quotaWindows: [{ id: '5h', remainingPct: 100 }] },
    { cli: 'gemini', pc: 'pc-a', accountFingerprint: 'fp-g', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 10_000, quotaWindows: [{ id: '5h', remainingPct: 50 }] },
  ];
  const res = evaluateAutoRouting(ctx);
  assert.equal(res.selected.cli, 'gemini');
  const codexCand = res.candidates.find(c => c.cli === 'codex');
  assert.equal(codexCand.quotaState, 'unknown');
  assert.equal(codexCand.cost.known, false);
  assert.equal(codexCand.cost.display, '未知');
  assert.equal(codexCand.cost.amount, null);

  const knownCost = resolveCandidateCost({
    cli: 'codex',
    model: 'gpt-5-codex',
    modelStats: { 'codex:gpt-5-codex': { usage: { runs: 4, costs: { USD: 0.8 } } } },
  });
  assert.equal(knownCost.known, true);
  assert.equal(knownCost.currency, 'USD');
  assert.equal(knownCost.amount, 0.2);
});

test('insufficient historical samples are listed separately and get zero quality bonus', () => {
  const ctx = baseCtx({
    modelStats: {
      'codex:gpt-5-codex': { judged: 1, firstPass: 1, runs: 1, blocked: 0 },
      'gemini:gemini-2.5-pro': { judged: 5, firstPass: 5, runs: 5, blocked: 0 },
    },
  });
  const res = evaluateAutoRouting(ctx);
  assert.equal(res.insufficientSample.some(s => s.cli === 'codex' && s.model === 'gpt-5-codex' && s.judged === 1), true);
  assert.equal(res.candidates.find(c => c.model === 'gpt-5-codex').qualityStatus, 'insufficient_sample');
  assert.equal(res.candidates.find(c => c.model === 'gpt-5-codex').qualityBonus, 0);
  assert.equal(res.candidates.find(c => c.model === 'gemini-2.5-pro').qualityStatus, 'confident');
  assert.equal(res.selected.model, 'gemini-2.5-pro');
});

test('disabled, reserved, cooling, access_blocked, resource limits, budget and conflict all exclude cleanly', () => {
  const ctx = baseCtx();
  const excl = evaluateAutoRouting({
    ...ctx,
    disabledClis: ['codex'],
    config: { ...ctx.config, quotaPolicy: { reservedClis: ['gemini'] } },
  });
  assert.equal(excl.action, 'wait');
  assert.equal(excl.selected, null);
  assert.equal(excl.excluded.some(e => e.cli === 'codex' && e.reason === 'disabled'), true);
  assert.equal(excl.excluded.some(e => e.cli === 'gemini' && e.reason === 'reserved'), true);

  const blocked = evaluateAutoRouting({
    ...ctx,
    cliCooldownReasons: new Map([['codex', { blocked: true }]]),
    cliCooldowns: new Map([['gemini', ctx.now + 60_000]]),
  });
  assert.equal(blocked.action, 'wait');
  assert.equal(blocked.excluded.some(e => e.cli === 'codex' && e.reason === 'access_blocked'), true);
  assert.equal(blocked.excluded.some(e => e.cli === 'gemini' && e.reason === 'cooling_down'), true);

  const capFail = evaluateAutoRouting({ ...ctx, task: { ...ctx.task, needs: ['unity'] }, capabilities: ['code'] });
  assert.equal(capFail.action, 'wait');
  assert.equal(capFail.excluded.every(e => e.reason === 'missing_capability'), true);

  const slotFail = evaluateAutoRouting({ ...ctx, limits: { total: 1 }, activeRuns: [{ cli: 'other', slots: {} }] });
  assert.equal(slotFail.action, 'wait');
  assert.equal(slotFail.excluded.every(e => e.reason === 'slots_full'), true);

  const budgetFail = evaluateAutoRouting({ ...ctx, budgetCheck: { ok: false } });
  assert.equal(budgetFail.action, 'wait');
  assert.equal(budgetFail.excluded.every(e => e.reason === 'budget_exceeded'), true);

  const conflictFail = evaluateAutoRouting({ ...ctx, conflictCheck: { ok: false, reason: 'path_conflict' } });
  assert.equal(conflictFail.action, 'wait');
  assert.equal(conflictFail.excluded.every(e => e.reason === 'conflict'), true);
});

test('deterministic output regardless of input order and zero secret leakage in sanitized decision', () => {
  const ctxA = baseCtx();
  const ctxB = baseCtx({
    accountSnapshots: [...ctxA.accountSnapshots].reverse(),
    role: { ...ctxA.role, cli: 'codex', fallbackClis: ['gemini'] },
  });
  const a = sanitizeAutoDecision(evaluateAutoRouting(ctxA));
  const b = sanitizeAutoDecision(evaluateAutoRouting(ctxB));
  assert.deepEqual(a.selected, b.selected);
  assert.deepEqual(a.candidates.map(c => `${c.cli}:${c.model}:${c.score}`), b.candidates.map(c => `${c.cli}:${c.model}:${c.score}`));
  assert.doesNotMatch(JSON.stringify(a), /acct-raw-secret|fp-codex-1|fp-gemini-1/);
});

test('autoRouting config defaults off, validates strictly, preserves siblings and preview API is read-only', async t => {
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/worker.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.autoRouting.properties.enabled.default, false);
  assert.equal(sanitizeWorkerConfig({}).autoRouting.enabled, false);
  assert.equal(sanitizeWorkerConfig({}).autoRouting.minJudged, 3);

  const cfg = { quotaPolicy: { preferExpiring: true, resumeCodex: true }, autoRouting: { enabled: false, minJudged: 3 } };
  assert.throws(() => applyRelayUpdate(structuredClone(cfg), { autoRouting: { enabled: 'yes' } }));
  assert.throws(() => applyRelayUpdate(structuredClone(cfg), { autoRouting: { minJudged: 0 } }));
  applyRelayUpdate(cfg, { autoRouting: { enabled: true } });
  assert.equal(cfg.autoRouting.enabled, true);
  assert.equal(cfg.autoRouting.minJudged, 3);
  assert.equal(cfg.quotaPolicy.resumeCodex, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-auto-api-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const configPath = path.join(tmp, 'worker.json');
  const initial = {
    pc: 'auto-test',
    dataDir: path.join(tmp, 'data'),
    trigger: { mode: 'direct' },
    projects: [{ repo: 'org/app', ownMerging: true, branch: 'dev', roles: [{ id: 'dev-1', cli: 'codex', fallbackClis: ['gemini'] }] }],
    modelProfiles: { codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'auto', fallbackModels: [] } },
    autoRouting: { enabled: false, minJudged: 3 },
  };
  fs.writeFileSync(configPath, JSON.stringify(initial, null, 2));
  const runner = new FleetRunner(structuredClone(initial), { baseDir: tmp, configPath });
  runner.adapters = new Map([['codex', makeAdapter('codex')], ['gemini', makeAdapter('gemini')]]);
  runner.doctorReport = { ok: true, capabilities: ['code'], clis: [{ name: 'codex', status: 'ready', bin: '/mock/codex', installed: true }, { name: 'gemini', status: 'ready', bin: '/mock/gemini', installed: true }] };
  runner.tasksCache = [{ id: 1, repo: 'org/app', title: 'Auth refactor', status: 'todo', assignee: 'dev-1' }];

  const ui = createUiServer({ runner, port: 0, configPath });
  const addr = await ui.listen(0, '127.0.0.1');
  t.after(() => ui.close());

  const res = await fetch(`http://127.0.0.1:${addr.port}/api/routing/preview?repo=org/app&task=1&role=dev-1`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.decision.active, true);
  assert.equal(body.decision.enabled, false);
  assert.equal(body.decision.wouldApply, false);
  assert.ok(body.decision.selected);
  assert.equal(runner.activeRuns.size, 0, 'preview must be strictly read-only');
});

test('pinned exhausted account waits even when sibling account is healthy; switchAccount & fallback CLI work without leaking IDs', () => {
  const ctx = baseCtx();
  const pinnedEmpty = evaluateAutoRouting({
    ...ctx,
    role: { id: 'dev-1', cli: 'codex', model: 'auto', accountId: 'empty' },
    resolvedAccounts: { codex: { id: 'empty', pinned: true, accountKey: '' } },
    accountSnapshots: [
      { cli: 'codex', pc: 'pc-a', accountId: 'empty', status: 'rate_limited', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 0 }, { id: '7d', remainingPct: 0 }] },
      { cli: 'codex', pc: 'pc-a', accountId: 'full', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 80 }, { id: '7d', remainingPct: 60 }] },
    ],
  });
  assert.equal(pinnedEmpty.action, 'wait');
  assert.equal(pinnedEmpty.selected, null);
  assert.equal(pinnedEmpty.excluded.some(e => e.cli === 'codex' && e.reason === 'quota_exhausted'), true);

  // With fallback CLI gemini available, primary pinned empty is excluded and gemini is chosen.
  const withFallback = evaluateAutoRouting({
    ...ctx,
    role: { id: 'dev-1', cli: 'codex', model: 'auto', accountId: 'empty', fallbackClis: ['gemini'] },
    resolvedAccounts: {
      codex: { id: 'empty', pinned: true, accountKey: '' },
      gemini: { id: 'g-active', pinned: false, accountKey: '' },
    },
    accountSnapshots: [
      { cli: 'codex', pc: 'pc-a', accountId: 'empty', status: 'rate_limited', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 0 }] },
      { cli: 'codex', pc: 'pc-a', accountId: 'full', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 90 }] },
      { cli: 'gemini', pc: 'pc-a', accountId: 'g-active', status: 'ready_code', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 45 }] },
    ],
  });
  assert.equal(withFallback.selected.cli, 'gemini');
  assert.equal(withFallback.selected.minRemainingPct, 45);
  assert.doesNotMatch(JSON.stringify(sanitizeAutoDecision(withFallback)), /g-active|"empty"|"full"/);

  // Unpinned role switching active account changes resolvedAccounts target cleanly.
  const switched = evaluateAutoRouting({
    ...ctx,
    role: { id: 'dev-1', cli: 'codex', model: 'auto' },
    resolvedAccounts: { codex: { id: 'full', pinned: false, accountKey: '' } },
    accountSnapshots: [
      { cli: 'codex', pc: 'pc-a', accountId: 'empty', isActive: false, status: 'rate_limited', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 0 }] },
      { cli: 'codex', pc: 'pc-a', accountId: 'full', isActive: true, status: 'ready_code', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 75 }] },
    ],
  });
  assert.equal(switched.selected.cli, 'codex');
  assert.equal(switched.selected.minRemainingPct, 75);
});

test('two real FleetRunners share verified peer routing snapshots via HTTP without summing or leaking identities', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-auto-peers-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sharedFp = 'ab'.repeat(32);
  const project = { repo: 'org/app', branch: 'dev', roles: [{ id: 'dev-1', cli: 'codex', model: 'auto' }] };

  const cfgB = {
    pc: 'pc-b',
    dataDir: path.join(tmp, 'data-b'),
    trigger: { mode: 'direct' },
    ui: { accessToken: 'tok-peer-b' },
    projects: [project],
    modelProfiles: { codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'auto', fallbackModels: [] } },
    autoRouting: { enabled: true },
  };
  const runnerB = new FleetRunner(cfgB, { baseDir: tmp });
  runnerB.adapters = new Map([['codex', makeAdapter('codex')]]);
  runnerB.doctorReport = { ok: true, capabilities: ['code'], clis: [{ name: 'codex', status: 'ready', bin: '/mock/codex', installed: true }] };
  runnerB.accountManager.recordAccountFingerprint('codex', 'default', sharedFp);
  runnerB.accountManager.recordRunUsage('codex', 'default', { ok: false, rateLimited: true, cooldownMs: 600_000 });
  const uiB = createUiServer({ runner: runnerB, port: 0 });
  const addrB = await uiB.listen(0, '127.0.0.1');
  t.after(() => uiB.close());

  const cfgA = {
    pc: 'pc-a',
    dataDir: path.join(tmp, 'data-a'),
    trigger: { mode: 'direct' },
    ui: { peers: [{ id: 'pc-b', name: 'PC-B', url: `http://127.0.0.1:${addrB.port}`, token: 'tok-peer-b' }] },
    projects: [project],
    modelProfiles: { codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'auto', fallbackModels: [] } },
    autoRouting: { enabled: true },
  };
  const runnerA = new FleetRunner(cfgA, { baseDir: tmp });
  runnerA.adapters = new Map([['codex', makeAdapter('codex')]]);
  runnerA.doctorReport = { ok: true, capabilities: ['code'], clis: [{ name: 'codex', status: 'ready', bin: '/mock/codex', installed: true }] };
  runnerA.accountManager.recordAccountFingerprint('codex', 'default', sharedFp);
  runnerA.accountManager.recordCredits('codex', 'default', null, '', { remaining: 80, limit: 100, unit: '%' });
  runnerA.tasksCache = [{ id: 1, repo: 'org/app', title: 'Auth refactor', status: 'todo', assignee: 'dev-1' }];
  const uiA = createUiServer({ runner: runnerA, port: 0 });
  const addrA = await uiA.listen(0, '127.0.0.1');
  t.after(() => uiA.close());

  // Wire snapshot response must never expose raw accountFingerprint or raw accountId.
  const wireRes = await fetch(`http://127.0.0.1:${addrB.port}/api/routing/snapshots`, {
    headers: { Authorization: 'Bearer tok-peer-b' },
  });
  assert.equal(wireRes.status, 200);
  const wireText = await wireRes.text();
  assert.doesNotMatch(wireText, new RegExp(sharedFp));
  assert.doesNotMatch(wireText, /"accountId"/);

  // Case A: pc-b is rate-limited on the shared account -> pc-a preview blocks dispatch.
  const prevA = await (await fetch(`http://127.0.0.1:${addrA.port}/api/routing/preview?repo=org/app&task=1&role=dev-1`)).json();
  assert.equal(prevA.decision.action, 'wait');
  assert.equal(prevA.decision.selected, null);
  assert.equal(prevA.decision.excluded.some(e => e.cli === 'codex' && e.reason === 'quota_exhausted'), true);
  assert.doesNotMatch(JSON.stringify(prevA), new RegExp(sharedFp));

  // Case B: both healthy (pc-a 80%, pc-b 50%) -> conservative min 50%, NEVER summed 130%.
  const nowIso = new Date().toISOString();
  runnerA.setPeerRoutingSnapshots('pc-b', [{
    cli: 'codex', pc: 'pc-b', accountKey: runnerB.accountManager.getAccountRoutingKey('codex', 'default'),
    identityVerified: true, status: 'ready_code', quotaUpdatedAt: nowIso, quotaWindows: [{ id: '5h', remainingPct: 50 }],
  }]);
  runnerA.getAccountsStatus = () => ({
    clis: [{ cli: 'codex', accounts: [{ id: 'default', enabled: true, isActive: true, status: 'ready_code', quotaUpdatedAt: nowIso, quotaWindows: [{ id: '5h', remainingPct: 80 }] }] }],
  });
  const decB = runnerA._previewAutoRouting({ project, role: project.roles[0], task: runnerA.tasksCache[0], preview: true });
  assert.equal(decB.selected.deduplicated, true);
  assert.equal(decB.selected.identityVerified, true);
  assert.equal(decB.selected.minRemainingPct, 50);
});

const MOCK_CODEX_IDENTITY_SCRIPT = `
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.MOCK_ID_STATE, 'utf8'));
if (args[0] === 'app-server') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: { userAgent: 'mock' } }));
    else if (method === 'initialized') continue;
    else if (method === 'config/read') console.log(JSON.stringify({ id, result: { config: { model_provider: null } } }));
    else if (method === 'account/read') {
      console.log(JSON.stringify({
        id,
        result: {
          account: { type: 'chatgpt', email: 'mock@example.invalid' },
          userId: state.userId || 'user-same',
          workspaceRouting: { chatgptAccountId: state.workspaceId || 'ws-same', backendOrigin: 'https://example.invalid' },
        },
      }));
    } else if (method === 'account/rateLimits/read') {
      const nowSec = Math.floor(Date.now() / 1000);
      console.log(JSON.stringify({
        id,
        result: {
          rateLimits: {
            limitId: 'codex',
            primary: { usedPercent: state.primaryUsed ?? 10, windowDurationMins: 300, resetsAt: nowSec + 3600 },
            secondary: { usedPercent: state.secondaryUsed ?? 10, windowDurationMins: 10080, resetsAt: nowSec + 86400 },
            rateLimitReachedType: null,
          },
        },
      }));
    }
  }
  process.exit(0);
}
fs.appendFileSync(state.logFile, JSON.stringify({ kind: 'exec', args }) + '\\n');
fs.writeFileSync('ok.txt', 'done');
console.log('Completed.');
process.exit(0);
`;

async function setupIdentityFleet(t, { resumeCodex = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-auto-id-'));
  const runners = [];
  removeWhenIdle(t, root, runners);
  const origin = path.join(root, 'origin');
  const bare = path.join(root, 'remote.git');
  gitExec(root, ['init', '-q', '-b', 'dev', origin]);
  fs.writeFileSync(path.join(origin, 'plan.md'), appendPlanTask('', { title: 'Auto task', assignee: 'dev-1' }).content);
  gitExec(origin, ['add', '.']);
  gitExec(origin, ['-c', 'user.name=T', '-c', 'user.email=t@l', 'commit', '-qm', 'init']);
  gitExec(root, ['clone', '--bare', '-q', origin, bare]);

  const script = path.join(root, 'mock-codex.mjs');
  const stateFile = path.join(root, 'state.json');
  const logFile = path.join(root, 'events.jsonl');
  fs.writeFileSync(script, MOCK_CODEX_IDENTITY_SCRIPT);
  const bin = writeMockCli(script);
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(stateFile, JSON.stringify({ logFile, userId: 'user-same', workspaceId: 'ws-same', primaryUsed: 20, secondaryUsed: 10 }));
  const prevState = process.env.MOCK_ID_STATE;
  const prevKey = process.env.OPENAI_API_KEY;
  const prevBase = process.env.OPENAI_BASE_URL;
  process.env.MOCK_ID_STATE = stateFile;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  t.after(() => {
    if (prevState === undefined) delete process.env.MOCK_ID_STATE; else process.env.MOCK_ID_STATE = prevState;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prevBase;
  });

  const setState = patch => {
    const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }));
  };
  const readExecCount = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length;
  const adapter = {
    ...createSimpleAdapter({ name: 'codex', displayName: 'OpenAI Codex CLI', binaries: [bin], lazyAuth: true, buildArgs: ({ prompt, model }) => ['exec', '--json', ...(model ? ['--model', model] : []), prompt] }),
    detect: () => ({ installed: true, bin, version: 'mock' }),
  };
  const project = { repo: 'org/id-demo', url: bare, ownMerging: true, branch: 'dev', roles: [{ id: 'dev-1', cli: 'codex', model: 'auto' }] };
  const make = (pc, dir) => {
    const r = new FleetRunner({
      pc,
      dataDir: path.join(root, dir),
      useBwrap: false,
      minFreeDiskGb: 0,
      projects: [project],
      modelProfiles: { codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'auto', fallbackModels: [] } },
      quotaPolicy: { resumeCodex },
      autoRouting: { enabled: true },
    }, { baseDir: root });
    runners.push(r);
    r.adapters = new Map([['codex', adapter]]);
    r.doctorReport = { ok: true, capabilities: ['code'], clis: [{ name: 'codex', status: 'ready', bin, installed: true }], alerts: [], environment: { freeDiskGb: 100 } };
    return r;
  };
  const runnerA = make('pc-a', 'data-a');
  const runnerB = make('pc-b', 'data-b');
  return { root, bare, project, bin, adapter, runnerA, runnerB, setState, readExecCount };
}

test('first Auto dispatch verifies Codex identity without pre-seeding, handles different accounts and logout/re-login', async t => {
  for (const resumeCodex of [false, true]) {
    const f = await setupIdentityFleet(t, { resumeCodex });
    const uiB = createUiServer({ runner: f.runnerB, port: 0 });
    const addrB = await uiB.listen(0, '127.0.0.1');
    t.after(() => uiB.close());
    f.runnerA.config.ui = { peers: [{ id: 'pc-b', url: `http://127.0.0.1:${addrB.port}` }] };

    // Same account without any pre-seeded fingerprint: A reads 80%, B reads 0%.
    f.setState({ userId: 'same-user', workspaceId: 'same-ws', primaryUsed: 20, secondaryUsed: 10 });
    assert.equal((await f.runnerA.accountManager.refreshQuota('codex', 'default', { bin: f.bin })).ok, true);
    f.setState({ userId: 'same-user', workspaceId: 'same-ws', primaryUsed: 100, secondaryUsed: 10 });
    assert.equal((await f.runnerB.accountManager.refreshQuota('codex', 'default', { bin: f.bin })).ok, true);
    assert.ok(f.runnerA.accountManager.getAccountRoutingKey('codex', 'default'));
    assert.equal(f.runnerA.accountManager.getAccountRoutingKey('codex', 'default'), f.runnerB.accountManager.getAccountRoutingKey('codex', 'default'));

    await f.runnerA.evaluateRepo(null);
    await waitForRuns(f.runnerA);
    assert.equal(f.readExecCount(), 0, `resumeCodex=${resumeCodex}: shared exhausted account must block dispatch`);
  }

  // Different accounts do NOT falsely block each other.
  const diff = await setupIdentityFleet(t, { resumeCodex: false });
  const uiB2 = createUiServer({ runner: diff.runnerB, port: 0 });
  const addrB2 = await uiB2.listen(0, '127.0.0.1');
  t.after(() => uiB2.close());
  diff.runnerA.config.ui = { peers: [{ id: 'pc-b', url: `http://127.0.0.1:${addrB2.port}` }] };
  diff.setState({ userId: 'user-a', workspaceId: 'ws-a', primaryUsed: 15, secondaryUsed: 10 });
  await diff.runnerA.accountManager.refreshQuota('codex', 'default', { bin: diff.bin });
  diff.setState({ userId: 'user-b', workspaceId: 'ws-b', primaryUsed: 100, secondaryUsed: 10 });
  await diff.runnerB.accountManager.refreshQuota('codex', 'default', { bin: diff.bin });
  assert.notEqual(diff.runnerA.accountManager.getAccountRoutingKey('codex', 'default'), diff.runnerB.accountManager.getAccountRoutingKey('codex', 'default'));
  diff.setState({ userId: 'user-a', workspaceId: 'ws-a', primaryUsed: 15, secondaryUsed: 10 });
  const evDiff = await diff.runnerA.evaluateRepo(null);
  assert.equal(evDiff.decisions.some(d => d.action === 'dispatch'), true);
  await waitForRuns(diff.runnerA);
  assert.equal(diff.readExecCount(), 1);

  // Logout & re-login clears stale quota/cooldown from the old identity.
  const prevKey = diff.runnerA.accountManager.getAccountRoutingKey('codex', 'default');
  diff.runnerA.accountManager.recordRunUsage('codex', 'default', { ok: false, rateLimited: true, cooldownMs: 600_000 });
  diff.runnerA.accountManager.recordAccountFingerprint('codex', 'default', 'cd'.repeat(32));
  const afterKey = diff.runnerA.accountManager.getAccountRoutingKey('codex', 'default');
  assert.notEqual(afterKey, prevKey);
  const snapAfter = diff.runnerA.accountManager.listRoutingSnapshots({ clis: diff.runnerA.doctorReport.clis, pc: 'pc-a' })[0];
  assert.equal(snapAfter.coolingDown, false);
  assert.equal(snapAfter.quota, null);
});

test('unverified local identity waits conservatively when a peer reports exhausted quota on the same CLI', () => {
  const ctx = baseCtx();
  const res = evaluateAutoRouting({
    ...ctx,
    localPc: 'pc-a',
    role: { id: 'dev-1', cli: 'codex', model: 'auto' },
    resolvedAccounts: { codex: { id: 'default', pinned: false, accountKey: '' } },
    accountSnapshots: [
      { cli: 'codex', pc: 'pc-a', accountId: 'default', isActive: true, status: 'ready_code', quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 80 }] },
      { cli: 'codex', pc: 'pc-b', accountKey: 'ef'.repeat(32), status: 'rate_limited', coolingDown: true, quotaUpdatedAtMs: ctx.now - 1000, quotaWindows: [{ id: '5h', remainingPct: 0 }] },
    ],
  });
  assert.equal(res.action, 'wait');
  assert.equal(res.selected, null);
  assert.equal(res.excluded.some(e => e.cli === 'codex' && e.reason === 'identity_unverified_peer_exhausted'), true);
});

test('account changed after route safely releases own unused claim without touching replacement claims and alerts on failure', async t => {
  const f = await setupIdentityFleet(t);
  const source = createMarkdownPlanSource();
  const insp = await f.runnerA.inspectRepo(f.project);
  const task = insp.parsed.tasks[0];

  // Case 1: un-acquired claim -> pre-claim check refuses cleanly, zero execs, no remote claim, pc-b can immediately claim.
  await runTask(f.runnerA, f.project, f.project.roles[0], task, insp.mirrorPath, source,
    { adapter: f.adapter, bin: f.bin }, { runId: 'changed-pre', autoRoute: { accountId: 'previous', model: 'o4-mini' } });
  assert.equal(f.readExecCount(), 0);
  assert.equal((await readClaim(insp.mirrorPath, 1)).exists, false);

  // Case 2: preAcquiredClaim owned by this runId -> safely released so pc-b can claim immediately.
  const ownClaim = await tryClaim(insp.mirrorPath, 1, { pc: 'pc-a', role: 'dev-1', runId: 'changed-own' });
  assert.equal(ownClaim.acquired, true);
  await runTask(f.runnerA, f.project, f.project.roles[0], task, insp.mirrorPath, source,
    { adapter: f.adapter, bin: f.bin }, { runId: 'changed-own', preAcquiredClaim: ownClaim, autoRoute: { accountId: 'previous', model: 'o4-mini' } });
  assert.equal(f.readExecCount(), 0);
  assert.equal((await readClaim(insp.mirrorPath, 1)).exists, false);
  const pcBClaim = await tryClaim((await f.runnerB.inspectRepo(f.project)).mirrorPath, 1, { pc: 'pc-b', role: 'dev-1', runId: 'other-run' });
  assert.equal(pcBClaim.acquired, true);

  // Case 3: preAcquiredClaim already replaced on remote -> NEVER delete the replacement claim.
  await runTask(f.runnerA, f.project, f.project.roles[0], task, insp.mirrorPath, source,
    { adapter: f.adapter, bin: f.bin }, { runId: 'changed-stale', preAcquiredClaim: { acquired: true, sha: '0'.repeat(40), epoch: 1 }, autoRoute: { accountId: 'previous', model: 'o4-mini' } });
  const stillThere = await readClaim(insp.mirrorPath, 1);
  assert.equal(stillThere.exists, true);
  assert.equal(stillThere.claim.runId, 'other-run');

  // Case 4: release failure emits alert and writes audit record.
  await runTask(f.runnerA, f.project, f.project.roles[0], task, path.join(f.root, 'missing-mirror.git'), source,
    { adapter: f.adapter, bin: f.bin }, { runId: 'changed-err', preAcquiredClaim: { acquired: true, sha: pcBClaim.sha, epoch: 1 }, autoRoute: { accountId: 'previous', model: 'o4-mini' } });
  const audit = fs.readFileSync(path.join(f.runnerA.dataDir, 'audit.log'), 'utf8');
  assert.match(audit, /auto_route_claim_release_failed/);
});

test('Auto isolates role.cliHome scopes for identity, quota and execution in both directions', async t => {
  for (const exhausted of [true, false]) {
    const f = await setupIdentityFleet(t, { resumeCodex: false });
    const roleHome = path.join(f.root, 'role-home-dedicated');
    fs.mkdirSync(roleHome);
    const role = { id: 'dev-1', cli: 'codex', model: 'auto', cliHome: roleHome };
    f.project.roles = [role];
    const script = path.join(f.root, 'mock-codex.mjs');
    const rpcLog = path.join(f.root, 'rpc-home.jsonl');
    const patched = fs.readFileSync(script, 'utf8')
      .replace("userId: state.userId || 'user-same',",
        "userId: process.env.HOME.endsWith('role-home-dedicated') ? 'role-user' : 'system-user',")
      .replace("usedPercent: state.primaryUsed ?? 10,",
        `usedPercent: process.env.HOME.endsWith('role-home-dedicated') ? ${exhausted ? 100 : 10} : ${exhausted ? 10 : 100},`)
      .replace("else if (method === 'account/rateLimits/read') {",
        `else if (method === 'account/rateLimits/read') { fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ roleHome: process.env.HOME.endsWith('role-home-dedicated') }) + '\\n');`)
      .replace("fs.appendFileSync(state.logFile, JSON.stringify({ kind: 'exec', args }) + '\\n');",
        "fs.appendFileSync(state.logFile, JSON.stringify({ kind: 'exec', roleHome: process.env.HOME.endsWith('role-home-dedicated'), args }) + '\\n');");
    fs.writeFileSync(script, patched);

    await f.runnerA.evaluateRepo(null);
    await waitForRuns(f.runnerA);
    const reads = fs.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(reads.length > 0 && reads.every(r => r.roleHome === true), 'quota probe must run in role.cliHome');
    assert.equal(f.readExecCount(), exhausted ? 0 : 1);
    if (!exhausted) {
      const execEvents = fs.readFileSync(path.join(f.root, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(execEvents[0].roleHome, true, 'execution must run in role.cliHome');
    }
  }
});

test('distinct role.cliHome dirs do not collide, fallback CLI ignores role.cliHome, and runTask rejects changed cliHome', async t => {
  const f = await setupIdentityFleet(t, { resumeCodex: false });
  const homeA = path.join(f.root, 'home-a');
  const homeB = path.join(f.root, 'home-b');
  fs.mkdirSync(homeA);
  fs.mkdirSync(homeB);
  const roleA = { id: 'dev-a', cli: 'codex', fallbackClis: ['gemini'], model: 'auto', cliHome: homeA };
  const roleB = { id: 'dev-b', cli: 'codex', model: 'auto', cliHome: homeB };

  const ctxA = f.runnerA._buildProbeContext('codex', { role: roleA });
  const ctxB = f.runnerA._buildProbeContext('codex', { role: roleB });
  const ctxGemini = f.runnerA._buildProbeContext('gemini', { role: roleA });
  assert.match(ctxA.scopeAccountId, /^home:[a-f0-9]{16}$/);
  assert.match(ctxB.scopeAccountId, /^home:[a-f0-9]{16}$/);
  assert.notEqual(ctxA.scopeAccountId, ctxB.scopeAccountId);
  assert.equal(ctxA.scopeAccountId === 'default', false);
  assert.equal(ctxGemini.effectiveCliHome, null, 'fallback CLI must not inherit primary role.cliHome');
  assert.equal(ctxGemini.scopeAccountId, 'default');

  f.runnerA.accountManager.recordAccountFingerprint('codex', ctxA.scopeAccountId, 'aa'.repeat(32));
  f.runnerA.accountManager.recordAccountFingerprint('codex', ctxB.scopeAccountId, 'bb'.repeat(32));
  assert.notEqual(
    f.runnerA.accountManager.getAccountRoutingKey('codex', ctxA.scopeAccountId),
    f.runnerA.accountManager.getAccountRoutingKey('codex', ctxB.scopeAccountId)
  );
  const sanitized = sanitizeAutoDecision({
    active: true, enabled: true, wouldApply: true, action: 'select', reason: 'best',
    selected: { cli: 'codex', model: 'gpt-5-codex', accountId: ctxA.scopeAccountId, cliHome: homeA },
    candidates: [{ cli: 'codex', model: 'gpt-5-codex', cliHome: homeA }],
    accountPools: [{ cli: 'codex', cliHome: homeA }],
  });
  assert.doesNotMatch(JSON.stringify(sanitized), /home-a|cliHome/);

  // runTask must refuse to start if autoRoute.cliHome no longer matches the role's effective cliHome.
  const source = createMarkdownPlanSource();
  const insp = await f.runnerA.inspectRepo(f.project);
  const task = insp.parsed.tasks[0];
  await runTask(f.runnerA, f.project, roleA, task, insp.mirrorPath, source,
    { adapter: f.adapter, bin: f.bin }, { runId: 'home-changed', autoRoute: { accountId: 'default', cliHome: homeB, model: 'gpt-5-codex' } });
  assert.equal(f.readExecCount(), 0);
  assert.equal((await readClaim(insp.mirrorPath, 1)).exists, false);
});

test('Auto identity/quota probes sanitize inherited env and route through wrapSandbox', async t => {
  const f = await setupIdentityFleet(t, { resumeCodex: false });
  const script = path.join(f.root, 'mock-codex.mjs');
  const envLog = path.join(f.root, 'probe-env.jsonl');
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8')
    .replace("const { id, method } = JSON.parse(line);",
      `const { id, method } = JSON.parse(line); if (method === 'account/read' || method === 'account/rateLimits/read') fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ method, hasGitCount: Object.hasOwn(process.env, 'GIT_CONFIG_COUNT'), hasGhToken: Object.hasOwn(process.env, 'GITHUB_TOKEN') }) + '\\n');`));
  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevToken = process.env.GITHUB_TOKEN;
  process.env.GIT_CONFIG_COUNT = '0';
  process.env.GITHUB_TOKEN = 'synthetic-marker';
  try {
    await f.runnerA._ensureAutoAccountIdentity(f.project.roles[0]);
  } finally {
    if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevCount;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevToken;
  }
  const rows = fs.readFileSync(envLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(rows.some(r => r.method === 'account/read'));
  assert.ok(rows.some(r => r.method === 'account/rateLimits/read'));
  assert.ok(rows.every(r => !r.hasGitCount && !r.hasGhToken));

  // Verify probeQuota sanitizes env and invokes the configured sandbox for agy.
  let captured = null;
  const sandbox = mockProbeSandbox(f.root);
  await probeQuota('agy', {
    bin: '/mock/agy',
    cwd: f.root,
    env: { ...process.env, GIT_CONFIG_COUNT: '0', GITHUB_TOKEN: 'synthetic-marker' },
    sandboxOpts: sandbox.options,
    spawnFn: async (cmd, args, opts) => {
      captured = { cmd, args, opts };
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(captured.cmd, sandbox.program);
  assert.equal(Object.hasOwn(captured.opts.env, 'GIT_CONFIG_COUNT'), false);
  assert.equal(Object.hasOwn(captured.opts.env, 'GITHUB_TOKEN'), false);
});

test('peer routing snapshots retain briefly on disconnect, expire after TTL, and refresh after reconnect', async t => {
  const f = await setupIdentityFleet(t, { resumeCodex: false });
  async function servePeer() {
    const ui = createUiServer({ runner: f.runnerB, port: 0 });
    const addr = await ui.listen(0, '127.0.0.1');
    t.after(() => {
      if (ui.server.listening) return ui.close();
    });
    f.runnerA.config.ui = { peers: [{ id: 'pc-b', url: `http://127.0.0.1:${addr.port}` }] };
    return ui;
  }
  f.setState({ primaryUsed: 100 });
  await f.runnerB.accountManager.refreshQuota('codex', 'default', { bin: f.bin });
  const ui1 = await servePeer();
  const pull = () => f.runnerA.refreshPeerRoutingSnapshots({ force: true });
  const pct = snaps => snaps.find(s => s.cli === 'codex')?.quotaWindows?.[0]?.remainingPct;
  assert.equal(pct(await pull()), 0);
  await ui1.close();
  assert.equal(pct(await pull()), 0, 'retain last snapshot briefly during short disconnect');
  f.runnerA._peerRoutingSnapshots.get('pc-b').at -= 121_000;
  assert.equal((await pull()).length, 0, 'expire stale snapshot past TTL');
  f.setState({ primaryUsed: 30 });
  await f.runnerB.accountManager.refreshQuota('codex', 'default', { bin: f.bin });
  await servePeer();
  assert.equal(pct(await pull()), 70, 'refresh after peer reconnects');
});

test('Auto isolates post-execution quota failures to role.cliHome scope without cooling default or triggering autoFailover', async t => {
  for (const resumeCodex of [false, true]) {
    const f = await setupIdentityFleet(t, { resumeCodex });
    const roleHome = path.join(f.root, 'role-home-quota');
    fs.mkdirSync(roleHome);
    const role = { id: 'dev-1', cli: 'codex', model: 'auto', cliHome: roleHome };
    const defaultRole = { id: 'dev-default', cli: 'codex', model: 'auto' };
    f.project.roles = [role];
    f.runnerA.config.multiAccount = true;
    f.runnerA.config.cliAccounts = {
      codex: {
        activeAccountId: 'default',
        autoFailover: true,
        accounts: [
          { id: 'default', mode: 'system', enabled: true, priority: 1 },
          { id: 'backup', mode: 'isolated', enabled: true, priority: 2 },
        ],
      },
    };
    const script = path.join(f.root, 'mock-codex.mjs');
    const patched = fs.readFileSync(script, 'utf8')
      .replace("userId: state.userId || 'user-same',",
        "userId: process.env.HOME.endsWith('role-home-quota') ? 'role-user' : 'default-user',")
      .replace("console.log('Completed.');\nprocess.exit(0);",
        `console.log(JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-4333-8444-555555555555' }));
console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'You hit your usage limit' } }));
process.exit(1);`);
    fs.writeFileSync(script, patched);

    f.setState({ primaryUsed: 20, secondaryUsed: 10 });
    assert.equal((await f.runnerA.accountManager.refreshQuota('codex', 'default', { bin: f.bin })).ok, true);
    const normalKey = f.runnerA.accountManager.getAccountRoutingKey('codex', 'default');
    assert.ok(normalKey);
    const roleScopeId = f.runnerA._buildProbeContext('codex', { role }).scopeAccountId;

    await f.runnerA.evaluateRepo(null);
    await waitForRuns(f.runnerA);
    assert.equal(f.readExecCount(), 1);

    const snaps = f.runnerA.getRoutingSnapshots().filter(s => s.cli === 'codex');
    const system = snaps.find(s => s.accountId === 'default');
    const job = snaps.find(s => s.accountId === roleScopeId);
    assert.ok(system && job);
    assert.deepEqual({
      defaultKeyUnchanged: system.accountKey === normalKey,
      differentIdentities: system.accountKey !== job.accountKey,
      defaultCooling: system.coolingDown,
      roleCooling: job.coolingDown,
    }, {
      defaultKeyUnchanged: true,
      differentIdentities: true,
      defaultCooling: false,
      roleCooling: true,
    });
    assert.equal(f.runnerA.config.cliAccounts.codex.activeAccountId, 'default', 'isolated role.cliHome must not trigger autoFailover');
    assert.ok(f.runnerA._selectCli(defaultRole), 'default role must remain schedulable while role.cliHome is cooling');
    assert.equal(f.runnerA._selectCli(role), null, 'cooling role.cliHome must not be re-selected immediately');
  }
});

test('local scopes sharing verified accountKey share cooling, and lifting role cooldown preserves default & detects cliHome change', async t => {
  const f = await setupIdentityFleet(t, { resumeCodex: true });
  const homeA = path.join(f.root, 'home-shared-a');
  const homeB = path.join(f.root, 'home-shared-b');
  fs.mkdirSync(homeA);
  fs.mkdirSync(homeB);
  const roleA = { id: 'dev-a', cli: 'codex', model: 'auto', cliHome: homeA };
  const roleB = { id: 'dev-b', cli: 'codex', model: 'auto', cliHome: homeB };
  const scopeA = f.runnerA._buildProbeContext('codex', { role: roleA }).scopeAccountId;
  const scopeB = f.runnerA._buildProbeContext('codex', { role: roleB }).scopeAccountId;

  // Same verified accountKey across two local role homes shares cooling conservatively.
  const sharedFp = '12'.repeat(32);
  f.runnerA.accountManager.recordAccountFingerprint('codex', scopeA, sharedFp);
  f.runnerA.accountManager.recordAccountFingerprint('codex', scopeB, sharedFp);
  f.runnerA.accountManager.recordRunUsage('codex', 'default', { ok: false, rateLimited: true, cooldownMs: 600_000, stateAccountId: scopeA });
  const sharedDec = f.runnerA._previewAutoRouting({ project: f.project, role: roleB, task: { id: 1, title: 'T' }, preview: true });
  assert.equal(sharedDec.action, 'wait');
  assert.equal(sharedDec.excluded.some(e => e.cli === 'codex' && e.reason === 'quota_exhausted'), true);

  // _liftQuotaCooldown clears role scope cooldown without altering default's cooldown.
  f.runnerA.accountManager.recordAccountFingerprint('codex', 'default', '34'.repeat(32));
  f.runnerA.accountManager.recordRunUsage('codex', 'default', { ok: false, rateLimited: true, cooldownMs: 600_000 });
  f.runnerA._liftQuotaCooldown('codex', scopeA);
  const afterLift = f.runnerA.getRoutingSnapshots().filter(s => s.cli === 'codex');
  assert.equal(afterLift.find(s => s.accountId === scopeA).coolingDown, false);
  assert.equal(afterLift.find(s => s.accountId === 'default').coolingDown, true);

  // prepareQuotaResume rejects a quotaWait whose saved cliHome/stateAccountId no longer matches the role.
  const prep = await prepareQuotaResume({
    runner: f.runnerA,
    project: f.project,
    role: roleB,
    task: { id: 1, title: 'Auto task' },
    mirrorPath: f.root,
    source: createMarkdownPlanSource(),
    adapter: f.adapter,
    bin: f.bin,
    runId: 'resume-home-changed',
    quotaWait: {
      repo: f.project.repo,
      task: 1,
      pc: 'pc-a',
      role: roleB.id,
      cli: 'codex',
      model: 'o4-mini',
      accountId: 'default',
      runId: 'orig-run',
      sessionId: '11111111-2222-4333-8444-555555555555',
      context: {
        workspaceDir: path.join(f.runnerA.workspacesDir, 'org_id-demo-dev-b'),
        modelSource: 'auto_routing',
        stateAccountId: scopeA,
        cliHome: homeA,
      },
    },
    prompt: 'resume',
    recheckWorkPathsFn: async () => null,
  });
  assert.deepEqual(prep, { status: 'manual', reason: 'config_changed' });
});

test('built-in probes agy uses wrapSandbox while copilot invokes gh directly, both stripping inherited env', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-probe-sandbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launchers = {};
  const sandbox = mockProbeSandbox(root);
  for (const cli of ['agy', 'copilot']) {
    const out = await probeQuota(cli, {
      bin: `/mock/${cli}`,
      cwd: root,
      env: { GIT_CONFIG_COUNT: '0', GITHUB_TOKEN: 'synthetic-marker' },
      sandboxOpts: sandbox.options,
      spawnFn: async (cmd, _args, opts) => {
        assert.equal(Object.hasOwn(opts.env, 'GIT_CONFIG_COUNT'), false);
        assert.equal(Object.hasOwn(opts.env, 'GITHUB_TOKEN'), false);
        launchers[cli] = cmd;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(out, null, `${cli} returns null (unknown quota) when probe yields empty data`);
  }
  assert.equal(launchers.agy, sandbox.program);
  assert.notEqual(launchers.copilot, sandbox.program);
  assert.match(path.basename(launchers.copilot), /^gh(\.exe)?$/i);
});
