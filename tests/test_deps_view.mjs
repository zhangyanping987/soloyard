import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';

const window = {};
vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/deps-view.js', import.meta.url), 'utf8'), { window });
const D = window.FleetDeps;
const plain = v => JSON.parse(JSON.stringify(v));
const DONE = '执行：dev-1@pc-a（mock），完成 2026-12-28 10:00 +0800（用时 1 分钟），好了';
const plan = rows => parseMarkdownPlan(`| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(([id, st, note = '']) => `| ${id} | T${id} | 计划 | ${st} | ${note} |`).join('\n')}\n`);
const edge = (g, from, to) => plain(g.edges.find(e => e.from === from && e.to === to));

test('finished is enough for one, the other waits for the acceptance', () => {
  const rows = accepted => [[10, '已做', DONE + (accepted ? '；验收通过 2026-12-28 11:00 +0800' : '')], [11, '未做', '等 10'], [12, '未做', '等 10 验收']];
  let g = D.build(plan(rows(false)).tasks);
  assert.deepEqual([edge(g, 10, 11).met, edge(g, 10, 12).met, edge(g, 10, 11).accepted, edge(g, 10, 12).accepted], [true, false, false, true]);
  assert.deepEqual(plain(g.first.map(f => [f.task.id, f.after, f.opens, f.needsAcceptance])), [[10, [12], [12], true]]);
  g = D.build(plan(rows(true)).tasks, { showDone: true });
  assert.deepEqual([edge(g, 10, 11).met, edge(g, 10, 12).met], [true, true]);
  assert.equal(g.first.length, 0);
  assert.equal(D.build(plan(rows(true)).tasks).rows.length, 0); // accepted work is out of the way unless asked for
});

test('the picture agrees with what the scheduler does', () => {
  const p = plan([[1, '进行中', '并行A'], [2, '未做', '等 1；并行A'], [3, '未做', '等 2；并行A'], [4, '未做', '等 2、5；并行A'], [5, '阻塞', '并行A'], [6, '未做', '并行A']]);
  const g = D.build(p.tasks);
  assert.deepEqual(plain(g.first.map(f => [f.task.id, f.after, f.opens])), [[1, [2, 3, 4], [2]], [5, [4], []]]);
  assert.deepEqual(plain([...g.before(4)].sort()), [1, 2, 5]);
  assert.deepEqual(plain(g.alone.map(t => t.id)), [6]);
  assert.equal(pickNextTask(p, { id: 'dev-1' }).task.id, 6);
  assert.deepEqual(plain(g.rows), [[1, 5], [2], [3, 4]]);
});

test('rings, wrong numbers and dropped tasks are named instead of hanging', () => {
  const g = D.build(plan([[1, '未做', '等 2'], [2, '未做', '等 3'], [3, '未做', '等 1'], [4, '未做', '等 4'], [5, '未做', '等 99'], [6, '放弃'], [7, '未做', '等 6'], [8, '未做', '等 3']]).tasks);
  assert.deepEqual(plain(g.loops), [[1, 2, 3], [4]]);
  assert.deepEqual(plain(g.missing), [{ id: 5, from: 99 }]);
  assert.deepEqual(plain(g.dropped), [{ id: 7, from: 6 }]);
  assert.equal(g.first.length, 0);
  assert.equal(D.troubles(g).length, 4);
  assert.match(D.troubles(g)[0], /#1、#2、#3 互相在等/);
  assert.equal(D.build(plan([[1, '未做'], [3, '未做', '等 2']]).tasks).missing.length, 0); // archived after acceptance
});

test('a long and tangled plan is laid out at once', () => {
  const rows = Array.from({ length: 300 }, (_, i) => [i + 1, '未做', i ? `等 ${[...new Set([i, Math.max(1, i - 7), Math.max(1, i >> 1)])].join('、')}` : '']);
  const t0 = Date.now();
  const g = D.build(plan(rows).tasks);
  assert.equal(g.rows.length, 300);
  assert.ok(Date.now() - t0 < 3000);
});

test('what follows is listed in the order it will be done', () => {
  const g = D.build(plan([[1, '未做', '等 9'], [5, '进行中'], [7, '未做', '等 5'], [9, '未做', '等 7']]).tasks);
  assert.deepEqual(plain(g.first[0].after), [7, 9, 1]);
});
