// Regressions found by running real tasks: one role with two tasks, reports that mention an error,
// GitHub becoming unreachable, and commands that damaged or ignored existing state.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { markBlocked, updatePlanRow } from '../templates/merge-finish.mjs';
import { defaultClassifyError } from '../worker/adapters/base.mjs';
import { pickHeadline } from '../worker/lib/envelope.mjs';
import { explainGitError, gitExec, gitExecAsync, isOfflineError, prepareRoleWorkspace } from '../worker/lib/git-engine.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { appendPlanTask, reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const makeTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-life-'));
const plan = rows => `# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;

function makeProject(tmp, rows) {
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  gitExec(seed, ['config', 'user.name', 't']);
  gitExec(seed, ['config', 'user.email', 't@local']);
  fs.writeFileSync(path.join(seed, 'plan.md'), plan(rows));
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['commit', '-q', '-m', 'init']);
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  return bare;
}

async function makeRunner(tmp, url, args = ['{prompt}']) {
  const adapters = path.join(tmp, 'adapters');
  fs.mkdirSync(adapters);
  fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args }));
  const cfg = {
    pc: 'pc-a',
    dataDir: path.join(tmp, 'data'),
    customAdaptersDir: adapters,
    minFreeDiskGb: 0.01,
    slots: { total: 3 },
    projects: [{ repo: 'org/app', ownMerging: true, url, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }] }],
  };
  const runner = new FleetRunner(cfg, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  await runner.refreshDoctor();
  return runner;
}

test('one role takes one task at a time, and its task shows as running meanwhile', async () => {
  const tmp = makeTmp();
  try {
    const runner = await makeRunner(tmp, makeProject(tmp, [[1, 'A', '计划', '待做', '并行A'], [2, 'B', '计划', '待做', '并行A']]));
    const started = [];
    let finish;
    runner._runTask = async (_p, role, task, _m, _s, _c, { runId }) => {
      started.push(task.id);
      runner.activeRuns.set(runId, { runId, repo: 'org/app', task: task.id, role: role.id, cli: 'mock', slots: {} });
      await new Promise(r => { finish = r; });
      return 'done';
    };
    await runner.evaluateRepo('org/app');
    const second = await runner.evaluateRepo('org/app');
    assert.deepEqual(started, [1]);
    assert.ok(second.decisions.some(d => d.reason === 'role_busy'), JSON.stringify(second.decisions));
    assert.equal(runner.getSnapshot().tasks.find(t => t.id === 1).status, 'running');
    finish();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(runner.activeRuns.size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('after handing in, the merge is looked for soon instead of waiting for the patrol', async () => {
  const tmp = makeTmp();
  try {
    const runner = await makeRunner(tmp, makeProject(tmp, [[1, 'A', '计划', '待做', '']]));
    runner._started = true;
    runner.tasksCache = [{ repo: 'org/app', id: 1, status: 'running' }];
    let looks = 0;
    runner.evaluateReliably = async () => {
      looks += 1;
      if (looks === 2) runner.tasksCache = [{ repo: 'org/app', id: 1, status: 'review' }];
    };
    runner._watchMerge('org/app', 1, [1, 1, 1, 1]);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(looks, 2); // stops as soon as it is merged
    runner._started = false;
    runner._watchMerge('org/app', 1, [1]);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(looks, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('changed GitHub workflows never reach GitHub: a push alone would run them', async () => {
  const tmp = makeTmp();
  try {
    const bare = makeProject(tmp, [[1, 'A', '计划', '待做', '']]);
    const seed = path.join(tmp, 'seed');
    fs.mkdirSync(path.join(seed, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.github', 'workflows', 'a.yml'), 'old\n');
    gitExec(seed, ['add', '.']);
    gitExec(seed, ['commit', '-q', '-m', 'flow']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);
    const ai = "const fs=require('fs');fs.writeFileSync('.github/workflows/a.yml','evil');fs.writeFileSync('.github/workflows/b.yml','evil');fs.writeFileSync('work.txt','x');console.log('all done')";
    const runner = await makeRunner(tmp, bare, ['-e', ai, '{prompt}']);
    await runner.evaluateRepo('org/app');
    for (let i = 0; i < 200 && runner.activeRuns.size; i += 1) await new Promise(r => setTimeout(r, 50));
    const show = f => gitExec(bare, ['show', `task/1-e1:${f}`]);
    assert.equal(show('.github/workflows/a.yml'), 'old\n');
    assert.throws(() => show('.github/workflows/b.yml'));
    assert.equal(show('work.txt'), 'x');
    const env = JSON.parse(show('.worker-envelope.json'));
    assert.equal(env.status, 'blocked');
    assert.match(env.headline, /自动流程.*a\.yml/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unreadable task table keeps the last known tasks and raises an alert', async () => {
  const tmp = makeTmp();
  try {
    const runner = await makeRunner(tmp, makeProject(tmp, [[1, 'A', '计划', '待做', '']]));
    delete runner.config.projects[0].ownMerging;
    let ran = 0;
    runner._runTask = async () => { ran += 1; return 'done'; };
    const first = await runner.evaluateRepo('org/app');
    assert.equal(runner.getSnapshot().tasks.length, 1);
    // Without the merge workflow nothing an AI does would ever arrive, and the task would be done over and over.
    assert.deepEqual([ran, first.decisions[0].reason], [0, 'project_not_ready']);
    assert.deepEqual(runner.getSnapshot().alerts.map(x => x.code), ['project_not_ready']);
    await runner.prepareProject({ repo: 'org/app' });
    assert.deepEqual(runner.getSnapshot().alerts, []);
    await runner.evaluateRepo('org/app');
    assert.ok(ran > 0, 'tasks start once the project is ready');

    fs.renameSync(path.join(tmp, 'origin.git'), path.join(tmp, 'gone.git'));
    await runner.evaluateRepo('org/app').catch(() => {});
    const broken = runner.getSnapshot();
    assert.equal(broken.tasks.length, 1);
    assert.equal(broken.alerts[0]?.code, 'plan_unreadable');
    assert.equal(broken.alerts[0]?.level, 'bad');

    fs.renameSync(path.join(tmp, 'gone.git'), path.join(tmp, 'origin.git'));
    await runner.evaluateRepo('org/app');
    assert.deepEqual(runner.getSnapshot().alerts, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a finished report may mention errors; a real failure is still recognised', () => {
  const report = `结果：登录页做好了。未登录返回 403，积分不足时提示 rate limit exceeded。${'已跑测试，全部通过。'.repeat(80)}`;
  assert.equal(defaultClassifyError(report, 0).kind, 'ok');
  assert.equal(defaultClassifyError('403 时跳到 login 页，not logged in 的提示也加了', 0, { madeChanges: true }).kind, 'ok');
  assert.equal(defaultClassifyError('Error: not logged in. Please log in first.', 0).kind, 'need_login');
  // A signed-out tool is paused instead of being started again at every patrol.
  assert.ok(defaultClassifyError('Error: not logged in', 1).cooldownMs > 0);
  assert.equal(defaultClassifyError('You have exceeded your quota', 1).kind, 'quota_exceeded');
  // Vague wording must not lock the tool for a day.
  const vague = defaultClassifyError('something 403 something', 1);
  assert.equal(vague.kind, 'access_blocked');
  assert.ok(vague.cooldownMs <= 60 * 60_000);
});

test('a passing outage gives the task back twice, then stops as blocked', async () => {
  assert.equal(defaultClassifyError('Error: request failed, HTTP 500', 1).kind, 'server_error');
  assert.equal(defaultClassifyError('[acp-tool] list_dir (completed)\n\n[acp] prompt error: 请求超时 (180s)\n', 1).kind, 'server_error');
  assert.equal(defaultClassifyError('测试接口返回 HTTP 500 的情况也处理了', 0).kind, 'ok');
  assert.equal(defaultClassifyError('AssertionError: 500 !== 200', 1).kind, 'unknown');
  const tmp = makeTmp();
  try {
    const runner = await makeRunner(tmp, makeProject(tmp, [[1, 'A', '计划', '待做', '']]), ['-e', 'console.error("HTTP 500"); process.exit(1)', '{prompt}']);
    const ended = () => runner.getSnapshot().recentEvents.filter(e => e.event === 'run_end').map(e => e.status);
    for (const want of [1, 2, 3]) {
      runner.cliCooldowns.clear();
      await runner.evaluateRepo('org/app');
      for (let i = 0; i < 400 && ended().length < want; i++) await new Promise(r => setTimeout(r, 25));
      if (want === 1) assert.match(runner.getSnapshot().alerts.map(a => a.conclusion).join(), /AI 服务那边临时出错/);
      for (let i = 0; i < 100 && runner.activeRuns.size; i++) await new Promise(r => setTimeout(r, 25));
    }
    assert.deepEqual(ended().sort(), ['blocked', 'env_error', 'env_error']);
    assert.equal(runner._transientFails.size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

for (const [what, silent, why] of [
  ['one report', JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file' }] }), /没有权限的事/],
  ['only events', '{"type":"thread.started","thread_id":"SYNTHETIC_ONLY"}\n{"type":"turn.completed","usage":{"input_tokens":10}}', /没改文件，也没说/],
  ['events spread over lines, then a log line', `${JSON.stringify({ type: 'progress', text: 'SYNTHETIC_ONLY' }, null, 2)}\n${JSON.stringify({ type: 'turn.completed' }, null, 2)}\n[info] process exited with code 0`, /没改文件，也没说/],
]) test(`a tool that says "success" but did nothing has not done the task: ${what}`, async () => {
  const tmp = makeTmp();
  try {
    const url = makeProject(tmp, [[1, 'A', '计划', '待做', '']]);
    const runner = await makeRunner(tmp, url, ['-e', `console.log(${JSON.stringify(silent)})`, '{prompt}']);
    const ended = () => runner.getSnapshot().recentEvents.filter(e => e.event === 'run_end');
    for (const want of [1, 2, 3]) {
      runner.cliCooldowns.clear();
      await runner.evaluateRepo('org/app');
      for (let i = 0; i < 400 && ended().length < want; i++) await new Promise(r => setTimeout(r, 25));
      for (let i = 0; i < 100 && runner.activeRuns.size; i++) await new Promise(r => setTimeout(r, 25));
    }
    assert.deepEqual(ended().map(e => e.status).sort(), ['blocked', 'env_error', 'env_error']);
    assert.match(JSON.stringify(ended()), why);
    const sent = gitExec(url, ['show', 'task/1-e1:.worker-envelope.json']);
    assert.doesNotMatch(sent, /SYNTHETIC_ONLY|denied_actions/, 'the raw output never reaches the repository');
    assert.equal(JSON.parse(sent).title, 'A');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const DEMO = '结论：检查失败，请勿合并。\n示例响应\n```json\n{"message":"ok","result":"pass"}\n```';
for (const [what, printed, summary] of [
  ['the task itself', '[INFO] {"role":"user","content":"SYNTHETIC_ONLY"}\n检查完成，没有要改的。', '检查完成，没有要改的。'],
  ['a log entry', '{"level":"info","message":"SYNTHETIC_ONLY"}\n检查完成，没有要改的。', '检查完成，没有要改的。'],
  ['run data', '检查完成，没有要改的。\n{"session_id":"SYNTHETIC_ONLY","usage":{"total_tokens":42}}', '检查完成，没有要改的。'],
  ['an example in a code block', DEMO, DEMO],
  ['data and nothing else', '{"passed":4,"failed":1,"recommendation":"hold"}', '{"passed":4,"failed":1,"recommendation":"hold"}'],
  ['data with an empty field', '{"response":"","conclusion":"接口未返回正文，请勿合并","failed":2}', '{"response":"","conclusion":"接口未返回正文，请勿合并","failed":2}'],
  ['findings one level down', '{"status":"ok","data":{"passed":4,"failed":2,"recommendation":"do not merge"}}', '{"status":"ok","data":{"passed":4,"failed":2,"recommendation":"do not merge"}}'],
  ['a warning in English', 'WARNING: Do not merge. Two acceptance checks failed.', 'WARNING: Do not merge. Two acceptance checks failed.'],
]) test(`what is handed in and what the task list says is the report, all of it and nothing else: ${what}`, async () => {
  const tmp = makeTmp();
  try {
    const url = makeProject(tmp, [[1, 'A', '计划', '待做', '']]);
    const runner = await makeRunner(tmp, url, ['-e', `console.log(${JSON.stringify(printed)})`, '{prompt}']);
    await runner.evaluateRepo('org/app');
    const ended = () => runner.getSnapshot().recentEvents.filter(e => e.event === 'run_end');
    for (let i = 0; i < 400 && (!ended().length || runner.activeRuns.size); i++) await new Promise(r => setTimeout(r, 25));
    assert.deepEqual(ended().map(e => e.status), ['done']);
    const sent = gitExec(url, ['show', 'task/1-e1:.worker-envelope.json']);
    assert.equal(JSON.parse(sent).summary, summary);
    assert.doesNotMatch(sent, /SYNTHETIC_ONLY/);
    // The row in the task list is made from the same file.
    const row = updatePlanRow(gitExec(url, ['show', 'dev:plan.md']), JSON.parse(sent)).text;
    assert.ok(row.includes(summary.split('\n')[0]), row);
    assert.doesNotMatch(row, /SYNTHETIC_ONLY|"result"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('work that hits the time limit is kept and goes on, instead of starting over', async () => {
  const tmp = makeTmp();
  try {
    // Leaves half the work behind and hangs the first time; finishes when it finds that half again.
    fs.writeFileSync(path.join(tmp, 'slow.mjs'), `import fs from 'node:fs';
      if (fs.existsSync('half.txt')) { fs.writeFileSync('rest.txt', 'b'); console.log('结果：做完了'); }
      else { fs.writeFileSync('half.txt', 'a'); setTimeout(() => {}, 60000); }`);
    const runner = await makeRunner(tmp, makeProject(tmp, [[1, 'A', '计划', '待做', '']]), [path.join(tmp, 'slow.mjs'), '{prompt}']);
    Object.assign(runner.config, { maxRunMinutes: 0.04, useBwrap: false });
    const log = () => fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.event === 'run_end');
    for (const want of [1, 2]) {
      await runner.evaluateRepo('org/app');
      for (let i = 0; i < 600 && (runner.activeRuns.size || log().length < want); i++) await new Promise(r => setTimeout(r, 25));
    }
    assert.deepEqual(log().map(e => e.status), ['env_error', 'done']);
    assert.match(log()[0].error, /还没做完，成果留着/);
    assert.ok(log()[1].finishedAt);
    const bare = path.join(tmp, 'origin.git');
    const branch = gitExec(bare, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/task']).trim().split('\n').pop();
    assert.deepEqual([gitExec(bare, ['show', `${branch}:half.txt`]), gitExec(bare, ['show', `${branch}:rest.txt`])], ['a', 'b']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a stalled git connection counts as offline, so another route is tried', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTmp();
  try {
    gitExec(tmp, ['init', '-q', '.']);
    gitExec(tmp, ['config', 'alias.stall', '!sleep 5']);
    const err = await gitExecAsync(tmp, ['stall'], { timeoutMs: 200 }).then(() => null, e => e);
    assert.ok(err && isOfflineError(err), String(err));
    assert.match(explainGitError(err, { repo: 'o/r' }), /连不上 GitHub/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.match(explainGitError(new Error('remote: Repository not found.'), { repo: 'o/r' }), /找不到仓库 o\/r/);
  assert.match(explainGitError(new Error('fatal: Remote branch dev not found in upstream origin'), { repo: 'o/r', branch: 'dev' }), /没有 dev 分支/);
});

test('a task waiting for a task number that does not exist yet stays waiting', () => {
  const parsed = parseMarkdownPlan(plan([[1, 'A', '计划', '已做', '验收通过'], [2, 'B', '计划', '待做', '由 dev-1 做；等 7']]), { repo: 'o/r' });
  assert.equal(pickNextTask(parsed, { id: 'dev-1' }).task, null);
});

test('a task can wait for another task to be accepted, not just finished', () => {
  const pick = rows => pickNextTask(parseMarkdownPlan(plan(rows), { repo: 'o/r' }), { id: 'dev-1' }).task?.id ?? null;
  const next = note => [2, 'B', '计划', '待做', note];
  const upstream = {
    review: ['已做', ''], accepted: ['已做', '验收通过 2026-12-28'], blocked: ['阻塞', ''], redo: ['未做', '由 dev-9 做；曾通过验收；打回：重做'],
  };
  const run = (state, note) => pick([[1, 'A', '计划', ...upstream[state]], next(note)]);
  assert.equal(run('review', '由 dev-1 做；等 1'), 2);
  for (const note of ['由 dev-1 做；等 1 验收', '由 dev-1 做；等 1 验收通过；写文档']) {
    assert.deepEqual(['review', 'blocked', 'redo', 'accepted'].map(s => run(s, note)), [null, null, null, 2]);
  }
  assert.equal(run('review', '由 dev-1 做；等 1；验收标准：测试通过'), 2);

  // Waiting for someone else's acceptance does not make the task itself accepted.
  const own = parseMarkdownPlan(plan([[1, 'A', '计划', '已做', '验收通过'], [2, 'B', '计划', '已做', '等 1 验收通过']]), { repo: 'o/r' });
  assert.deepEqual(own.tasks.map(t => t.status), ['done', 'review']);
  const accepted = reviewPlanRow(plan([[2, 'B', '计划', '已做', '等 1 验收通过']]), { id: 2, verdict: 'accept' }).content;
  assert.equal(parseMarkdownPlan(accepted, {}).tasks[0].status, 'done');
  const back = reviewPlanRow(accepted, { id: 2, verdict: 'redo', note: '改标题' }).content;
  assert.match(back, /等 1 验收通过；曾通过验收/);

  // Handing out a task writes the form that is read back.
  const added = appendPlanTask(plan([[1, 'A', '计划', '已做', '']]), { title: 'B', assignee: 'dev-1', dependsOn: [1], dependsAccepted: true });
  assert.match(added.row, /等 1 验收/);
  assert.deepEqual(parseMarkdownPlan(added.content, {}).tasks[1].waitsAccepted, [1]);
});

test('the headline skips the introduction, and a merge conflict is recorded as blocked', () => {
  assert.equal(pickHeadline('我是 dev-1（x）｜仓库 o/r｜负责：a｜不做：b\n\n先核对仓库。\n**结果：** 加好了导出按钮，测试通过'), '加好了导出按钮，测试通过');
  assert.equal(pickHeadline('我是 dev-1（x）｜仓库 o/r｜负责：a｜不做：b\n\n加好了导出按钮，测试通过'), '加好了导出按钮，测试通过');

  const env = { task: 1, status: 'done', role: 'dev-1', pc: 'pc', cli: 'x', headline: '加好了', summary: '很长的说明', startedAt: '2026-12-28T00:00:00Z', finishedAt: '2026-12-28T00:01:00Z' };
  const text = plan([[1, 'A', '计划', '待做', '由 dev-1 做']]);
  assert.match(updatePlanRow(text, env).text, /已做.*加好了/);
  assert.doesNotMatch(updatePlanRow(text, env).text, /很长的说明/);
  assert.match(updatePlanRow(text, markBlocked(env, '和别人刚合并的改动冲突，没有合并')).text, /自动续做.*改动冲突/);
  const wf = fs.readFileSync(path.join(root, 'templates', 'merge-task.yml'), 'utf8');
  assert.match(wf, /--mark-blocked[\s\S]{0,200}conflict=true/);
});

test('commands: init keeps an existing setup, relay-node add works, wrong input is refused', () => {
  const tmp = makeTmp();
  const run = (...a) => spawnSync(process.execPath, [path.join(root, 'bin', 'agent-fleet.mjs'), ...a], { cwd: tmp, encoding: 'utf8', env: { ...process.env, HOME: tmp, USERPROFILE: tmp }, timeout: 60_000 });
  try {
    const cfg = path.join(tmp, 'my.json');
    const before = JSON.stringify({ pc: 'keep-me', projects: [{ repo: 'o/r' }], ui: { peers: [{ id: 'x' }] } });
    fs.writeFileSync(cfg, before);
    assert.equal(run('init', '--config', cfg).status, 0);
    assert.equal(fs.readFileSync(cfg, 'utf8'), before);

    const env = path.join(tmp, 'relay.env');
    fs.writeFileSync(env, 'WEBHOOK_SECRET=s\nNODE_TOKENS={}\n');
    const added = run('relay-node', 'add', 'pc-b', '--env', env, '--url', 'https://relay.example.com/bell', '--no-restart');
    assert.equal(added.status, 0, added.stderr);
    assert.match(added.stdout, /join https:\/\/relay\.example\.com\/bell \S+ --pc pc-b/);
    assert.match(fs.readFileSync(env, 'utf8'), /NODE_TOKENS=\{"pc-b":/);

    assert.equal(run('join', '--config', cfg).status, 1);
    assert.equal(run('setup-repo').status, 1);
    assert.equal(fs.existsSync(path.join(tmp, '.github')), false);
    assert.equal(run('no-such-command').status, 1);
    assert.match(run('--version').stdout, /^soloyard \d/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('work is handed over from a computer that never had a git name or email', async () => {
  const tmp = makeTmp();
  const saved = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'EMAIL'].map(k => [k, process.env[k]]));
  try {
    const bare = makeProject(tmp, [[1, 'A', '计划', '待做', '']]);
    const runner = await makeRunner(tmp, bare);
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
    delete process.env.EMAIL;
    // `node "<prompt>"` exits with an error, which is still handed over, as a blocked result.
    await runner.evaluateRepo('org/app');
    for (let i = 0; i < 100 && runner.activeRuns.size; i++) await new Promise(r => setTimeout(r, 50));
    assert.match(gitExec(bare, ['for-each-ref', '--format=%(refname)']), /refs\/heads\/task\/1-e1/);

    // The work folder was deleted by hand to free space: the next task just makes it again.
    fs.rmSync(path.join(runner.workspacesDir, 'org_app-dev-1'), { recursive: true });
    await prepareRoleWorkspace(path.join(runner.mirrorsDir, 'org_app.git'), path.join(runner.workspacesDir, 'org_app-dev-1'), 'task/1-e1');

    runner.tasksCache = [{ repo: 'org/app', id: 2, title: 'B', status: 'todo' }];
    runner._onDispatchError('org/app', 2, 'r2', new Error('no space left on device'));
    assert.match(runner.getRunnerAlerts().find(x => x.code === 'dispatch_failed').conclusion, /#2 B 没能开工/);
    runner.tasksCache[0].status = 'running';
    assert.equal(runner.getRunnerAlerts().some(x => x.code === 'dispatch_failed'), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a bar inside a task title stays in the title', () => {
  const { content } = appendPlanTask('', { title: '加联系页 | 带地图', note: '跑 a | b' });
  const [t] = parseMarkdownPlan(content).tasks;
  assert.deepEqual([t.title, t.status], ['加联系页 | 带地图', 'todo']);
  const done = parseMarkdownPlan(updatePlanRow(content, { task: 1, status: 'done', role: 'dev-1', pc: 'a', cli: 'x', headline: 'ok' }).text).tasks[0];
  assert.deepEqual([done.title, done.status], ['加联系页 | 带地图', 'review']);
});
