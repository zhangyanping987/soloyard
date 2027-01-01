import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import copilot from '../worker/adapters/copilot.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import { runAcpProcess } from '../worker/lib/acp-client.mjs';
import { clipNote, pickReviewTask } from '../worker/lib/ai-review.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { latestReply, openQuestion, questionsAsked, readQuestion, resolveAnswer } from '../worker/lib/questions.mjs';
import { buildRolePrompt } from '../worker/lib/roles.mjs';
import { findSession, rememberSession, restoreWork } from '../worker/lib/sessions.mjs';
import { askPlanRow, reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';

const plan = rows => `# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const one = text => parseMarkdownPlan(text).tasks[0];
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-ask-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

test('a question waits for the lead, the manager, then the user, and an answer sends the task on', () => {
  const q = readQuestion({ question: '保留旧接口吗；等 3 做完|由 dev-2 做', options: ['保留', '去掉／改名', ''], tried: '看过 README' });
  assert.deepEqual(q.options, ['保留', '去掉/改名']);
  let text = askPlanRow(plan([[1, 'A', '计划', '待做', '由 dev-1 做']]), { id: 1, question: q.text, options: q.options, role: 'dev-1', pc: 'pc-a', cli: 'mock' }).content;
  let t = one(text);
  assert.deepEqual([t.status, t.reviewStage, t.question.options, t.doer], ['blocked', 'lead', ['保留', '去掉/改名'], 'dev-1@pc-a（mock）']);
  // Words inside the question must not steer scheduling.
  assert.deepEqual([t.waits, t.assignee], [[], 'dev-1']);
  assert.equal(pickNextTask(parseMarkdownPlan(text), { id: 'dev-1' }).task, null);
  assert.equal(pickReviewTask([t], 'lead', { roleNames: ['lead'] })?.id, 1);
  assert.throws(() => reviewPlanRow(text, { id: 1, verdict: 'accept' }), /等回答/);

  text = reviewPlanRow(text, { id: 1, verdict: 'escalate', note: '不确定', reviewer: 'lead' }).content;
  assert.equal(one(text).reviewStage, 'gm');
  assert.ok(one(text).question);
  text = reviewPlanRow(text, { id: 1, verdict: 'answer', note: '保留', reviewer: '用户' }).content;
  t = one(text);
  assert.deepEqual([t.status, t.question, questionsAsked(t.note)], ['todo', undefined, 1]);
  assert.deepEqual(latestReply(t.note), { kind: '回答', text: '保留' });
  assert.equal(pickNextTask(parseMarkdownPlan(text), { id: 'dev-1' }).task.id, 1);
  assert.throws(() => reviewPlanRow(text, { id: 1, verdict: 'answer', note: 'x' }), /没有等着回答/);

  // Whoever would answer is the one asking: skip to the next level.
  assert.equal(one(askPlanRow(plan([[1, 'A', '计划', '待做', '']]), { id: 1, question: 'x', role: 'lead', pc: 'p', level: 'gm' }).content).reviewStage, 'gm');
  assert.equal(openQuestion('普通备注'), null);
  assert.equal(readQuestion({ options: ['a'] }), null);
  assert.equal(resolveAnswer({ verdict: 'answer' }, { level: 'lead' }), null);
  assert.equal(resolveAnswer({ verdict: 'unsure', reason: 'x' }, { level: 'gm' }).verdict, 'user');
});

test('the reply reaches the worker even when the note is long, and asking stops after three times', () => {
  const task = { id: 1, title: 'A', note: `要求甲；${'旧记录'.repeat(900)}；打回 2026-01-01 10:00 +0800（用户）：标题改成红色` };
  const prompt = buildRolePrompt({ role: { id: 'dev-1' }, project: { repo: 'o/r' }, task });
  assert.match(prompt, /要改的是\n标题改成红色/);
  assert.match(prompt, /要求甲/);
  assert.match(prompt, /\.fleet-question\.json/);
  assert.ok(clipNote(task.note).length < 2000);
  const asked = buildRolePrompt({ role: { id: 'dev-1' }, project: { repo: 'o/r' }, task: { ...task, note: '曾提问 2026-01-01 10:00：a；'.repeat(3) } });
  assert.ok(!asked.includes('.fleet-question.json'));
});

test('each tool continues a session in its own way', () => {
  const args = (a, sessionId) => a.buildCommand({ bin: 'x', prompt: 'P', workdir: '/w', sessionId }).args.join(' ');
  assert.match(args(copilot, 'abc'), /--session-id abc/);
  assert.match(args(doubao, '123456'), /--resume 123456/);
  assert.ok(!args(doubao).includes('--resume'));
  const cursor = createDeclarativeAdapter({ name: 'cursor', binaries: ['cursor-agent'], args: ['-p', '{prompt}'] });
  assert.equal(args(cursor, 'abc'), '--resume abc -p P');
  assert.equal(args(cursor), '-p P');
  assert.equal(createDeclarativeAdapter({ name: 'other', binaries: ['x'] }).supportsResume, false);
});

test('an ACP tool resumes the given session and its replay is not taken for the answer', async () => {
  const d = tmpDir();
  try {
    fs.writeFileSync(path.join(d, 'srv.mjs'), `
      import readline from 'node:readline';
      const out = o => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
      const say = text => out({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      readline.createInterface({ input: process.stdin }).on('line', l => {
        const m = JSON.parse(l);
        if (m.id === 1) out({ id: 1, result: { agentCapabilities: { loadSession: true } } });
        if (m.id === 2) { say('OLD'); out({ id: 2, result: m.method === 'session/load' ? {} : { sessionId: 'new' } }); }
        if (m.id === 3) { say('NEW ' + m.params.sessionId); out({ id: 3, result: {} }); }
      });`);
    const r = await runAcpProcess(process.execPath, [path.join(d, 'srv.mjs')], { cwd: os.tmpdir(), env: process.env, prompt: 'x', resumeSessionId: 's1', timeoutMs: 8000 });
    assert.deepEqual([r.code, r.stdout, r.sessionId], [0, 'NEW s1', 's1']);
  } finally { drop(d); }
});

test('a session is only reused by the same role, tool and account', () => {
  const d = tmpDir();
  try {
    rememberSession(d, 'o/r:1', { role: 'dev-1', cli: 'a', accountId: 'default', sessionId: 's', sha: null });
    const find = o => findSession(d, 'o/r:1', { role: 'dev-1', cli: 'a', accountId: 'default', ...o });
    assert.equal(find().sessionId, 's');
    assert.equal(find({ role: 'dev-2' }), null);
    assert.equal(find({ cli: 'b' }).sessionId, null);
    assert.equal(find({ now: Date.now() + 8 * 86400_000 }), null);
    assert.equal(restoreWork(d, { sha: null }, 'x').restored, false);
  } finally { drop(d); }
});

test('end to end: ask, get an answer, go on in the same session with the unfinished files', async () => {
  const tmp = tmpDir();
  const oldConfig = process.env.GIT_CONFIG_GLOBAL;
  try {
    // What Git for Windows sets up by default; line endings must not get in the way.
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n\tautocrlf = true\n');
    const bare = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['checkout', '-q', '-B', 'dev']);
    gitExec(seed, ['config', 'user.name', 't']);
    gitExec(seed, ['config', 'user.email', 't@local']);
    fs.writeFileSync(path.join(seed, 'plan.md'), plan([[1, 'A', '计划', '待做', '']]));
    gitExec(seed, ['add', '.']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);
    const seen = path.join(tmp, 'seen.txt');
    fs.writeFileSync(path.join(tmp, 'ai.mjs'), `
      import fs from 'node:fs';
      const p = process.argv[2];
      if (p.includes('回答员工的提问')) fs.writeFileSync('.fleet-review.json', JSON.stringify({ verdict: 'answer', reason: '用蓝色' }));
      else {
        fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ title: process.title, answered: p.includes('用蓝色'), half: fs.existsSync('half.txt'), again: p.includes('接着你上次的会话') }) + '\\n');
        if (p.includes('用蓝色')) fs.writeFileSync('done.txt', 'blue');
        else { fs.writeFileSync('half.txt', 'x'); fs.writeFileSync('.fleet-question.json', JSON.stringify({ question: '什么颜色', options: ['蓝', '红'] })); }
      }`);
    const adapters = path.join(tmp, 'adapters');
    fs.mkdirSync(adapters);
    fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({
      name: 'mock', binaries: [process.execPath], args: [path.join(tmp, 'ai.mjs'), '{prompt}'],
      newSessionArgs: ['-e', 'console.log("chat-12345678")'], resumeArgs: ['--title={sessionId}'],
    }));
    const runner = new FleetRunner({
      pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false, slots: { total: 3 },
      projects: [{ repo: 'org/app', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }, { id: 'lead', cli: 'mock', onlyNamed: true }] }],
    }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    await runner.refreshDoctor();
    const round = async () => {
      await runner.evaluateRepo('org/app');
      for (let i = 0; i < 400 && runner.activeRuns.size; i += 1) await new Promise(r => setTimeout(r, 25));
      return one(gitExec(bare, ['show', 'dev:plan.md']));
    };
    let t = await round();
    assert.deepEqual([t.status, t.question?.text, t.question?.options], ['blocked', '什么颜色', ['蓝', '红']]);
    assert.equal(gitExec(bare, ['for-each-ref', 'refs/claims', 'refs/heads/task']).trim(), '');
    t = await round();
    assert.equal(t.status, 'todo');
    await round();
    const runs = fs.readFileSync(seen, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(runs.map(r => [r.title, r.answered, r.half, r.again]), [['chat-12345678', false, false, false], ['chat-12345678', true, true, true]]);
    const branch = gitExec(bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/task']).trim();
    const files = gitExec(bare, ['diff', '--name-only', 'dev', branch]).trim().split('\n').sort();
    assert.deepEqual(files, ['.worker-envelope.json', 'done.txt', 'half.txt']);
    assert.ok(runner.recentEvents.some(e => e.event === 'run_end' && e.status === 'asked'));
  } finally {
    if (oldConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldConfig;
    drop(tmp);
  }
});
