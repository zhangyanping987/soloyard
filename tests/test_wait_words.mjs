// Words in an AI's report must not steer the schedule, rings of waiting must be seen, and stale “wait” advice must go.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { updatePlanRow } from '../templates/merge-finish.mjs';
import { defaultClassifyError } from '../worker/adapters/base.mjs';
import { knownAdvice, waitingOn, waitIsOver } from '../worker/lib/advice.mjs';
import { parseRetryAfterMs } from '../worker/lib/retry-time.mjs';
import { editPlanRow, reassignNote } from '../worker/lib/tasks-cli.mjs';
import { parseMarkdownPlan, systemText } from '../worker/sources/markdown-plan.mjs';

const plan = rows => `| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const parse = rows => parseMarkdownPlan(plan(rows.map(([id, state, note]) => [id, 'T', 's', state, note]))).tasks;
const REAL = '由 dev-6 做；节点: chb；验收标准：界面能用；执行：dev-6@chb（codex），完成 2027-01-01 02:10 +0800（用时 30 分），逻辑做好了，界面那三处要等 174 接上才算完，节点: laptop 上没试；打回 2027-01-01 03:00 +0800（总经理）：由美术补图后再看';

test('only the request and clauses that are nothing but an order count', () => {
  const [t] = parse([[181, '待做', REAL]]);
  assert.deepEqual([t.waits, t.assignee, t.targetPc], [[], 'dev-6', 'chb']);
  const [u] = parse([[5, '待做', '做界面；执行：a@b（c），完成 2027-01-01 02:10 +0800，好了；打回 2027-01-01 03:00 +0800：重来；等 3、4 验收；需:gpu；节点:pc-a；由 dev-2 做；用户当面叫']]);
  assert.deepEqual([u.waits, u.waitsAccepted, u.needs, u.targetPc, u.assignee, u.inPerson], [[3, 4], [3, 4], ['gpu'], 'pc-a', 'dev-2', true]);
  // Dispatch writes its date before some requests.
  assert.deepEqual(parse([[6, '待做', '派出 2027-01-01 02:10 +0800；要先等 3 做完']])[0].waits, [3]);
  assert.equal(systemText('等 3；随便'), '等 3；随便');
});

test('reports written into the task list carry no orders', () => {
  const row = updatePlanRow(plan([[1, 'A', 's', '进行中', '']]), { task: 1, status: 'done', role: 'd', pc: 'a', cli: 'x', headline: '做好了，等 174，节点: chb，需:gpu，由美术做' }).text;
  const [t] = parseMarkdownPlan(row).tasks;
  assert.deepEqual([t.waits, t.targetPc, t.needs, t.assignee], [[], null, [], null]);
});

test('changing a task touches the words that count, not the report', () => {
  const moved = reassignNote(REAL, { who: 'dev-2', pc: 'pc-a' });
  assert.ok(moved.startsWith('由 dev-2 做；节点: pc-a；') && moved.includes('节点: laptop 上没试') && moved.includes('由美术补图后再看'));
  const note = '等 174；执行：a@b（c），完成 2027-01-01 02:10 +0800，要等 174 接上；等 174、9';
  const out = editPlanRow(plan([[181, 'A', 's', '待做', note]]), { id: 181, action: 'unwait', waitFor: 174 });
  const [t] = parseMarkdownPlan(out.content).tasks;
  assert.deepEqual(t.waits, [9]);
  assert.ok(out.note.includes('要等 174 接上'));
});

test('rings of waiting are found, listed once and offer a way out', () => {
  const tasks = parse([[174, '待做', '等 171、181'], [181, '待做', '等 174'], [171, '已做', '验收通过'], [190, '待做', '等 181'], [7, '待做', '等 7'], [8, '阻塞', '等 9'], [9, '待做', '等 8']]);
  const by = id => tasks.find(t => t.id === id);
  assert.deepEqual([by(174).waitLoop, by(181).waitLoop, by(190).waitLoop, by(7).waitLoop, by(9).waitLoop], [[174, 181], [174, 181], undefined, [7], undefined]);
  const window = {};
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/plain.js', import.meta.url), 'utf8'), { window });
  const P = window.FleetPlain;
  const why = id => P.why(by(id), { tasks });
  assert.equal(why(174).text, '互相在等：#174 等 #181，#181 又等 #174，谁都开不了工');
  assert.deepEqual([174, 181, 190].map(id => P.needsYou(by(id), true, why(id))), ['loop', '', '']);
  assert.equal(why(174).waitFor, 181);
  assert.equal(why(190).text, '等 #181，它和 #174 互相在等');
});

test('“wait for #N” does not explain work that already ran, and ends when #N does', () => {
  const task = (status, note) => ({ id: 177, repo: 'r', status, note, waits: [170], waitsAccepted: [170] });
  const dep = status => [{ id: 170, repo: 'r', status }];
  const stuck = task('blocked', '等 170 验收；执行：d@p（workbuddy），完成 2027-01-01 02:00 +0800，阻塞：出错');
  assert.equal(knownAdvice(stuck, dep('review')), null);
  const fresh = task('blocked', '等 170 验收');
  const result = knownAdvice(fresh, dep('review'));
  const rec = { result, waitingOn: waitingOn(result, fresh, dep('review')) };
  assert.deepEqual(rec.waitingOn, [170]);
  assert.equal(waitIsOver(rec, fresh, dep('review')), false);
  assert.equal(waitIsOver(rec, fresh, dep('done')), true);
  // Records saved before.
  assert.equal(waitIsOver({ result }, stuck, dep('review')), true);
  assert.equal(waitIsOver({ result: { action: 'wait', cause: '在等网络' }, waitingOn: [] }, stuck, dep('done')), false);
});

const LIMIT = '[acp] prompt error: HTTP 429: code 6004 您的使用量已超出频率限制，将在 2027-01-01 17:28:36 UTC+8 重置，您也可以切换其他模型继续使用。（requestId abc）。这个模型的用量窗口已满，按提示的时间重置；现在可以先换个模型。';

test('the usage limit WorkBuddy reports is a quota, until the time it names', () => {
  const now = Date.parse('2027-01-01T16:28:36+08:00');
  assert.equal(parseRetryAfterMs(LIMIT, now), 3_600_000);
  for (const text of ['将于 2027-01-01 17:28 重置', '将在 17:28 北京时间恢复', '将于 2027-01-01 17:28:00+08:00 重置']) {
    const ms = parseRetryAfterMs(text.includes('北京') || text.includes('+08') ? text : `${text}`, now);
    assert.ok(ms > 0, text);
  }
  assert.equal(parseRetryAfterMs(LIMIT, now + 2 * 3_600_000), null);
  const cls = defaultClassifyError(LIMIT, 1);
  assert.equal(cls.kind, 'quota_exceeded');
  assert.ok(cls.cooldownMs >= 60_000);
  assert.equal(defaultClassifyError('status 429', 1).kind, 'quota_exceeded');
  for (const chat of ['if (res.status === 429) retry();', '第 429 行改好了', '请求超过了长度限制时返回错误']) assert.equal(defaultClassifyError(chat, 0).kind, 'ok', chat);
  assert.equal(defaultClassifyError('line 429 failed', 1).kind, 'unknown');
});
