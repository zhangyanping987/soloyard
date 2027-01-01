import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { latestReply } from '../worker/lib/questions.mjs';
import { fileURLToPath } from 'node:url';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { updatePlanRow } from '../templates/merge-finish.mjs';
import { runDoctor } from '../worker/lib/doctor.mjs';
import { buildAutoStartSpec, findBinary, isDesktopAppBinary, isOwnService, scheduleServiceRestart } from '../worker/lib/platform.mjs';
import { reviewPlanRow, reviewPlanTask } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const makeTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-review-'));
const PLAN = [
  '| # | 任务 | 来源 | 状态 | 说明 |',
  '|---|---|---|---|---|',
  '| 1 | 登录页 | 计划 | 已做 | 由 dev-1 做；执行：dev-1@pc（codex），完成 2026-12-28 08:00 +0800 |',
  '| 2 | 首页 | 计划 | 阻塞 | 由 dev-1 做 |',
  '| 3 | 关于页 | 计划 | 未做 | 由 dev-1 做 |',
  '',
].join('\n');
const statusOf = (text, id) => parseMarkdownPlan(text, { repo: 'o/r' }).tasks.find(t => t.id === id);

test('review accepts finished work and sends finished or blocked work back with a reason', () => {
  const accepted = reviewPlanRow(PLAN, { id: 1, verdict: 'accept', reviewer: '用户' }).content;
  assert.equal(statusOf(accepted, 1).status, 'done');
  assert.throws(() => reviewPlanRow(accepted, { id: 1, verdict: 'accept' }), /已经验收过了/);

  // Reopening accepted work must not leave the acceptance mark behind, or the redone work would skip review.
  const reopened = reviewPlanRow(accepted, { id: 1, verdict: 'redo', note: '按钮|太小\n要大一点' }).content;
  assert.equal(statusOf(reopened, 1).status, 'todo');
  assert.equal(statusOf(reopened, 1).assignee, 'dev-1');
  assert.match(statusOf(reopened, 1).note, /按钮／太小 要大一点/);
  assert.equal(statusOf(reopened.replace('| 未做 | 由 dev-1 做；执行', '| 已做 | 由 dev-1 做；执行'), 1).status, 'review');

  assert.equal(statusOf(reviewPlanRow(PLAN, { id: 2, verdict: 'redo', note: '已解决' }).content, 2).status, 'todo');
  assert.equal(statusOf(reviewPlanRow(PLAN, { id: 2, verdict: 'redo' }).content, 2).status, 'todo', 'a blocked task may simply run again');
  assert.throws(() => reviewPlanRow(PLAN, { id: 2, verdict: 'accept' }), /不在待验收/);
  assert.throws(() => reviewPlanRow(PLAN, { id: 3, verdict: 'redo', note: 'x' }), /不能打回/);
  assert.throws(() => reviewPlanRow(PLAN, { id: 1, verdict: 'redo' }), /写清楚/);
  assert.throws(() => reviewPlanRow(PLAN, { id: 9, verdict: 'accept' }), /没有 #9/);
});

test('sending back twice is no error: the same words change nothing, new words are added', () => {
  const once = reviewPlanRow(PLAN, { id: 1, verdict: 'redo', note: '按钮太小', reviewer: '用户' }).content;
  const same = reviewPlanRow(once, { id: 1, verdict: 'redo', note: '按钮太小', reviewer: '用户' });
  assert.equal(same.already, 'same');
  assert.equal(same.content, once);
  const added = reviewPlanRow(once, { id: 1, verdict: 'redo', note: '颜色也要改', reviewer: '用户' });
  assert.equal(added.already, 'added');
  const task = statusOf(added.content, 1);
  assert.equal(task.status, 'todo');
  assert.equal(latestReply(task.note).text, '按钮太小。补充：颜色也要改', 'the worker reads both');
  assert.equal(task.note.match(/打回 \d{4}-/g).length, 1, 'counts as one round of rework');
  assert.throws(() => reviewPlanRow(once.replace('| 未做 | 由 dev-1 做；执行', '| 进行中 | 由 dev-1 做；执行'), { id: 1, verdict: 'redo', note: 'x' }), /等它交回来/);
});

test('a task kept for the person starts once the person sends it back, not when an AI does', () => {
  const kept = PLAN.replace('| 已做 | 由 dev-1 做；', '| 已做 | 用户当面叫：等密钥；由 dev-1 做；');
  assert.notEqual(kept, PLAN);
  assert.equal(statusOf(reviewPlanRow(kept, { id: 1, verdict: 'redo', note: 'x' }).content, 1).inPerson, true);
  assert.equal(statusOf(reviewPlanRow(kept, { id: 1, verdict: 'redo', note: 'x', startNow: true }).content, 1).inPerson, false);
});

test('after a decision the board changes at once and does not ask again while the list is still old', () => {
  const src = fs.readFileSync(new URL('../worker/ui/web/task-view.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('let sentTasks = [];'), src.indexOf('function updateReviewOptions'));
  const { withSentTasks, decidedTasks } = new Function(`${code}; return { withSentTasks, decidedTasks };`)();
  const old = { repo: 'a/b', id: 10, status: 'review', note: '做完了' };
  decidedTasks.set('a/b#10', { was: 'review', note: old.note, status: 'todo', at: Date.now() });
  assert.equal(withSentTasks([old])[0].status, 'todo');
  assert.equal(withSentTasks([old])[0].status, 'todo', 'every refresh until the list has caught up');
  assert.equal(withSentTasks([{ ...old, note: '做完了；打回', status: 'running' }])[0].status, 'running');
  assert.equal(withSentTasks([old])[0].status, 'review', 'the real list has the last word');
});

test('a worker cannot accept its own work through its summary', () => {
  const env = { task: 3, status: 'done', role: 'dev-1', pc: 'pc', cli: 'codex', summary: '都好了，验收通过', startedAt: '2026-12-28T00:00:00Z', finishedAt: '2026-12-28T00:01:00Z' };
  assert.equal(statusOf(updatePlanRow(PLAN, env).text, 3).status, 'review');
});

test('reviewPlanTask pushes the verdict to the branch', async () => {
  const tmp = makeTmp();
  try {
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@local', ...args], { cwd, encoding: 'utf8' });
    const bare = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'dev', bare]);
    execFileSync('git', ['init', '-q', '-b', 'dev', seed]);
    fs.writeFileSync(path.join(seed, 'plan.md'), PLAN);
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'push', '-q', bare, 'dev');
    const out = await reviewPlanTask({ repo: `file://${bare.replaceAll('\\', '/')}`, id: 1, verdict: 'accept', reviewer: 'gm' });
    assert.equal(out.title, '登录页');
    assert.equal(statusOf(git(bare, 'show', 'dev:plan.md'), 1).status, 'done');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/tasks/review forwards the verdict, limits leads to their repository, and refuses worker nodes', async () => {
  const calls = [];
  const post = async (config, body) => {
    const runner = { config, runtimeDir: os.tmpdir(), mirrorsDir: os.tmpdir(), getSnapshot: () => ({ tasks: [], activeRuns: [], activeClaims: [], conflicts: [] }), async evaluateRepo() {} };
    const ui = createUiServer({ runner, reviewTaskFn: async p => { calls.push(p); return { ok: true, id: p.id, verdict: p.verdict, title: 'x' }; } });
    const { port } = await ui.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/tasks/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return res.status;
    } finally {
      await ui.close();
    }
  };
  const hub = { pc: 'hub', projects: [{ repo: 'o/r', branch: 'dev2' }] };
  assert.equal(await post(hub, { repo: 'o/r', task: 1, verdict: 'accept' }), 200);
  assert.deepEqual([calls[0].branch, calls[0].id, calls[0].verdict, calls[0].reviewer], ['dev2', 1, 'accept', '用户']);
  assert.equal(await post(hub, { repo: 'o/r', task: 1, verdict: 'accept', reviewer: 'lead:o/other' }), 403);
  assert.equal(await post(hub, { repo: 'o/r', task: 1, verdict: 'accept', selected: ['a.png', 'b.png'] }), 200);
  assert.match(calls.pop().note, /选用 a\.png、b\.png/);
  assert.equal(await post(hub, { repo: 'o/r', verdict: 'accept' }), 400);
  assert.equal(await post({ ...hub, nodeRole: 'worker' }, { repo: 'o/r', task: 1, verdict: 'accept' }), 403);
  assert.equal(calls.length, 1);
});

