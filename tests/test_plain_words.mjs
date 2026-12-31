import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const window = {};
vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/plain.js', import.meta.url), 'utf8'), { window });
const P = window.FleetPlain;
const roles = [{ id: 'dev-1', aliases: ['小开'] }, { id: '美术' }];

test('role ids become names, and unknown ones stay as they are', () => {
  assert.equal(P.roleName('dev-1', roles), '小开');
  assert.deepEqual(['dev-2', 'gm', 'qa-1', '美术', 'my_role', 'toString', ''].map(x => P.roleName(x)), ['开发工程师2', '总经理', '测试1', '美术', 'my_role', 'toString', '']);
  assert.equal(P.whoText('dev-2@pc-a（codex）'), '开发工程师2 · pc-a');
  assert.equal(P.whoText('dev-2@pc-a（codex）', { cliName: () => 'Codex' }), '开发工程师2 · pc-a · Codex');
  assert.equal(P.whoText('lead'), '项目负责人');
  assert.equal(P.whoText(undefined), '');
});

test('the record reads as steps: names, short times, no internal marks', () => {
  const now = new Date('2026-12-28T20:00:00+08:00');
  const note = '占:heavy；执行：dev-2@pc-a（codex），联系 me@example.com；要用户定 2026-12-27 13:32 +0800（总经理 AI gm@hub）：要不要花钱；提问 2026-12-28 15:08 +0800（dev-2@pc-a）：用哪张';
  const lines = P.noteLines(note, { now, hideQuestion: true });
  assert.equal(lines.length, 2);
  assert.equal(lines[0], '执行：开发工程师2 · pc-a · codex，联系 me@example.com');
  assert.match(lines[1], /^要用户定 12\/2\d \d\d:\d\d（总经理 · hub）：要不要花钱$/);
  assert.equal(P.noteLines(note, { now }).length, 3);
  assert.equal(P.askReason(note), '要不要花钱');
  assert.equal(P.askReason('曾要用户定 2026-12-27 13:32 +0800（x）：旧的'), '');
});

test('only what an AI cannot move on lands on the person', () => {
  const q = { question: { text: 'x' }, status: 'blocked' };
  assert.equal(P.needsYou({ ...q, reviewStage: 'lead' }, true), '');
  assert.equal(P.needsYou({ ...q, reviewStage: 'lead' }, false), 'answer');
  assert.equal(P.needsYou({ ...q, reviewStage: 'user' }, true), 'answer');
  assert.equal(P.needsYou({ ...q, reviewStage: 'user', reviewingBy: 'gm@hub' }, true), '');
  assert.equal(P.needsYou({ status: 'review', reviewStage: 'gm' }, true), '');
  assert.equal(P.needsYou({ status: 'review', reviewStage: 'user' }, true), 'decide');
  assert.equal(P.needsYou({ status: 'review' }, false), 'accept');
  assert.equal(P.needsYou({ status: 'blocked' }, true), 'stuck');
  for (const status of ['todo', 'running', 'done']) assert.equal(P.needsYou({ status }, false), '');
});

test('sorting leaves the original list alone', () => {
  const tasks = [{ id: 10, status: 'todo', title: 'b' }, { id: 9, status: 'blocked', title: 'a' }];
  assert.equal(P.sortTasks(tasks, {}), tasks);
  assert.deepEqual([...P.sortTasks(tasks, { key: 'id', dir: 'asc' })].map(t => t.id), [9, 10]);
  assert.deepEqual([...P.sortTasks(tasks, { key: 'title', dir: 'desc' })].map(t => t.id), [10, 9]);
  assert.deepEqual([...P.sortTasks(tasks, { key: 'status', dir: 'asc' })].map(t => t.id), [9, 10]);
  assert.deepEqual(tasks.map(t => t.id), [10, 9]);
});

test('What the title line already shows is not repeated in the record', () => {
  assert.deepEqual([...P.noteLines('由 dev-1 做；等 19、20 验收；配上测试；等 3 天后再看')], ['配上测试', '等 3 天后再看']);
});

test('a task that names a person by the project\'s own word finds the role', () => {
  const roles = [{ id: 'dev-1', aliases: ['开发工程师1'] }, { id: 'lead' }];
  assert.equal(P.hasRole('开发工程师1（豆包）', roles), true);
  assert.equal(P.hasRole('dev-1', roles), true);
  assert.equal(P.hasRole('开发工程师10', roles), false);
  assert.equal(P.hasRole('开发工程师6', roles), false);
});
