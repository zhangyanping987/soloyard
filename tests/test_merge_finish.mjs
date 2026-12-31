import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderPrProofOfWork, updatePlanRow } from '../templates/merge-finish.mjs';

const samplePlan = `
# Plan

| # | 内容 | 来源 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | 初始化工程 | 计划 | 未做 | 由 dev-1 做 |
| 2 | 编写测试 | 计划 | 未做 | 等 1 |
`;

test('updatePlanRow updates done, partial, and blocked cleanly without breaking table', () => {
  const doneOut = updatePlanRow(samplePlan, {
    task: 1,
    status: 'done',
    role: 'dev-1',
    pc: 'pc-a',
    cli: 'claude',
    startedAt: '2026-12-26T10:00:00Z',
    finishedAt: '2026-12-26T10:12:00Z',
    summary: 'done | with\nnewline',
  });
  assert.equal(doneOut.changed, true);
  assert.match(doneOut.text, /\| 1 \| 初始化工程 \| 计划 \| 已做 \|/);
  assert.match(doneOut.text, /done ／ with newline/);
  assert.match(doneOut.text, /\| 2 \| 编写测试 \| 计划 \| 未做 \| 等 1 \|/);

  const partialOut = updatePlanRow(samplePlan, {
    task: 1,
    status: 'partial',
    role: 'dev-1',
    pc: 'pc-a',
    cli: 'claude',
    startedAt: '2026-12-26T10:00:00Z',
    finishedAt: '2026-12-26T10:05:00Z',
    summary: 'first half',
  });
  assert.match(partialOut.text, /\| 1 \| 初始化工程 \| 计划 \| 已做 \|/);
  assert.match(partialOut.text, /部分：first half/);

  const blockedOut = updatePlanRow(samplePlan, {
    task: 2,
    status: 'blocked',
    role: 'dev-1',
    pc: 'pc-a',
    cli: 'claude',
    startedAt: '2026-12-26T10:00:00Z',
    finishedAt: '2026-12-26T10:03:00Z',
    summary: 'spec unclear',
  });
  assert.match(blockedOut.text, /\| 2 \| 编写测试 \| 计划 \| 阻塞 \|/);
  assert.match(blockedOut.text, /阻塞：spec unclear/);
});

test('renderPrProofOfWork includes header, escapes @ mentions, and lists artifacts', () => {
  const md = renderPrProofOfWork({
    runId: 'run-xyz',
    task: 9,
    epoch: 1,
    status: 'done',
    role: 'art',
    pc: 'pc-gpu',
    cli: 'codex',
    startedAt: '2026-12-26T10:00:00Z',
    finishedAt: '2026-12-26T10:04:00Z',
    filesChanged: 2,
    insertions: 10,
    deletions: 0,
    localTestExitCode: 0,
    summary: 'ping @everyone done',
    artifacts: ['art/samples/06/42.png'],
    risks: [],
  });
  assert.match(md, /^执行：自动通知/);
  assert.doesNotMatch(md, /@everyone/);
  assert.match(md, /＠everyone/);
  assert.match(md, /art\/samples\/06\/42\.png/);
  assert.match(md, /run-xyz/);
});
