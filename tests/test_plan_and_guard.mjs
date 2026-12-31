import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectConflicts } from '../worker/lib/conflict-guard.mjs';
import { buildEnvelope, renderProofOfWorkMarkdown } from '../worker/lib/envelope.mjs';
import { extractTargetPc, matchesRole, parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';

test('matchesRole prevents numbered collision (工程师1 must NOT match 工程师10)', () => {
  assert.equal(matchesRole('开发工程师1（CLI）', ['开发工程师1', '工程师1']), true);
  assert.equal(matchesRole('开发工程师10（CLI）', ['开发工程师1', '工程师1']), false);
  assert.equal(matchesRole('开发工程师10（CLI）', ['开发工程师10']), true);
});

test('parseMarkdownPlan handles dependencies, parallel groups, in-person, and active claim overlay', () => {
  const md = `
| # | 内容 | 来源 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | 完成基础框架 | 计划 | 未做 | 并行A，由开发工程师1做 |
| 2 | 依赖任务1 | 计划 | 未做 | 等 1，由开发工程师2做 |
| 3 | 并行任务 | 计划 | 未做 | 并行A，由开发工程师2做 |
| 4 | 需人工在场 | 临时 | 未做 | 用户当面叫，由开发工程师2做 |
`;
  const activeClaims = [{
    task: 1,
    repo: 'org/repo',
    role: 'dev-1',
    pc: 'node-1',
    epoch: 1,
    leasedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    touchedFiles: ['src/a.js'],
  }];
  const parsed = parseMarkdownPlan(md, { activeClaims, repo: 'org/repo' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tasks[0].status, 'running'); // overlaid from claim!

  const next = pickNextTask(parsed, { id: 'dev-2', aliases: ['开发工程师2'], onlyNamed: true });
  assert.equal(next.task?.id, 3); // skips #2 (waiting on #1) and #4 (in-person)
});

test('detectConflicts flags overlapping touchedFiles across concurrent tasks', () => {
  const warnings = detectConflicts([
    { repo: 'org/repo', task: 10, role: 'dev-1', pc: 'pc-a', touchedFiles: ['src/ui.js', 'src/a.js'] },
    { repo: 'org/repo', task: 11, role: 'dev-2', pc: 'pc-b', touchedFiles: ['src/ui.js', 'src/b.js'] },
    { repo: 'other/repo', task: 12, role: 'dev-1', pc: 'pc-c', touchedFiles: ['src/ui.js'] },
  ]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].tasks, [10, 11]);
  assert.deepEqual(warnings[0].files, ['src/ui.js']);
});

test('envelope and Proof of Work card render cleanly', () => {
  const env = buildEnvelope({
    runId: 'r-123',
    task: 42,
    epoch: 2,
    status: 'done',
    role: 'dev-1',
    pc: 'pc-a',
    cli: 'claude',
    startedAt: '2026-12-26T10:00:00Z',
    finishedAt: '2026-12-26T10:15:00Z',
    filesChanged: 3,
    insertions: 45,
    deletions: 12,
    localTestCmd: 'npm test',
    localTestExitCode: 0,
    summary: 'Implemented feature cleanly.',
  });
  const md = renderProofOfWorkMarkdown(env);
  assert.match(md, /任务 #42/);
  assert.match(md, /15 分钟/);
  assert.match(md, /通过 \(0\)/);
});

test('parseMarkdownPlan parses generic needs/slots/node tags and allows cross-machine same-role pool', () => {
  const md = `
| # | 内容 | 来源 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | 渲染样张 | 计划 | 未做 | 并行A，需:gpu, comfyui，占:heavy, gpu:1，节点:pc-a，由dev-1做 |
| 2 | 普通开发 | 计划 | 未做 | 并行A，由dev-1做 |
| 3 | 指定另一台 | 计划 | 未做 | 并行A，节点:laptop |
`;
  const activeClaims = [{
    task: 1,
    repo: 'org/repo',
    role: 'dev-1',
    pc: 'pc-a',
    epoch: 1,
    leasedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  }];
  const parsed = parseMarkdownPlan(md, { activeClaims, repo: 'org/repo' });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.tasks[0].needs, ['gpu', 'comfyui']);
  assert.deepEqual(parsed.tasks[0].slots, { heavy: 1, gpu: 1 });
  assert.equal(parsed.tasks[0].targetPc, 'pc-a');
  assert.equal(parsed.tasks[2].targetPc, 'laptop');
  assert.deepEqual(['用 node:test 写，再用 node:fs 读', 'node:test 就行', '由 dev-1 做；node:laptop', 'node: pc-a'].map(extractTargetPc), [null, null, 'laptop', 'pc-a']);

  // Same machine `pc-a` already running task #1 as dev-1 -> blocked
  const onPcA = pickNextTask(parsed, { id: 'dev-1', onlyNamed: false }, { pc: 'pc-a' });
  assert.equal(onPcA.task, null);
  assert.equal(onPcA.reason, 'already_running:1');

  // Different machine `pc-b` with same role name `dev-1` CAN take #2 in parallel group A (skips #3 pinned to laptop)
  const onPcB = pickNextTask(parsed, { id: 'dev-1', onlyNamed: false }, { pc: 'pc-b' });
  assert.equal(onPcB.task?.id, 2);

  // Machine `laptop` matches targetPc for #3
  const onLaptop = pickNextTask(parsed, { id: 'dev-1', onlyNamed: false }, { pc: 'laptop' });
  assert.equal(onLaptop.task?.id, 2); // #2 comes first in table and has no targetPc
});

test('pickNextTask with filter skips ineligible head-of-line GPU task and picks eligible CPU task', () => {
  const md = `
| # | 内容 | 来源 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | GPU 渲染 | 计划 | 未做 | 需:gpu，占:gpu:1 |
| 2 | 普通代码 | 计划 | 未做 | 轻量修复 |
`;
  const parsed = parseMarkdownPlan(md, { repo: 'org/repo' });
  const picked = pickNextTask(parsed, { id: 'dev-1', onlyNamed: false }, {
    pc: 'laptop',
    filter: t => (t.needs.includes('gpu') ? { ok: false, reason: 'missing_capability' } : { ok: true }),
  });
  assert.equal(picked.task?.id, 2);
  assert.equal(picked.reason, 'ready');

  const none = pickNextTask(parsed, { id: 'dev-1', onlyNamed: false }, {
    pc: 'laptop',
    filter: () => ({ ok: false, reason: 'slots_full' }),
  });
  assert.equal(none.task, null);
  assert.equal(none.reason, 'slots_full');
});
