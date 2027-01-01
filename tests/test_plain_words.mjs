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
  assert.deepEqual([...P.noteLines('[review:manual]；由 dev-1 做；节点:zhang；配上测试')], ['配上测试']);
});

test('a task that names a person by the project\'s own word finds the role', () => {
  const roles = [{ id: 'dev-1', aliases: ['开发工程师1'] }, { id: 'lead' }];
  assert.equal(P.hasRole('开发工程师1（豆包）', roles), true);
  assert.equal(P.hasRole('dev-1', roles), true);
  assert.equal(P.hasRole('开发工程师10', roles), false);
  assert.equal(P.hasRole('开发工程师6', roles), false);
});

test('a card says why it waits, needs somebody or is stuck', () => {
  const nodes = (over = {}) => [{ pc: 'zhang', online: true, roles: [{ id: 'dev-1', cli: 'doubao' }, { id: 'lead', cli: 'codex', onlyNamed: true }], runs: [], capabilities: ['code'], clis: [{ name: 'doubao', installed: true }], alerts: [], ...over }];
  const todo = { id: 5, repo: 'o/r', status: 'todo', assignee: 'dev-1', note: '' };
  const why = (t, ctx) => P.why({ ...todo, ...t }, { nodes: nodes(), cliName: x => x, reviewer: true, ...ctx })?.text;
  assert.match(why({}), /^轮到它了/);
  const others = [{ id: 1, status: 'todo' }, { id: 2, status: 'review' }, { id: 3, status: 'blocked' }, { id: 4, status: 'cancelled' }];
  assert.equal(why({ waits: [1, 2] }, { tasks: others }), '等 #1 做完');
  assert.equal(why({ waits: [2], waitsAccepted: [2] }, { tasks: others }), '等 #2 验收通过');
  assert.equal(why({ waits: [3] }, { tasks: others }), '等 #3，它卡住了');
  assert.match(why({ waits: [4] }, { tasks: others }), /#4，但它已经放弃/);
  assert.match(why({ inPerson: true }), /要你在场/);
  assert.match(why({ targetPc: 'mac' }), /只能在 mac 上做/);
  assert.match(why({ assignee: 'artist-1' }), /没有“artist-1”这个岗位/);
  assert.match(why({ assignee: null }, { nodes: nodes({ roles: [{ id: 'lead', cli: 'codex', onlyNamed: true }] }) }), /只做点名/);
  assert.equal(why({}, { tasks: [{ id: 9, status: 'running' }] }), '排队，等 #9 做完');
  assert.match(why({}, { nodes: nodes({ online: false }) }), /连不上 zhang/);
  assert.match(why({}, { nodes: nodes({ paused: true }) }), /已暂停/);
  assert.equal(why({ needs: ['gpu'] }), 'zhang 缺 显卡');
  assert.match(why({}, { nodes: nodes({ runs: [{ repo: 'o/r', role: 'dev-1', task: 8 }] }) }), /正在做 #8/);
  assert.match(why({}, { nodes: nodes({ alerts: [{ code: 'cli_cooldown', cli: 'doubao', conclusion: '豆包 暂停使用到 15:00：额度用完' }] }) }), /15:00：额度用完/);
  assert.match(why({}, { nodes: nodes({ clis: [{ name: 'doubao', disabled: true }] }) }), /被关掉/);
  assert.match(why({}, { nodes: [...nodes({ paused: true }), ...nodes({ pc: 'chb' })] }), /^轮到它了/, 'one computer that can is enough');

  const stuck = P.why({ ...todo, status: 'blocked', note: '由 dev-1 做；执行：dev-1@pc（doubao），完成 2026-12-31 17:22 +0800（用时 2 分钟），阻塞：缺少素材；要先画图；打回 2026-12-31 17:30 +0800：x' }, {});
  assert.deepEqual([stuck.tone, stuck.text], ['bad', '卡住原因：缺少素材；要先画图']);
  const review = (t, ctx) => why({ status: 'review', reviewStage: 'lead', ...t }, ctx);
  assert.equal(review({}), '等负责人验收');
  assert.equal(review({ reviewingBy: 'lead@hub' }), 'AI 正在验收');
  assert.match(review({}, { nodes: nodes({ alerts: [{ code: 'cli_cooldown', cli: 'codex', conclusion: 'Codex 额度用完' }] }) }), /等负责人验收（Codex 额度用完）/);
  assert.equal(review({ reviewStage: 'gm', note: '负责人拿不准 2026-12-31 10:00 +0800（lead）：图看不清' }), '等总经理验收，负责人拿不准：图看不清');
  assert.equal(review({ reviewStage: 'user', note: '要用户定 2026-12-31 10:00 +0800（gm）：要不要这个颜色' }), '要你定：要不要这个颜色');
  assert.match(review({}, { reviewer: false }), /没有设负责人岗位/);
  assert.equal(P.why({ ...todo, status: 'done' }, {}), null);
});

test('finished tasks: the latest first', () => {
  const t = (id, note = '') => ({ id, note });
  const order = P.latestFirst([t(1, '完成 2026-12-30 10:00 +0800'), t(9), t(2, '完成 2026-12-01 10:00 +0800；打回 2026-12-31 09:00 +0800'), t(12)]).map(x => x.id);
  assert.deepEqual([...order], [2, 1, 12, 9]);
});

test('a card says why something handed out is not moving', () => {
  const t = (more = {}) => ({ id: 1, status: 'running', claim: { pc: 'b' }, ...more });
  const nodes = over => [{ pc: 'b', online: true }, { pc: 'm', online: true, ...over }];
  const merging = { by: 'computer', computer: 'm' };
  const why = (task, ctx) => P.why(task, { nodes: nodes(), merging, ...ctx });
  assert.equal(why(t()), null, 'simply being worked on');
  assert.equal(why(t({ phase: 'merging' })).text, '做完了，等 m 测试合并');
  assert.deepEqual([why(t({ phase: 'merging' }), { nodes: nodes({ online: false }) }).tone, why(t({ phase: 'merging' }), { nodes: nodes({ online: false }) }).text], ['warn', '做完了，等 m 合并，但它连不上']);
  assert.match(why(t({ phase: 'merging' }), { nodes: nodes({ paused: true }) }).text, /它暂停了/);
  assert.equal(why(t({ phase: 'merging' }), { merging: { by: 'github' } }).text, '做完了，等 GitHub 测试合并');
  assert.equal(why(t({ phase: 'unsent' })).text, '做完了，等网络好了交上去');
  assert.match(why(t(), { nodes: [{ pc: 'b', online: false }] }).text, /^b 连不上了/);
  const quota = why(t({ claim: { status: 'quota_wait' }, quotaWait: { reasonText: '额度用完' } }));
  assert.equal(quota.text, '等额度恢复：额度用完');
});

test('the record of a task turns into steps with times', () => {
  const two = '由 dev-1 做；做法见 docs/tasks/1.md；派出 2026-12-31 10:00 +0800；执行：dev-1@pc（codex），完成 2026-12-31 10:30 +0800（用时 20 分钟），做好了；还有一点说明；打回 2026-12-31 11:00 +0800（负责人 AI lead@hub）：图不对；执行：dev-1@pc（codex），完成 2026-12-31 12:30 +0800（用时 1 小时 6 分），改好了';
  const line = P.timeline({ status: 'review', note: two });
  assert.deepEqual([...line.events].map(e => e.kind), ['sent', 'start', 'done', 'redo', 'start', 'done']);
  assert.equal(line.rest, '由 dev-1 做；做法见 docs/tasks/1.md');
  assert.equal(line.events[2].text, '做好了；还有一点说明');
  assert.equal(line.events[2].who, 'dev-1@pc（codex）');
  assert.equal(line.events[1].at, Date.parse('2026-12-31T10:10:00+08:00'));
  assert.equal(line.totalMs, 86 * 60_000);
  assert.equal(P.timeLine({ status: 'review', note: two }).used, 66 * 60_000);

  const stuck = P.timeline({ status: 'blocked', note: '执行：dev-1@pc（doubao），完成 2026-12-31 09:00 +0800（用时 27 秒），阻塞：没权限' });
  assert.deepEqual([stuck.sentAt, stuck.events.at(-1).kind, stuck.events.at(-1).text, stuck.totalMs], [null, 'blocked', '没权限', 27_000]);

  const old = P.timeline({ status: 'done', note: '开始 2026-12-22 23:54 +0800；完成 2026-12-23 00:29 +0800；验收通过 2026-12-23 09:00' });
  assert.deepEqual([...old.events].map(e => e.kind), ['start', 'done', 'accept']);
  assert.equal(old.totalMs, 35 * 60_000);
  assert.equal(P.timeline({ status: 'done', note: '完成 2026-12-23 00:29 +0800，好了' }).totalMs, 0, 'no length known');
  assert.equal(P.timeline({ status: 'todo', note: '报告里写“完成 2026-12-01 10:00 +0800”这种时间' }).events.length, 0, 'a time quoted in a sentence is not a step');

  const sent = '2026-12-31T02:00:00.000Z';
  assert.equal(P.timeLine({ status: 'todo', note: '', dispatchedAt: sent }).word, '派出');
  const back = P.timeLine({ status: 'todo', note: '打回 2026-12-31 11:00 +0800（用户）：重做', dispatchedAt: sent });
  assert.deepEqual([back.word, back.since], ['打回', Date.parse('2026-12-31T11:00:00+08:00')]);
  assert.equal(P.timeLine({ status: 'todo', note: '' }), null);
  assert.equal(P.timeLine({ status: 'running', startedAt: sent }).verb, '已做');
  assert.equal(P.timeLine({ status: 'running', startedAt: sent, phase: 'merging' }).since, undefined);
  assert.deepEqual([P.spanText(20_000), P.spanText(12 * 60_000), P.spanText(65 * 60_000), P.spanText(-5)], ['20 秒', '12 分钟', '1 小时 5 分', '']);
});

test('a project says why its waiting tasks are not picked up only when nobody can', () => {
  const { nobodyFree } = P;
  assert.equal(nobodyFree([]), '');
  assert.equal(nobodyFree([{ name: 'a', away: true }, { name: 'b', away: false, paused: false }]), '');
  assert.equal(nobodyFree([{ name: 'a', away: true }, { name: 'b', paused: true }]), '待做的任务没人接：a 连不上、b 已暂停');
});

test('a round that began within the minute it was sent back is not shown before that', () => {
  const { events } = P.timeline({ note: '派出 2026-12-31 18:00 +0800；打回 2026-12-31 18:01 +0800（用户）：再改；执行：dev-1@pc-a（workbuddy），完成 2026-12-31 18:01 +0800（用时 20 秒），好了' });
  assert.deepEqual([...events].map(e => e.kind), ['sent', 'redo', 'start', 'done']);
  assert.equal(events[2].at, events[1].at);
});
