import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveReview } from '../worker/lib/ai-review.mjs';
import { applyProjectUpsert, applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { normalizeWorkPaths, planParallelWaits } from '../worker/lib/conflict-guard.mjs';
import { normalizeModelId, resolveModelPolicy } from '../worker/lib/model-policy.mjs';
import { selectAvailableCli } from '../worker/lib/scheduler.mjs';
import { annotateTimings, deviceUsage } from '../worker/lib/stats-timing.mjs';
import { optionTag, parseOptions } from '../worker/lib/task-options.mjs';
import { appendPlanTask } from '../worker/lib/tasks-cli.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';

test('resolveModelPolicy enforces task > role > project > cli > native and fallback safety', () => {
  const adapter = { name: 'codex', builtin: true };
  const config = {
    modelProfiles: {
      codex: { models: ['m-fast', 'm-pro', 'm-backup'], defaultModel: 'm-fast', fallbackModels: ['m-backup'] },
    },
  };
  const project = { modelDefaults: { codex: 'm-pro' } };
  const role = { id: 'dev-1', cli: 'codex', model: 'm-pro' };

  // Task override wins
  assert.deepEqual(
    resolveModelPolicy({ config, project, role, task: { model: 'm-fast', modelCli: 'codex' }, adapter }),
    { model: 'm-fast', source: 'task' }
  );
  // Role wins over project/cli
  assert.deepEqual(
    resolveModelPolicy({ config, project, role, task: {}, adapter }),
    { model: 'm-pro', source: 'role' }
  );
  // Project wins over cli default
  assert.deepEqual(
    resolveModelPolicy({ config, project, role: { id: 'dev-1', cli: 'codex' }, task: {}, adapter }),
    { model: 'm-pro', source: 'project' }
  );
  // CLI default wins over native
  assert.deepEqual(
    resolveModelPolicy({ config, project: {}, role: { id: 'dev-1', cli: 'codex' }, task: {}, adapter }),
    { model: 'm-fast', source: 'cli' }
  );
  // "default" stops cascade and lets CLI use native default
  assert.deepEqual(
    resolveModelPolicy({ config, project, role, task: { model: 'default' }, adapter }),
    { model: undefined, source: 'native' }
  );
  // Out-of-list model falls back pre-launch
  assert.deepEqual(
    resolveModelPolicy({ config, project, role, task: { model: 'm-retired' }, adapter }),
    { model: 'm-backup', source: 'fallback', requested: 'm-retired' }
  );
  // Bad model names rejected
  assert.throws(() => normalizeModelId('gpt; rm -rf /'));
  assert.throws(() => normalizeModelId('../secret'));
  assert.throws(() => normalizeModelId('https://evil.example/model'));
  // No valid fallback throws
  assert.throws(() => resolveModelPolicy({
    config: { modelProfiles: { codex: { models: ['m-ok'] } } },
    project: {}, role: { id: 'dev-1', cli: 'codex' }, task: { model: 'm-missing' }, adapter,
  }));
});

test('task options round-trip through appendPlanTask and parseMarkdownPlan and report corruption', () => {
  const { content } = appendPlanTask('', {
    title: 'Refactor auth',
    assignee: 'dev-1',
    reviewMode: 'manager',
    model: 'o3-mini',
    modelCli: 'codex',
    workPaths: ['worker/auth', 'tests/auth'],
    note: 'Keep API compatible',
  });
  const parsed = parseMarkdownPlan(content);
  assert.equal(parsed.tasks.length, 1);
  const t = parsed.tasks[0];
  assert.equal(t.reviewMode, 'manager');
  assert.equal(t.model, 'o3-mini');
  assert.equal(t.modelCli, 'codex');
  assert.deepEqual(t.workPaths, ['worker/auth', 'tests/auth']);
  assert.equal(t.assignee, 'dev-1');

  assert.equal(parseOptions('[options:%E0%A4%A]').optionError, '派活参数损坏，请检查任务表');
  assert.equal(optionTag({}), '');
});

test('normalizeWorkPaths and planParallelWaits allow disjoint scopes and block overlapping scopes', () => {
  assert.deepEqual(normalizeWorkPaths(['src\\ui\\', './src/ui']), ['src/ui']);
  assert.throws(() => normalizeWorkPaths(['/etc/passwd']));
  assert.throws(() => normalizeWorkPaths(['../outside']));
  assert.throws(() => normalizeWorkPaths(['.git/config']));
  assert.throws(() => normalizeWorkPaths(['src/*.js']));

  const tasks = [
    { id: 1, status: 'running', workPaths: ['src/a'] },
    { id: 2, status: 'todo', waits: [], workPaths: ['src/b'] },
    { id: 3, status: 'todo', waits: [], workPaths: ['src/a/file.js'] },
  ];
  const waits = planParallelWaits(tasks, () => true);
  assert.equal(waits.has(2), false);
  assert.equal(waits.get(3)?.reason, 'path_conflict');
});

test('selectAvailableCli honors quotaPolicy.preferExpiring and reservedClis', () => {
  const adapters = {
    a: { name: 'a', detect: () => ({ bin: '/bin/a' }) },
    b: { name: 'b', detect: () => ({ bin: '/bin/b' }) },
    c: { name: 'c', detect: () => ({ bin: '/bin/c' }) },
  };
  const doctorClis = ['a', 'b', 'c'].map(name => ({ name, status: 'ready', bin: `/bin/${name}` }));
  const now = Date.parse('2026-12-29T10:00:00.000Z');
  const chosen = selectAvailableCli({
    role: { id: 'dev-1', cli: 'a', fallbackClis: ['b', 'c'] },
    adapters,
    doctorClis,
    now,
    preferByStats: false,
    quotaPolicy: {
      preferExpiring: true,
      reservedClis: ['b'],
      expiresAt: {
        a: '2026-12-31T00:00:00.000Z',
        b: '2026-12-29T12:00:00.000Z',
        c: '2026-12-30T00:00:00.000Z',
      },
    },
  });
  assert.equal(chosen.adapter.name, 'c');
});

test('annotateTimings and deviceUsage calculate gaps, review latency, and honest utilization', () => {
  const records = [
    {
      runId: 'r1', repo: 'o/r', task: 1, pc: 'pc-a', status: 'done',
      startedAt: '2026-12-29T01:00:00.000Z', endedAt: '2026-12-29T01:10:00.000Z',
      verdict: 'accept', verdictAt: '2026-12-29T01:12:00.000Z',
    },
    {
      runId: 'r2', repo: 'o/r', task: 2, pc: 'pc-a', status: 'done',
      startedAt: '2026-12-29T01:20:00.000Z', endedAt: '2026-12-29T01:30:00.000Z',
    },
  ];
  const sources = [{
    pc: 'pc-a',
    runs: records,
    activity: {
      firstAt: '2026-12-29T01:00:00.000Z',
      events: [
        { event: 'accept', repo: 'o/r', task: 1, ts: '2026-12-29T01:12:05.000Z' },
        { event: 'dispatch_error', repo: 'o/r', task: 2, ts: '2026-12-29T01:15:00.000Z', reason: 'network' },
      ],
    },
  }];
  const now = Date.parse('2026-12-29T01:40:00.000Z');
  annotateTimings({ records, tasks: [{ repo: 'o/r', id: 2, waitsAccepted: [1] }], sources, now });
  assert.equal(records[0].timing.toReviewMs, 125_000);
  assert.equal(records[1].timing.gapMs, 600_000);
  assert.equal(records[1].timing.events.length, 2);

  const usage = deviceUsage({ sources, since: Date.parse('2026-12-29T01:00:00.000Z'), now, missing: [{ name: 'pc-off' }] });
  assert.equal(usage[0].state, 'ok');
  assert.equal(usage[0].busyMs, 1_200_000);
  assert.equal(usage[0].utilization, 0.5);
  assert.equal(usage[1].state, 'missing');
  assert.equal(usage[1].utilization, null);
});

test('config-store persists modelProfiles, quotaPolicy, and reviewPolicy and ai-review honors maxRework', () => {
  const cfg = { pc: 'hub', projects: [], trigger: { mode: 'direct' } };
  applyRelayUpdate(cfg, {
    modelProfiles: { codex: { models: ['m1', 'm2'], defaultModel: 'm1', fallbackModels: ['m2'] } },
    quotaPolicy: { preferExpiring: true, reservedClis: 'gemini, opencode', expiresAt: { codex: '2026-12-31' } },
    reviewPolicy: { defaultMode: 'manager', maxRework: 1 },
  });
  const clean = sanitizeWorkerConfig(cfg);
  assert.deepEqual(clean.modelProfiles.codex, { models: ['m1', 'm2'], defaultModel: 'm1', fallbackModels: ['m2'] });
  assert.equal(clean.quotaPolicy.preferExpiring, true);
  assert.deepEqual(clean.quotaPolicy.reservedClis, ['gemini', 'opencode']);
  assert.equal(clean.quotaPolicy.expiresAt.codex, '2026-12-31T23:59:59.000Z');
  assert.deepEqual(clean.reviewPolicy, { defaultMode: 'manager', maxRework: 1 });

  applyProjectUpsert(cfg, { repo: 'acme/app', roles: [{ id: 'dev-1', cli: 'codex' }], reviewPolicy: { defaultMode: 'manual', maxRework: 3 } });
  assert.deepEqual(sanitizeWorkerConfig(cfg).projects[0].reviewPolicy, { defaultMode: 'manual', maxRework: 3 });

  const escDecision = resolveReview({ verdict: 'redo', reason: 'still wrong' }, { level: 'lead', note: '打回 2026-12-29 10:00 +0800：x', maxRework: 1 });
  assert.equal(escDecision.verdict, 'escalate');
  const redoDecision = resolveReview({ verdict: 'redo', reason: 'try again' }, { level: 'lead', note: '打回 2026-12-29 10:00 +0800：x', maxRework: 3 });
  assert.equal(redoDecision.verdict, 'redo');
});
