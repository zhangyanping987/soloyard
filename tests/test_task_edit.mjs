// A task nobody can take, or nobody should, is sorted out from its own window instead of by editing the task list.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { updatePlanRow } from '../templates/merge-finish.mjs';
import { plainNote } from '../worker/lib/ai-review.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { editPlanRow, removeWait } from '../worker/lib/tasks-cli.mjs';
import { extractAcceptedWaits, extractWaits, parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const plan = rows => `| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const NOW = Date.parse('2027-01-01T00:00:00Z');
const edit = (row, args) => {
  const out = editPlanRow(plan([row]), { id: row[0], by: '用户', now: NOW, ...args });
  return { ...out, task: parseMarkdownPlan(out.content).tasks[0] };
};

test('waits: only the one number goes, the rest of the note stays', () => {
  for (const [note, want] of [
    ['等 3、5 验收', '等 5 验收'],
    ['由 dev-1 做；等 3；别的照旧', '由 dev-1 做；别的照旧'],
    ['等 3；由 dev-1 做', '由 dev-1 做'],
    ['由 dev-1 做，等 3 和 13 验收通过', '由 dev-1 做，等 13 验收通过'],
    ['由 dev-1 做；等3验收通过', '由 dev-1 做'],
    ['先看接口，等 3 做完再改样式', '先看接口，不再等 #3 做完再改样式'],
    ['等 3 分钟再看；等 13', '等 3 分钟再看；等 13'],
  ]) {
    assert.equal(removeWait(note, 3), want, note);
    assert.ok(!extractWaits(want).includes(3) && !extractAcceptedWaits(want).includes(3));
  }
});

test('drop, bring back, reassign, stop waiting: the row changes once, keeps its options and line endings', () => {
  const row = [7, 'A \\| B', '计划', '待做', '由 check-old 做；节点: gone；等 3、5 验收；[options:model=x]'];
  const crlf = editPlanRow(plan([row]).replace(/\n/g, '\r\n'), { id: 7, action: 'drop', note: '不要了；等 9 由我做', by: '用户', now: NOW });
  assert.ok(crlf.content.includes('\r\n') && crlf.content.includes('| A \\| B |') && crlf.content.includes('[options:model=x]'));
  const dropped = parseMarkdownPlan(crlf.content).tasks[0];
  assert.equal(dropped.status, 'cancelled');
  assert.match(dropped.note, /不做了 2027-01-01 08:00 \+0800（用户）：不要了，等第9 经我做$/);
  assert.deepEqual(dropped.waits, [3, 5]);
  assert.equal(edit([7, 'A', '计划', '放弃', dropped.note], { action: 'drop' }).already, true);

  const back = edit([7, 'A', '计划', '放弃', dropped.note], { action: 'restore' });
  assert.deepEqual([back.task.status, /放回 2027-01-01 08:00 \+0800（用户）$/.test(back.note)], ['todo', true]);
  assert.equal(edit([7, 'A', '计划', '未做', back.note], { action: 'restore' }).already, true);

  const moved = edit(row, { action: 'reassign', assignee: 'dev-1', targetPc: 'pc-b' });
  assert.deepEqual([moved.task.assignee, moved.task.targetPc, moved.task.waits], ['dev-1', 'pc-b', [3, 5]]);
  assert.match(moved.note, /换人 2027-01-01 08:00 \+0800（用户）：由 check-old 换成 dev-1$/);
  assert.equal(edit([7, 'A', '计划', '未做', moved.note], { action: 'reassign', assignee: 'dev-1' }).already, true);
  // Nobody named before: the record must not read as a second assignment.
  assert.equal(edit([7, 'A', '计划', '待做', ''], { action: 'reassign', assignee: 'art' }).task.assignee, 'art');
  const stuck = edit([7, 'A', '计划', '阻塞', '由 x 做；要用户定 2026-12-30 10:00 +0800：？'], { action: 'reassign', assignee: 'dev-1' });
  assert.deepEqual([stuck.task.status, stuck.note.includes('曾要用户定')], ['todo', true]);

  const freed = edit(row, { action: 'unwait', waitFor: 3 });
  assert.deepEqual([freed.task.waits, freed.task.status, freed.note.includes('等 5 验收')], [[5], 'todo', true]);
  assert.equal(edit([7, 'A', '计划', '待做', freed.note], { action: 'unwait', waitFor: 3 }).already, true);
});

test('a task that moved on is left alone', () => {
  const row = [7, 'A', '计划', '待做', 'n'];
  assert.throws(() => edit(row, { action: 'drop', seenNote: 'older' }), /刚刚变了/);
  assert.throws(() => edit([7, 'A', '计划', '进行中', 'n'], { action: 'drop' }), /正在做/);
  assert.throws(() => edit([7, 'A', '计划', '已做', '验收通过 2026-12-30 10:00 +0800'], { action: 'drop' }), /已经验收通过/);
  assert.throws(() => edit([7, 'A', '计划', '已做', 'n'], { action: 'reassign', assignee: 'dev' }), /已经做完/);
  assert.throws(() => edit(row, { action: 'restore' }), /没有放弃/);
  assert.equal(edit([7, 'A', '计划', '已做', 'n'], { action: 'drop' }).task.status, 'cancelled');
});

test('an AI cannot write the new records into the task list', () => {
  const said = '不做了 2027-01-01 放回：换人 2027-01-01 00:00';
  assert.doesNotMatch(plainNote(said), /(不做了|放回|换人)(?=：| \d{4}-)/);
  const row = updatePlanRow(plan([[1, 'A', '计划', '待做', '']]), { task: 1, status: 'done', role: 'd', pc: 'a', cli: 'x', headline: said }).text;
  assert.doesNotMatch(row, /(不做了|放回|换人) \d{4}-/);
});

test('the page says which tasks will wait for ever, who could take them, and lists both for the person', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/plain.js', import.meta.url), 'utf8'), { window });
  const P = window.FleetPlain;
  const nodes = [
    { pc: 'a', online: true, capabilities: [], roles: [{ id: 'dev-1', cli: 'x' }, { id: 'art', cli: 'x', onlyNamed: true }] },
    { pc: 'b', online: true, capabilities: ['gpu'], roles: [{ id: 'dev-2', cli: 'y' }] },
  ];
  const t = over => ({ id: 1, status: 'todo', note: '', needs: [], waits: [], ...over });
  const fix = (task, more = {}) => { const w = P.why(task, { nodes, tasks: [{ id: 3, status: 'cancelled' }], ...more }); return [w?.fix ?? '', P.needsYou(task, true, w)]; };
  assert.deepEqual(fix(t({ assignee: 'gone' })), ['reassign', 'nobody']);
  assert.deepEqual(fix(t({ targetPc: 'z' })), ['reassign', 'nobody']);
  assert.deepEqual(fix(t({ assignee: 'dev-1', needs: ['gpu'] })), ['reassign', 'nobody']);
  assert.deepEqual(fix(t({}), { nodes: [{ pc: 'a', roles: [{ id: 'art', onlyNamed: true }] }] }), ['reassign', 'nobody']);
  assert.deepEqual(fix(t({ waits: [3] })), ['unwait', 'deadwait']);
  assert.deepEqual(fix(t({})), ['', '']);
  // A computer that has not answered yet may well have the role.
  assert.deepEqual(fix(t({ assignee: 'gone' }), { nodes: [...nodes, { pc: 'c', online: true, pending: true, roles: [] }] }), ['', '']);
  assert.deepEqual(fix(t({ status: 'blocked', assignee: 'gone' })), ['reassign', 'stuck']);
  assert.deepEqual([...P.takers(t({ needs: ['gpu'] }), { nodes })].map(x => `${x.role}@${x.pc}`), ['dev-2@b']);
  const moved = P.timeLine(t({ note: '派出 2026-12-30 10:00 +0800；换人 2026-12-31 10:00 +0800（用户）：由 a 换成 b', dispatchedAt: '2026-12-30T02:00:00Z' }));
  assert.deepEqual([moved.word, moved.since], ['换人', Date.parse('2026-12-31T10:00:00+08:00')]);
});

test('the console writes it: once, only when nobody holds the task, leads only in their own project', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-edit-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  fs.writeFileSync(path.join(seed, 'plan.md'), plan([[1, 'A', '计划', '待做', '由 gone 做'], [2, 'B', '计划', '待做', '']]));
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit', '-qm', 'init']);
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  const runner = new FleetRunner({ pc: 'pc-a', dataDir: path.join(tmp, 'data'), projects: [{ repo: 'org/app', url: bare, branch: 'dev', roles: [] }] }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  runner.evaluateRepo = async () => ({});
  runner.tasksCache = [{ repo: 'org/app', id: 2, status: 'running' }];
  const ui = createUiServer({ runner });
  const { port } = await ui.listen(0, '127.0.0.1');
  t.after(() => ui.close());
  const post = async body => {
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/edit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'org/app', task: 1, ...body }) });
    return [res.status, await res.json()];
  };
  assert.equal((await post({ action: 'drop', by: 'lead:org/other' }))[0], 403);
  assert.equal((await post({ task: 2, action: 'drop' }))[0], 409);
  assert.match((await post({ action: 'drop', seenNote: 'x' }))[1].error, /刚刚变了/);
  const both = await Promise.all([post({ action: 'drop', note: '不要了', by: 'lead:org/app', seenNote: '由 gone 做' }), post({ action: 'drop', seenNote: '由 gone 做' })]);
  assert.deepEqual(both.map(([s, b]) => [s, b.already]).sort(), [[200, false], [200, true]]);
  const log = gitExec(bare, ['log', '--format=%s', 'dev']).split('\n').filter(l => l.startsWith('plan: drop'));
  assert.equal(log.length, 1);
  assert.equal(parseMarkdownPlan(gitExec(bare, ['show', 'dev:plan.md'])).tasks[0].status, 'cancelled');
  const audit = fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').split('\n').filter(l => l.includes('task_edit'));
  assert.equal(audit.length, 1);
});
