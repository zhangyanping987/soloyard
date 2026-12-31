import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pickReviewTask, resolveReview, reviewSelectionRole, secondaryReviewer } from '../worker/lib/ai-review.mjs';
import { ensureMirror, gitExec } from '../worker/lib/git-engine.mjs';
import { appendPlanTask, reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { runReview } from '../worker/review-executor.mjs';
import { createMarkdownPlanSource, parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';

const add = (text, options) => appendPlanTask(text, { title: 'Check', ...options }).content;
const delivered = mode => add('', { reviewMode: mode }).replace('| 待做 |', '| 已做 |');
const parse = (text, reviewPolicy) => parseMarkdownPlan(text, { reviewPolicy });

test('bare mode tags survive dispatch and step gates are visible before any execution note', () => {
  const plan = parse(add(delivered('step'), { dependsOn: [1] }));
  assert.deepEqual(plan.tasks[1].waitsAccepted, [1]);
  assert.equal(pickNextTask(plan, { id: 'dev' }).task, null);
  for (const [mode, expected] of [['manual', 'user'], ['manager', 'gm']]) {
    const { tasks } = parse(delivered(mode));
    assert.equal(tasks[0].reviewStage, expected);
    assert.equal(pickReviewTask(tasks, 'lead'), null);
  }
});

test('concentrated and batch_end wait only for independent work, never for their own approval gate', () => {
  for (const [mode, policy] of [['concentrated', {}], ['step', { timing: 'batch_end' }]]) {
    const gated = add(delivered(mode), { reviewMode: 'batch', assignee: 'gm', dependsOn: [1] });
    const busy = parse(add(gated, { assignee: 'dev' }), policy);
    assert.equal(busy.tasks[0].reviewStage, 'batch_wait');
    assert.equal(pickReviewTask(busy.tasks, 'lead'), null);
    assert.equal(pickNextTask(busy, { id: 'dev' }).task.id, 3);
    const drained = parse(gated, policy);
    assert.equal(pickReviewTask(drained.tasks, 'lead').id, 1);
    assert.equal(pickNextTask(drained, { id: 'gm' }).task, null);
    const accepted = reviewPlanRow(gated, { id: 1, verdict: 'accept' }).content;
    assert.equal(pickNextTask(parse(accepted, policy), { id: 'gm' }).task.id, 2);
  }
  const mixed = add(delivered('concentrated'), { title: 'Immediate' }).replace('| 待做 |', '| 已做 |');
  assert.equal(pickReviewTask(parse(add(mixed, {})).tasks, 'lead').id, 2);
});

test('policy reviewer, manual timing, rework limits and secondary handoff survive plan reload', () => {
  const text = delivered('auto');
  for (const reviewPolicy of [{ reviewer: 'user' }, { timing: 'manual' }, { reviewer: 'custom' }]) {
    assert.equal(pickReviewTask(parse(text, reviewPolicy).tasks, 'lead'), null);
  }
  assert.equal(pickReviewTask(parse(text, { reviewer: 'gm' }).tasks, 'gm').id, 1);
  const task = parse(text, { maxRework: 0 }).tasks[0];
  assert.equal(task.autoRework, false);
  for (const params of [{ maxRework: 0 }, { autoRework: false }, { maxRework: 1, note: '打回 2026-01-01' }]) {
    assert.equal(resolveReview({ verdict: 'redo', reason: 'x' }, { level: 'gm', ...params }).verdict, 'user');
  }
  const next = secondaryReviewer(task, { defaultMode: 'auto+batch' }, 'lead');
  assert.equal(next, 'gm');
  assert.equal(secondaryReviewer(task, { secondaryReview: { enabled: true, reviewer: 'lead' } }, 'lead'), 'user');
  assert.equal(secondaryReviewer({ ...task, doer: 'gm@pc' }, { defaultMode: 'auto+batch' }, 'lead'), 'user');
  const pending = reviewPlanRow(text, { id: 1, verdict: 'secondary', secondaryReviewer: next, note: 'check' }).content;
  const saved = parse(pending).tasks[0];
  assert.deepEqual([saved.status, saved.reviewStage], ['review', 'gm']);
  assert.equal(secondaryReviewer(saved, { defaultMode: 'auto+batch' }, 'gm'), null);
  assert.throws(() => reviewPlanRow(pending, { id: 1, verdict: 'accept', onlyWaiting: true, expectedNote: task.note }), { code: 'ALREADY_REVIEWED' });
  const again = reviewPlanRow(pending, { id: 1, verdict: 'redo', note: 'fix' }).content.replace('| 未做 |', '| 已做 |');
  assert.equal(parse(again).tasks[0].reviewStage, 'lead');
  assert.equal(parse(again, { maxRework: 1 }).tasks[0].autoRework, false);
});

async function localReview(t, { failBoth = false, preempt = false, secondary = false, noQuota = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-audit-judge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const url = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  gitExec(dir, ['init', '-q', '--bare', '-b', 'dev', url]);
  gitExec(dir, ['init', '-q', '-b', 'dev', seed]);
  const plan = delivered('auto');
  fs.writeFileSync(path.join(seed, 'plan.md'), plan);
  fs.writeFileSync(path.join(seed, '.fleet-review.json'), JSON.stringify({ verdict: 'accept', checked: ['stale'] }));
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'initial']);
  gitExec(seed, ['push', '-q', url, 'dev']);
  const project = { repo: 'org/test', url, reviewPolicy: { reviewerCli: 'first', reviewerModel: 'review-model', onFailure: noQuota ? undefined : 'fallback_ai',
    ...(secondary ? { defaultMode: 'auto+batch' } : {}) } };
  const mirror = await ensureMirror(path.join(dir, 'mirror'), project.repo, url);
  const role = { id: 'lead', cli: 'other', accountId: 'private', cliHome: path.join(dir, 'private'),
    fallbackClis: ['disabled', 'cool', 'reserved', 'busy', 'last'] };
  const logs = [], calls = [], cooldowns = [], accounts = [];
  const adapters = new Map(['first', ...role.fallbackClis].map(name => [name, {
    name, maxConcurrent: 1, supportsModel: true,
    buildCommand({ model }) {
      calls.push([name, model]);
      const success = name === 'last' && !failBoth;
      return { cmd: process.execPath, args: ['-e', `
        const fs = require('node:fs');
        if (fs.existsSync('.fleet-review.json')) process.exit(10);
        if (process.env.HOME !== ${JSON.stringify(path.join(dir, name))}) process.exit(11);
        ${preempt && success ? `require('node:child_process').execFileSync('git', ['--git-dir', ${JSON.stringify(url)}, 'update-ref', 'refs/claims/1', 'refs/heads/dev'])` : ''}
        fs.writeFileSync('.fleet-review.json', JSON.stringify({ verdict: 'accept', checked: ['fresh'] }));
        process.exit(${success ? 0 : 9});
      `] };
    },
    classifyError(output, code) {
      assert.equal(code, 9, output);
      return { cooldownMs: 3000, conclusion: 'limited' };
    },
  }]));
  const runner = {
    config: { pc: 'test', useBwrap: false, disabledClis: ['DISABLED'], quotaPolicy: { reservedClis: ['reserved'] } },
    baseDir: dir, dataDir: dir, workspacesDir: path.join(dir, 'work'), runtimeDir: path.join(dir, 'runtime'),
    adapters, doctorReport: { clis: [...adapters.keys()].map(name => ({ name, bin: process.execPath, status: 'ready' })) },
    activeRuns: new Map([['run', { runId: 'run', cli: 'first' }], ['other', { runId: 'other', cli: 'busy' }]]),
    cliCooldowns: new Map([['cool', Date.now() + 60000]]), _reviewFails: new Map(noQuota ? [['org/test:1', 1]] : []),
    accountManager: { resolveAccount(name, { preferredAccountId }) {
      accounts.push([name, preferredAccountId]);
      return { id: name, cliHome: path.join(dir, name) };
    } },
    _readMemory: () => null, _writeAudit: entry => logs.push(entry), _coolDown: cli => cooldowns.push(cli),
  };
  assert.equal(reviewSelectionRole(role, project.reviewPolicy).accountId, null);
  const run = runReview(runner, project, role, 'lead', parse(plan).tasks[0], createMarkdownPlanSource(), mirror, { adapter: adapters.get('first') }, 'run');
  if (noQuota) {
    // Failed once before; a used-up quota must still not be reported as "the lead cannot decide".
    await assert.rejects(run, err => err.toolNotReady === true && err.retryMs === 3000 && /limited/.test(err.message));
    assert.deepEqual(cooldowns, ['first']);
    const waiting = parse(gitExec(url, ['show', 'dev:plan.md'])).tasks[0];
    assert.deepEqual([waiting.status, waiting.reviewStage, waiting.note], ['review', 'lead', '']);
    assert.equal(gitExec(url, ['for-each-ref', 'refs/claims']).trim(), '');
    return;
  }
  if (preempt) await assert.rejects(run);
  else await run;
  assert.deepEqual(calls, [['first', 'review-model'], ['last', undefined]]);
  assert.deepEqual(accounts, [['first', null], ['last', null]]);
  assert.deepEqual(cooldowns, failBoth ? ['first', 'last'] : ['first']);
  assert.equal(logs.filter(e => e.event === 'review_fallback').length, 1);
  assert.equal(runner.activeRuns.get('run').cli, 'last');
  const current = parse(gitExec(url, ['show', 'dev:plan.md'])).tasks[0];
  if (preempt) {
    assert.equal(current.note, '');
    assert.equal(gitExec(url, ['rev-parse', 'refs/claims/1']), gitExec(url, ['rev-parse', 'dev']));
  } else {
    assert.equal(gitExec(url, ['for-each-ref', 'refs/claims']).trim(), '');
    if (failBoth) assert.equal(current.reviewStage, 'user');
    else {
      assert.match(current.note, /fresh/);
      assert.equal(current.status, secondary ? 'review' : 'done');
      if (secondary) assert.equal(current.reviewStage, 'gm');
    }
  }
}

test('review fallback checks policy, isolates homes, and discards failed or stale verdicts', t => localReview(t));
test('both limited reviewers cool down and hand off to a person once', t => localReview(t, { failBoth: true }));
test('a reviewer without quota waits instead of counting as undecided', t => localReview(t, { noQuota: true }));
test('a replaced claim survives and prevents a stale AI verdict', t => localReview(t, { preempt: true }));
test('auto+batch leaves first approval pending independent review', t => localReview(t, { secondary: true }));

test('sequential scheduling shares one ready head across roles, machines and stale retries', () => {
  const doc = add(add('', { assignee: 'dev', targetNode: 'east', parallelGroup: 'A' }), { assignee: 'qa', parallelGroup: 'A' });
  const next = (text, id, pc, scheduleMode = 'sequential', filter = null) =>
    pickNextTask(parse(text), { id }, { pc, scheduleMode, filter }).task?.id;
  assert.equal(next(doc, 'qa', 'west', 'auto_parallel'), 2);
  assert.equal(next(doc, 'qa', 'west'), undefined);
  assert.equal(next(doc, 'dev', 'west'), undefined);
  assert.equal(next(doc, 'dev', 'east'), 1);
  assert.equal(next(doc.replace('| 待做 |', '| 进行中 |'), 'qa', 'west'), undefined);
  assert.equal(next(doc.replace('| 待做 |', '| 已做 |'), 'qa', 'west'), 2);
  const stale = doc.replace('| 待做 |', '| 进行中 | 开始 2020-01-01 10:00；');
  assert.equal(next(stale, 'dev', 'east'), 1);
  assert.equal(next(stale, 'qa', 'west'), undefined);
  assert.equal(next(doc.replace('由 dev 做', '由 dev 做；等 2'), 'qa', 'west'), 2);
  assert.equal(next(add(doc, { assignee: 'dev' }), 'dev', 'east', 'sequential', () => false), undefined);
});