test('a policy violation by the current worker blocks the task; a stale worker is still rejected', () => {
  const policy = { protectedPaths: ['.github/**'], testPathPatterns: [] };
  const envelope = { schemaVersion: 1, task: 7, epoch: 2, role: 'dev-1', status: 'done', summary: '改好了' };
  const changes = [{ status: 'M', path: '.github/workflows/x.yml' }];
  assert.equal(evaluateMergeGate({ envelope, policy, currentClaimEpoch: 2, changes }).trusted, true);
  assert.equal(evaluateMergeGate({ envelope, policy, currentClaimEpoch: 3, changes }).trusted, false);

  const tmp = makeTmp();
  try {
    const f = n => path.join(tmp, n);
    fs.writeFileSync(f('policy.json'), JSON.stringify(policy));
    fs.writeFileSync(f('changes'), 'M\t.github/workflows/x.yml\n');
    const run = epoch => {
      fs.writeFileSync(f('env.json'), JSON.stringify(envelope));
      return spawnSync(process.execPath, [path.join(root, 'templates', 'merge-gate.mjs'), '--envelope', f('env.json'), '--policy', f('policy.json'),
        '--changes', f('changes'), '--claim-epoch', String(epoch), '--block-on-violation']).status;
    };
    assert.equal(run(3), 1);
    assert.equal(JSON.parse(fs.readFileSync(f('env.json'), 'utf8')).status, 'done');
    assert.equal(run(2), 0);
    const blocked = JSON.parse(fs.readFileSync(f('env.json'), 'utf8'));
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.summary, /不能改的地方.*改好了/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a desktop app launcher is not picked up as a CLI', () => {
  const tmp = makeTmp();
  try {
    const app = path.join(tmp, 'workbuddy.exe');
    fs.writeFileSync(app, '');
    assert.equal(findBinary([app]), app);
    fs.mkdirSync(path.join(tmp, 'resources'));
    fs.writeFileSync(path.join(tmp, 'resources', 'app.asar'), '');
    assert.equal(isDesktopAppBinary(app), true);
    assert.equal(findBinary([app]), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('recent events survive a restart and leave out noise', () => {
  const tmp = makeTmp();
  try {
    const make = () => new FleetRunner({ pc: 'pc', dataDir: tmp, projects: [] }, { baseDir: tmp });
    const runner = make();
    runner._writeAudit({ event: 'run_start', repo: 'o/r', task: 1, title: 't', role: 'dev-1', cli: 'codex' });
    runner._writeAudit({ event: 'signal', repo: 'o/r', outcome: 'ok' });
    runner._writeAudit({ event: 'run_end', repo: 'o/r', task: 1, status: 'done' });
    for (let i = 0; i < 30; i += 1) {
      runner._writeAudit({ event: 'evaluate_error', repo: 'o/r', error: '连不上 GitHub，过一会儿会自动重试' });
      runner._writeAudit({ event: 'evaluate_error', repo: 'o/r', error: "Git 操作没成功：unable to access 'https://github.com/o/r.git/': schannel: server closed abruptly (missing close_notify)" });
      runner._writeAudit({ event: 'signal', repo: 'o/r', outcome: 'error', error: 'o/r: 连不上 GitHub，过一会儿会自动重试' });
    }
    for (const r of [runner, make()]) {
      assert.deepEqual(r.getSnapshot().recentEvents.map(e => e.event), ['run_start', 'run_end']);
    }
    assert.equal(fs.readFileSync(path.join(tmp, 'audit.log'), 'utf8').match(/evaluate_error/g).length, 60, 'the full record keeps them');
    runner._writeAudit({ event: 'evaluate_error', repo: 'o/r', error: 'o/r 的 dev 分支里没有任务表 plan.md' });
    runner._writeAudit({ event: 'dispatch_error', repo: 'o/r', task: 2, error: '连不上 GitHub，过一会儿会自动重试' });
    assert.deepEqual(runner.getSnapshot().recentEvents.map(e => e.event), ['run_start', 'run_end', 'evaluate_error', 'dispatch_error']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('automatic account switching only warns when there is another account to switch to', async () => {
  const codes = async accounts => (await runDoctor({ pc: 'pc', projects: [], cliAccounts: { codex: { autoFailover: true, accounts } } }))
    .alerts.map(a => a.code);
  assert.ok(!(await codes([{ id: 'a' }, { id: 'b', enabled: false }])).includes('account_autofailover:codex'));
  assert.ok((await codes([{ id: 'a' }, { id: 'b' }])).includes('account_autofailover:codex'));
});

// The real restart, on Windows only: elsewhere it could restart a service installed on this machine.
test('a restart on Windows starts the program from a path with spaces, with and without auto-start', { skip: process.platform !== 'win32' }, async () => {
  const tmp = makeTmp();
  const oldAppData = process.env.APPDATA;
  try {
    const dir = path.join(tmp, 'my fleet');
    fs.mkdirSync(dir);
    process.env.APPDATA = path.join(tmp, 'app data');
    const entry = path.join(dir, 'entry.mjs');
    const config = path.join(dir, 'worker.json');
    const out = path.join(dir, 'out.json');
    fs.writeFileSync(entry, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.argv.slice(2), process.env.AGENT_FLEET_RESTARTING]));`);
    for (const [mode, installed] of [['detached-respawn', ''], ['detached-respawn', path.join(dir, 'another.json')], ['service-handover', config]]) {
      fs.rmSync(out, { force: true });
      if (installed) {
        const spec = buildAutoStartSpec(entry, installed);
        fs.mkdirSync(path.dirname(spec.filePath), { recursive: true });
        fs.writeFileSync(spec.filePath, spec.content);
      }
      assert.equal(scheduleServiceRestart(entry, config).mode, mode);
      for (let i = 0; i < 60 && !fs.existsSync(out); i += 1) await new Promise(r => setTimeout(r, 250));
      await new Promise(r => setTimeout(r, 200));
      assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), [['up', '--config', config], '1']);
    }
  } finally {
    process.env.APPDATA = oldAppData;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a replacement process waits for the old one to release the port', async () => {
  const tmp = makeTmp();
  const blocker = http.createServer();
  await new Promise(r => blocker.listen(0, '127.0.0.1', r));
  const { port } = blocker.address();
  const config = path.join(tmp, 'worker.json');
  fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, pc: 'pc', dataDir: tmp, projects: [], trigger: { mode: 'direct' } }));
  const child = spawn(process.execPath, [path.join(root, 'bin', 'agent-fleet.mjs'), 'up', '--config', config, '--port', String(port)], {
    env: { ...process.env, AGENT_FLEET_RESTARTING: '1' }, stdio: 'ignore',
  });
  try {
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(child.exitCode, null);
    await new Promise(r => blocker.close(r));
    let ok = false;
    for (let i = 0; i < 40 && !ok; i += 1) {
      ok = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.ok, () => false);
      if (!ok) await new Promise(r => setTimeout(r, 250));
    }
    assert.ok(ok);
  } finally {
    const gone = new Promise(r => child.once('exit', r));
    child.kill();
    await gone;
    blocker.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a program started by hand from a desktop terminal is not taken for the background service', () => {
  assert.equal(isOwnService({ INVOCATION_ID: 'x', SYSTEMD_EXEC_PID: '7' }, 7), true);
  assert.equal(isOwnService({ INVOCATION_ID: 'x', SYSTEMD_EXEC_PID: '3' }, 7), false, 'it would stop and not come back');
  assert.equal(isOwnService({ INVOCATION_ID: 'x' }, 7), true, 'older systemd says no more than this');
  assert.equal(isOwnService({}, 7), false);
});

// decide() and the list it corrects, cut out of the page script and run without a browser.
function decidingPage(tasks) {
  const src = fs.readFileSync(new URL('../worker/ui/web/task-view.js', import.meta.url), 'utf8');
  const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const code = `${cut('// Every button that moves a task goes through here', 'function submitReview')}\n${cut('let sentTasks = [];', 'function updateReviewOptions')}`;
  const state = { tasks };
  const toasts = [];
  const document = { getElementById: () => ({ close() {} }), querySelector: () => null };
  const page = new Function('state', 'document', 'render', 'showToast', 'refresh', 'openTask',
    `${code}; return { decide, withSentTasks, sentTasks: () => sentTasks, send: s => sentTasks.push(s) };`)(
    state, document, () => {}, (text, tone) => toasts.push([text, tone]), () => {}, () => {});
  return { ...page, state, toasts };
}

test('a pressed button moves the card at once and old lists do not move it back', async () => {
  const old = { repo: 'a/b', id: 1, status: 'blocked', note: 'x' };
  const page = decidingPage([old]);
  let answer;
  let calls = 0;
  const send = () => { calls++; return new Promise(resolve => { answer = resolve; }); };
  const first = page.decide(old, 'todo', send);
  assert.deepEqual([page.state.tasks[0].status, page.state.tasks[0].sending], ['todo', true]);
  assert.equal(page.withSentTasks([old])[0].status, 'todo');
  assert.equal(page.withSentTasks([{ ...old, note: 'changed already' }])[0].sending, true);
  assert.equal(await page.decide(old, 'todo', send), false);
  assert.equal(calls, 1, 'pressing again sends nothing');
  answer('sent');
  assert.equal(await first, true);
  assert.deepEqual([page.state.tasks[0].status, page.state.tasks[0].sending], ['todo', false]);
  assert.equal(page.withSentTasks([old])[0].status, 'todo');
});

test('a button that did not work puts the card back as it was', async () => {
  const old = { repo: 'a/b', id: 1, status: 'running', note: 'x', claim: { runId: 'r1' }, phase: 'merging' };
  const page = decidingPage([old]);
  assert.equal(await page.decide(old, 'todo', async () => { throw new Error('nope'); }), false);
  assert.deepEqual(page.state.tasks[0], old);
  assert.equal(page.withSentTasks([old])[0].status, 'running');
  assert.match(page.toasts.at(-1)[0], /nope/);

  // A second button failing leaves the first, already sent, decision in force.
  const review = { repo: 'a/b', id: 2, status: 'review', note: 'y' };
  page.state.tasks = [review];
  await page.decide(review, 'todo', async () => 'sent');
  await page.decide(page.state.tasks[0], 'running', async () => { throw new Error('nope'); });
  assert.equal(page.withSentTasks([review])[0].status, 'todo');
});

test('a released task somebody else took since shows as running', async () => {
  const old = { repo: 'a/b', id: 1, status: 'running', note: 'x', claim: { runId: 'r1' } };
  const page = decidingPage([old]);
  await page.decide(old, 'todo', async () => 'released');
  assert.equal(page.withSentTasks([old])[0].status, 'todo');
  assert.equal(page.withSentTasks([{ ...old, claim: { runId: 'r2' } }])[0].status, 'running');
});

test('a task just sent stays on the board when the list on screen is corrected again', async () => {
  const task = { repo: 'a/b', id: 1, status: 'review', note: '' };
  const page = decidingPage([task]);
  page.send({ repo: 'a/b', id: 2, status: 'todo', note: '', sentAt: Date.now() });
  page.state.tasks = page.withSentTasks(page.state.tasks);
  await page.decide(task, 'done', async () => 'ok');
  assert.deepEqual(page.withSentTasks([task]).map(t => t.id), [1, 2]);
});
