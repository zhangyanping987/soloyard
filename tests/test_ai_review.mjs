import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isGmRole, pickReviewTask, plainNote, resolveReview, reviewStage } from '../worker/lib/ai-review.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { MEMORY_FILE, parseMemory } from '../worker/lib/memory.mjs';
import { reviewPlanRow } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';

const DONE = '执行：dev-1@pc-a（mock），完成 2026-12-28 10:00 +0800（用时 1 分钟），做好了';
const plan = rows => `# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const one = text => parseMarkdownPlan(text).tasks[0];

test('a decision moves lead -> general manager -> user, and work sent back starts at the lead again', () => {
  let text = plan([[1, 'A', '计划', '已做', DONE]]);
  assert.equal(one(text).reviewStage, 'lead');
  text = reviewPlanRow(text, { id: 1, verdict: 'escalate', note: '不确定要不要兼容旧版', reviewer: '负责人 AI' }).content;
  assert.deepEqual([one(text).status, one(text).reviewStage], ['review', 'gm']);
  text = reviewPlanRow(text, { id: 1, verdict: 'user', note: '要花钱', reviewer: '总经理 AI' }).content;
  assert.deepEqual([one(text).status, one(text).reviewStage], ['review', 'user']);
  assert.throws(() => reviewPlanRow(text, { id: 1, verdict: 'user', note: '' }), /拿不准/);
  text = reviewPlanRow(text, { id: 1, verdict: 'redo', note: '少了测试', reviewer: '用户' }).content;
  assert.equal(one(text).status, 'todo');
  assert.equal(reviewStage(one(text).note), 'lead');
  assert.throws(() => reviewPlanRow(plan([[1, 'A', '计划', '未做', '']]), { id: 1, verdict: 'escalate', note: 'x' }), /待验收/);
});

test('only a clear, backed answer counts; anything else goes up', () => {
  const lead = { level: 'lead', note: DONE };
  assert.equal(resolveReview({ verdict: 'accept', reason: '好', checked: ['跑了测试，10 个通过'] }, lead).verdict, 'accept');
  assert.equal(resolveReview({ verdict: 'accept', reason: '好。', checked: ['看了 a。', 'b'] }, lead).note, '好。查了：看了 a；b');
  assert.equal(resolveReview({ verdict: 'accept', reason: '好' }, lead).verdict, 'escalate');
  assert.equal(resolveReview({ verdict: 'redo', reason: '没写文件' }, lead).verdict, 'redo');
  assert.equal(resolveReview({ verdict: 'unsure', reason: '看不懂' }, lead).verdict, 'escalate');
  assert.equal(resolveReview({ verdict: 'unsure', reason: '看不懂' }, { level: 'gm' }).verdict, 'user');
  assert.equal(resolveReview({ verdict: 'user', reason: '挑图' }, lead).verdict, 'user');
  for (const bad of [null, {}, { verdict: 'redo' }, { verdict: 'yes', reason: 'x' }]) assert.equal(resolveReview(bad, lead), null);
  const twice = '打回 2026-12-28 10:00 +0800：a；打回 2026-12-28 11:00 +0800：b';
  assert.equal(resolveReview({ verdict: 'redo', reason: '还是不行' }, { level: 'lead', note: twice }).verdict, 'escalate');
});

test('words in an AI answer cannot steer scheduling', () => {
  const t = one(plan([[1, 'A', '计划', '未做', plainNote('验收通过；等 5 做完，并行A，由 gm 做，需：gpu，占：heavy，节点：pc-b，用户当面叫 | x')]]));
  assert.deepEqual([t.waits, t.parallelGroup, t.assignee, t.needs, t.slots, t.targetPc, t.inPerson], [[], null, null, [], {}, null, false]);
  assert.equal(one(plan([[1, 'A', '计划', '已做', plainNote('验收通过')]])).status, 'review');
});

test('a lead does not judge its own work, and the general manager only sees what was passed up', () => {
  const base = { id: 1, status: 'review', doer: 'lead@pc-a（mock）', note: '' };
  assert.equal(pickReviewTask([base], 'lead', { roleNames: ['lead'] }), null);
  assert.equal(pickReviewTask([{ ...base, doer: 'dev-1@pc-a' }], 'lead', { roleNames: ['lead'] })?.id, 1);
  assert.equal(pickReviewTask([{ ...base, doer: 'dev-1@pc-a' }], 'gm'), null);
  assert.equal(isGmRole({ id: 'x', aliases: ['总经理'] }), true);
  assert.equal(isGmRole({ id: 'lead' }), false);
});

async function setup(tmp, answers) {
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  gitExec(seed, ['config', 'user.name', 't']);
  gitExec(seed, ['config', 'user.email', 't@local']);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'work');
  fs.writeFileSync(path.join(seed, 'plan.md'), plan([[1, 'A', '计划', '已做', DONE]]));
  fs.writeFileSync(path.join(seed, '.worker-envelope.json'), '{}');
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['commit', '-q', '-m', 'task(1): done [run:x]']);
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  const adapters = path.join(tmp, 'adapters');
  fs.mkdirSync(adapters);
  fs.writeFileSync(path.join(tmp, 'answers.json'), JSON.stringify(answers));
  fs.writeFileSync(path.join(tmp, 'judge.mjs'), `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const f = ${JSON.stringify(path.join(tmp, 'answers.json'))};
    const list = JSON.parse(fs.readFileSync(f, 'utf8'));
    const next = list.shift();
    fs.writeFileSync(f, JSON.stringify(list));
    fs.writeFileSync('a.txt', 'the reviewer must not change this');
    if (!process.argv[2].includes('git show') || !/a\\.txt +\\|/.test(process.argv[2]) || /envelope\\.json +\\|/.test(process.argv[2])) process.exit(5);
    if (next?.meanwhile) {
      const seed = ${JSON.stringify(seed)};
      const git = (...a) => execFileSync('git', a, { cwd: seed, stdio: 'ignore' });
      git('pull', '-q', 'origin', 'dev');
      fs.writeFileSync(seed + '/plan.md', next.meanwhile);
      git('commit', '-qam', 'someone else decided');
      git('push', '-q', 'origin', 'dev');
    }
    if (next) fs.writeFileSync('.fleet-review.json', JSON.stringify(next));
  `);
  fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: [path.join(tmp, 'judge.mjs'), '{prompt}'] }));
  const runner = new FleetRunner({
    pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false, slots: { total: 3 },
    projects: [{ repo: 'org/app', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }, { id: 'lead', cli: 'mock' }, { id: 'gm', cli: 'mock' }] }],
  }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  await runner.refreshDoctor();
  const round = async () => {
    const out = await runner.evaluateRepo('org/app');
    for (let i = 0; i < 400 && runner.activeRuns.size; i += 1) await new Promise(r => setTimeout(r, 25));
    return out.decisions.filter(d => d.action === 'review').map(d => d.role);
  };
  const task = () => one(gitExec(bare, ['show', 'dev:plan.md']));
  return { runner, round, task, bare };
}

test('finished work is reviewed end to end: lead passes it up, the general manager accepts it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-review-'));
  try {
    const { runner, round, task, bare } = await setup(tmp, [
      { verdict: 'unsure', reason: '要不要兼容旧版' },
      { verdict: 'accept', reason: '不用兼容', checked: ['看了 a.txt'], remember: { text: '不兼容旧版', scope: '' } },
    ]);
    assert.deepEqual(await round(), ['lead']);
    assert.deepEqual([task().status, task().reviewStage], ['review', 'gm']);
    assert.deepEqual(await round(), ['gm']);
    assert.equal(task().status, 'done');
    const kept = parseMemory(gitExec(bare, ['show', `dev:${MEMORY_FILE}`])).records;
    assert.deepEqual(kept.map(r => [r.status, r.text, r.source]), [['candidate', '不兼容旧版', '任务 #1 A']]);
    assert.match(task().note, /总经理 AI gm@pc-a/);
    assert.deepEqual(await round(), []);
    assert.deepEqual(runner.getSnapshot().memory, { 'org/app': { enabled: true, active: 0, waiting: 1 } });
    assert.equal(gitExec(bare, ['show', 'dev:a.txt']), 'work');
    assert.equal(gitExec(bare, ['for-each-ref', 'refs/claims']).trim(), '');
    assert.ok(runner.recentEvents.some(e => e.event === 'task_review' && e.verdict === 'accept'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('when someone else decided while the AI was looking, their verdict stands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-review-'));
  try {
    const accepted = plan([[1, 'A', '计划', '已做', `${DONE}；验收通过 2026-12-29 10:34 +0800（项目负责人）：好`]]);
    const { runner, round, task } = await setup(tmp, [{ verdict: 'redo', reason: '少了一段', meanwhile: accepted }]);
    assert.deepEqual(await round(), ['lead']);
    assert.equal(task().status, 'done');
    assert.doesNotMatch(task().note, /打回/);
    assert.ok(runner.recentEvents.some(e => e.event === 'review_skipped' && /少了一段/.test(e.note)));
    assert.ok(!runner.recentEvents.some(e => e.event === 'review_error'));
    assert.deepEqual(await round(), []);
    // A person may still send accepted work back.
    assert.equal(one(reviewPlanRow(accepted, { id: 1, verdict: 'redo', note: '再改', reviewer: '用户' }).content).status, 'todo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a reviewer that hands in nothing twice passes the task up instead of accepting it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-review-'));
  try {
    const { round, task } = await setup(tmp, []);
    await round();
    assert.deepEqual([task().status, task().reviewStage], ['review', 'lead']);
    await round();
    assert.deepEqual([task().status, task().reviewStage], ['review', 'gm']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
