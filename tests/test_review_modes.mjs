import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendPlanTask, reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';
import { pickReviewTask, REVIEW_MODES } from '../worker/lib/ai-review.mjs';
import { mayApplyAlone } from '../worker/lib/advice.mjs';
import { createMcpHandler, MCP_TOOLS } from '../worker/mcp-server.mjs';
import { handleTaskRoutes } from '../worker/ui/tasks-routes.mjs';

const add = (text, params) => appendPlanTask(text, { title: 'Check output', ...params }).content;
const tasks = s => parseMarkdownPlan(s).tasks;
const deliver = (text, who = 'dev') => text.replace('| 待做 |', '| 已做 |').replace(/ \|\n$/, '；执行：' + who + '@node（mock），完成 2026-12-29 11:00 +0800 |\n');
const pick = (t, level) => pickReviewTask([t], level, { roleNames: [level] });

test('default output stays compatible and human review survives a redo and blocks automatic advice', () => {
  assert.equal(add('', {}), add('', { reviewMode: 'auto' }));
  assert.throws(() => add('', { reviewMode: 'skip' }), /验收方式/);
  const doc = deliver(add('', { reviewMode: 'manual', assignee: 'dev' }));
  const [t] = tasks(doc);
  assert.equal(t.reviewStage, 'user');
  assert.equal(pick(t, 'lead'), null);
  assert.equal(pick(t, 'gm'), null);
  assert.equal(mayApplyAlone({ sure: true, action: 'accept' }, t), false);
  const back = reviewPlanRow(doc, { id: 1, verdict: 'redo', note: 'check again' }).content;
  assert.equal(tasks(back.replace('| 未做 |', '| 已做 |'))[0].reviewStage, 'user');
  assert.equal(tasks(reviewPlanRow(doc, { id: 1, verdict: 'accept' }).content)[0].status, 'done');
  assert.equal(tasks(deliver(add('', { note: 'Example [review:manual]；' })))[0].reviewStage, 'lead');
});

test('manager review supports escalation and does not reroute a question or allow self review', () => {
  const text = deliver(add('', { reviewMode: 'manager', assignee: 'dev' }));
  const [t] = tasks(text);
  assert.equal(pick(t, 'lead'), null);
  assert.equal(pick(t, 'gm'), t);
  assert.equal(pick({ ...t, doer: 'gm@node' }, 'gm'), null);
  assert.ok(pick({ ...t, status: 'blocked', question: { text: 'help' } }, 'lead'));
  const escalated = reviewPlanRow(text, { id: 1, verdict: 'user', note: 'need a decision' }).content;
  assert.equal(tasks(escalated)[0].reviewStage, 'user');
  assert.throws(() => add('', { reviewMode: 'manager', assignee: 'gm' }), /自己/);
});

test('work continues while the lead reviews, only the final report waits for all approvals', () => {
  const first = deliver(add('', { assignee: 'dev' }));
  const second = add(first, { assignee: 'dev', dependsOn: [1] });
  const opts = { reviewMode: 'batch', assignee: 'gm', dependsOn: [1, 2] };
  const doc = add(second, opts);
  const next = (text, id) => pickNextTask(parseMarkdownPlan(text), { id, onlyNamed: true }).task?.id;
  assert.equal(next(doc, 'dev'), 2);
  assert.equal(pick(tasks(doc)[0], 'lead').id, 1);
  assert.deepEqual(tasks(doc)[2].waitsAccepted, [1, 2]);
  assert.equal(next(doc, 'gm'), undefined);
  const finished = doc.replace('| 待做 |', '| 已做 |');
  const reviewed = reviewPlanRow(finished, { id: 1, verdict: 'accept' }).content;
  assert.equal(next(reviewed, 'gm'), undefined);
  const ready = reviewPlanRow(reviewed, { id: 2, verdict: 'accept' }).content;
  assert.equal(next(ready, 'gm'), 3);
  assert.equal(pick(tasks(deliver(ready, 'gm'))[2], 'lead').id, 3);
  assert.equal(pick(tasks(deliver(ready, 'lead'))[2], 'gm').id, 3);
  for (const bad of [{ dependsOn: [] }, { dependsOn: [1, 'bad'] }, { assignee: '' }, { dependsOn: [17] }]) {
    assert.throws(() => add(second, { ...opts, ...bad }));
  }
});

test('MCP passes the selected mode and the hub validates the manager role', async () => {
  const tool = MCP_TOOLS.find(t => t.name === 'fleet_task_add');
  assert.deepEqual(tool.inputSchema.properties.reviewMode.enum, REVIEW_MODES);
  let data;
  const call = createMcpHandler({ dispatchTask: async p => { data = p; return { ok: true }; } });
  await call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_task_add',
    arguments: { repo: 'org/example', title: 'title', dryRun: true, reviewMode: 'manager' } } });
  assert.equal(data.reviewMode, 'manager');
  const config = { pc: 'local', projects: [{ repo: data.repo, roles: [{ id: 'dev' }] }] };
  const send = async () => {
    let response;
    await handleTaskRoutes({ method: 'POST', headers: {} }, {}, {}, '/api/tasks/add', {
      runner: { config }, readJsonBody: async () => data,
      dispatchTaskFn: async opts => ({ mode: opts.reviewMode }),
      sendJson: (_, status, body) => { response = { status, body }; },
    });
    return response;
  };
  assert.equal((await send()).status, 400);
  config.projects[0].roles.push({ id: 'gm' });
  assert.equal((await send()).body.mode, 'manager');
  data.reviewMode = 'invalid';
  assert.equal((await send()).status, 400);
});
