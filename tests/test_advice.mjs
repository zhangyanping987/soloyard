import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { adviceSig, buildAdvicePrompt, knownAdvice, loadAdvice, mayApplyAlone, readAdvice, waitsForUser } from '../worker/lib/advice.mjs';
import { windowsBashDir } from '../worker/lib/platform.mjs';
import { reassignNote, reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { adviceRound, handleAdviceRoutes } from '../worker/ui/advice-routes.mjs';

const lead = { id: 'lead', aliases: ['负责人'] };
const dev2 = { id: 'dev-2', aliases: ['开发工程师2'], cli: 'doubao', nodeId: 'n2', pc: 'laptop' };
const blocked = (x = {}) => ({ repo: 'o/r', id: 7, title: 'T', status: 'blocked', note: '由 开发工程师3 做；节点:pc-b；跑不了命令', reviewStage: 'lead', ...x });

test('advice: only work that waits for the user is looked at', () => {
  assert.equal(waitsForUser(blocked(), [lead]), 'blocked');
  assert.equal(waitsForUser(blocked({ status: 'review' }), [lead]), '');
  assert.equal(waitsForUser(blocked({ status: 'review' }), [dev2]), 'review');
  assert.equal(waitsForUser(blocked({ status: 'review', reviewStage: 'user' }), [lead]), 'review');
  assert.equal(waitsForUser(blocked({ claim: {} }), []), '');
  assert.equal(waitsForUser(blocked({ status: 'todo' }), []), '');
});

test('advice: waiting for another task needs no AI, and one that finished no longer counts', () => {
  const t = blocked({ waits: [5, 6], waitsAccepted: [6] });
  const at = (a, b) => [{ repo: 'o/r', id: 5, status: a }, { repo: 'o/r', id: 6, status: b }, { repo: 'x/y', id: 5, status: 'todo' }];
  assert.match(knownAdvice(t, at('todo', 'done')).cause, /#5/);
  assert.match(knownAdvice(t, at('review', 'review')).cause, /#6/);
  assert.equal(knownAdvice(t, at('review', 'done')), null);
});

test('advice: an answer becomes a known step or nothing to click', () => {
  const read = (raw, need = 'blocked') => readAdvice({ cause: '原因', sure: true, ...raw }, { need, roles: [dev2] });
  assert.equal(read({ action: 'redo', note: '再来' }).action, 'redo');
  assert.deepEqual((({ action, role, rolePc, roleName }) => [action, role, rolePc, roleName])(read({ action: 'reassign', role: 'dev-2' })), ['reassign', 'dev-2', 'laptop', '开发工程师2']);
  for (const bad of [{ action: 'reassign', role: 'nobody' }, { action: 'fix', fix: 'format-disk' }, { action: 'accept', checked: ['x'] }, { action: 'rm -rf' }, { action: 'redo' }]) {
    const out = read(bad);
    assert.deepEqual([out.action, out.sure], ['user', false], JSON.stringify(bad));
  }
  assert.equal(read({ action: 'accept' }, 'review').action, 'user');
  assert.equal(read({ action: 'accept', checked: ['跑了测试'] }, 'review').action, 'accept');
  assert.equal(readAdvice({ action: 'redo' }, { need: 'blocked' }), null);
});

test('advice: nothing that is the user\'s to decide happens without a click', () => {
  const a = { action: 'redo', cause: '网络断了', note: '再做一次', sure: true };
  assert.equal(mayApplyAlone(a, blocked()), true);
  assert.equal(mayApplyAlone({ ...a, sure: false }, blocked()), false);
  assert.equal(mayApplyAlone(a, blocked({ reviewStage: 'user' })), false);
  assert.equal(mayApplyAlone(a, blocked({ question: { text: '?' } })), false);
  assert.equal(mayApplyAlone({ ...a, note: '删除旧文件再做' }, blocked()), false);
  assert.equal(mayApplyAlone({ ...a, note: '先放宽权限' }, blocked()), false);
  assert.equal(mayApplyAlone({ ...a, action: 'fix', fix: 'restart' }, blocked()), false);
  assert.equal(mayApplyAlone({ ...a, action: 'fix', fix: 'resync' }, blocked()), true);
  assert.equal(mayApplyAlone({ ...a, action: 'user' }, blocked()), false);
  const twice = '；打回 2026-12-28 10:00 +0800（主控 AI codex@hub）：x'.repeat(2);
  assert.equal(mayApplyAlone(a, blocked({ note: `x${twice}` })), false);
});

test('advice: handing a task over changes who does it and where, nothing else', () => {
  assert.equal(reassignNote('由开发工程师3（WorkBuddy）做，其他人跳过；节点:pc-b；不开 Unity', { who: '开发工程师2', pc: 'laptop' }), '由 开发工程师2 做，其他人跳过；节点:laptop；不开 Unity');
  assert.equal(reassignNote('随便谁', { who: 'dev-2' }), '随便谁；由 dev-2 做');
  const plan = '| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n| 7 | T | 计划 | 阻塞 | 由 A 做 |\n| 8 | U | 计划 | 阻塞 | 由 A 做 |\n';
  const out = reviewPlanRow(plan, { id: 7, verdict: 'redo', note: '换人', reviewer: 'x', assign: { who: 'B' } }).content.split('\n');
  assert.match(out[2], /\| 未做 \| 由 B 做；打回 /);
  assert.equal(out[3], '| 8 | U | 计划 | 阻塞 | 由 A 做 |');
});

test('advice: the prompt offers only steps that fit', () => {
  const p = need => buildAdvicePrompt({ task: blocked(), need, roles: [dev2] });
  assert.match(p('blocked'), /reassign/);
  assert.doesNotMatch(p('blocked'), /- accept/);
  assert.match(p('review'), /- accept/);
});

test('windows: the real bash that comes with Git is put before the empty WSL one', () => {
  const has = files => f => files.map(x => x.toLowerCase()).includes(f.toLowerCase());
  const git = 'D:\\Program Files\\Git';
  const wsl = 'C:\\Windows\\System32\\bash.exe';
  const files = [wsl, `${git}\\cmd\\git.exe`, `${git}\\bin\\bash.exe`];
  assert.equal(windowsBashDir(`C:\\Windows\\System32;${git}\\cmd`, { exists: has(files) }), `${git}\\bin`);
  assert.equal(windowsBashDir(`${git}\\cmd`, { exists: has(files) }), `${git}\\bin`);
  assert.equal(windowsBashDir(`${git}\\bin;C:\\Windows\\System32`, { exists: has(files) }), '');
  assert.equal(windowsBashDir('C:\\Windows\\System32', { exists: has([wsl]) }), '');
});

async function hub(tasks, { mode, answers }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-advice-'));
  const calls = { reviews: [], asked: 0 };
  let job = null;
  const runner = {
    dataDir, config: { pc: 'hub', nodeRole: 'hub', advice: { mode }, ui: { peers: [] } }, _writeAudit() {},
    startDiagnosis(problem, { diagnose }) {
      if (!answers.length) return { none: true, reason: '没有能用的 AI' };
      job = { id: 'j', cli: 'codex', pc: 'hub', state: 'running' };
      calls.asked += 1;
      diagnose('codex', problem, this.config, {}).then(r => Object.assign(job, { state: 'done', result: r }), err => Object.assign(job, { state: 'failed', error: err.message }));
      return { ...job };
    },
    getDiagnosis: () => ({ ...job }),
  };
  const opts = {
    loopback: true, working: new Set(), pollMs: 5,
    adviseFn: async (_cli, { need, roles }) => readAdvice(answers.shift(), { need, roles }),
    reviewFn: async r => { calls.reviews.push(r); tasks.find(t => t.id === r.id).status = 'todo'; return { title: 'T' }; },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (r, status, obj) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(obj)); };
    if (url.pathname === '/api/fleet/overview') return send(res, 200, { tasks, nodes: [{ id: 'local', name: 'hub', projects: [{ repo: 'o/r', branch: 'dev', roles: [dev2] }] }] });
    if (url.pathname === '/api/feedback/context') return send(res, 200, { recentEvents: [] });
    const body = await new Promise(done => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => done(s ? JSON.parse(s) : {})); });
    await handleAdviceRoutes(req, res, url, url.pathname, { runner, port: server.address().port, sendJson: send, readJsonBody: async () => body, ...opts });
  });
  await new Promise(done => { server.listen(0, '127.0.0.1', done); });
  const { port } = server.address();
  const post = async (p, body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  return { runner, port, opts, calls, post, async end() { await new Promise(done => { server.close(done); server.closeAllConnections?.(); }); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('advice: suggested once per situation, done on the click, refused when the task moved on', async () => {
  const task = blocked();
  const h = await hub([task], { mode: 'suggest', answers: [{ cause: '那台电脑跑不了命令', action: 'reassign', role: 'dev-2', note: '照原要求做', sure: true }] });
  try {
    await adviceRound(h.runner, h.port, h.opts);
    await adviceRound(h.runner, h.port, h.opts);
    assert.equal(h.calls.asked, 1);
    assert.equal(h.calls.reviews.length, 0);
    assert.equal(loadAdvice(h.runner.dataDir)['o/r#7'].sig, adviceSig(task));
    const note = task.note;
    task.note += '；别人改过';
    assert.equal((await h.post('/api/advice/apply', { repo: 'o/r', task: 7 })).status, 409);
    task.note = note;
    const out = await h.post('/api/advice/apply', { repo: 'o/r', task: 7 });
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.deepEqual([h.calls.reviews[0].verdict, h.calls.reviews[0].assign], ['redo', { who: '开发工程师2', pc: 'hub' }]);
    assert.equal(out.data.items['o/r#7'].state, 'applied');
    assert.equal((await h.post('/api/advice/apply', { repo: 'o/r', task: 7 })).status, 400);
  } finally { await h.end(); }
});

test('advice: in auto mode a sure and harmless step happens, a matter for the user stays', async () => {
  const mine = blocked({ id: 8, status: 'review', reviewStage: 'user' });
  const h = await hub([blocked(), mine], { mode: 'auto', answers: [{ cause: '断网了', action: 'redo', note: '再做一次', sure: true }, { cause: '做好了', action: 'accept', checked: ['看过'], sure: true }] });
  try {
    await adviceRound(h.runner, h.port, h.opts);
    assert.deepEqual(h.calls.reviews.map(r => [r.id, r.verdict]), [[7, 'redo']]);
    assert.equal(loadAdvice(h.runner.dataDir)['o/r#8'].state, 'ready');
  } finally { await h.end(); }
});

test('advice: without an AI on the main computer it says so; off means off', async () => {
  const h = await hub([blocked()], { mode: 'suggest', answers: [] });
  try {
    await adviceRound(h.runner, h.port, h.opts);
    assert.deepEqual((({ state, noAi }) => [state, noAi])(loadAdvice(h.runner.dataDir)['o/r#7']), ['failed', true]);
    assert.equal((await h.post('/api/advice/mode', { mode: 'off' })).data.mode, 'off');
    assert.equal(await adviceRound(h.runner, h.port, h.opts), null);
    h.runner.config.nodeRole = 'worker';
    assert.equal((await h.post('/api/advice', { repo: 'o/r', task: 7 })).status, 403);
  } finally { await h.end(); }
});
