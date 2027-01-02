import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  buildBatchReviewPrompt,
  buildReviewPrompt,
  evaluateLowRiskAutoAccept,
  parseNumstat,
  pickReviewTasks,
  resolveBatchReview,
  reviewSelectionRole,
} from '../worker/lib/ai-review.mjs';
import { sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { readGoalPlan } from '../worker/lib/goal-plan.mjs';
import { reviewPlanTasksBatch } from '../worker/lib/tasks-cli.mjs';
import { createMcpHandler, MCP_TOOLS } from '../worker/mcp-server.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const DONE = '执行：dev-1@pc-a（mock），完成 2026-12-28 10:00 +0800（用时 1 分钟），做好了';
const plan = rows => `# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const byId = (text, id) => parseMarkdownPlan(text).tasks.find(t => t.id === id);

test('UI polish: plain.js strips [options:...] and i18n-en.js maps standalone full-width period', () => {
  const plainSrc = fs.readFileSync(new URL('../worker/ui/web/plain.js', import.meta.url), 'utf8');
  const enSrc = fs.readFileSync(new URL('../worker/ui/web/i18n-en.js', import.meta.url), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(plainSrc, ctx);
  vm.runInNewContext(enSrc, ctx);
  const lines = ctx.window.FleetPlain.noteLines('[options:%7B%22workPaths%22%3A%5B%22src%2Fa.js%22%5D%7D]；由 dev-1 做；实现功能');
  assert.deepEqual([...lines], ['实现功能']);
  assert.equal(ctx.window.FleetI18nEn.exact['。'], '.');
});

test('buildReviewPrompt skips test rerun instruction when merge-gate tests already passed', () => {
  const passed = buildReviewPrompt({
    level: 'lead', project: { repo: 'org/app' }, task: { id: 1, title: 'Fix', note: DONE },
    commits: ['abc123'], stat: 'a.txt | 1 +',
    merged: { tests: 'passed', text: '测试通过：npm test' },
  });
  assert.match(passed, /无需重复跑/);
  assert.doesNotMatch(passed, /自己跑测试/);

  const unverified = buildReviewPrompt({
    level: 'lead', project: { repo: 'org/app' }, task: { id: 1, title: 'Fix', note: DONE },
    commits: ['abc123'], stat: 'a.txt | 1 +',
    merged: null,
  });
  assert.match(unverified, /必要时自己跑测试/);
});

test('reviewSelectionRole routes lead to L1 CLI while keeping gm on high-tier CLI', () => {
  const policy = {
    tieredReview: { enabled: true, l1Cli: 'workbuddy', autoAcceptLowRisk: true },
    fallbackOnCooldown: true,
  };
  const lead = reviewSelectionRole({ id: 'lead', cli: 'codex', accountId: 'a1', fallbackClis: ['workbuddy', 'cursor'] }, policy, 'lead');
  assert.equal(lead.cli, 'workbuddy');
  assert.equal(lead.accountId, null);
  assert.deepEqual(lead.fallbackClis, ['cursor']);

  const gm = reviewSelectionRole({ id: 'gm', cli: 'codex', accountId: 'a2', fallbackClis: ['cursor'] }, policy, 'gm');
  assert.equal(gm.cli, 'codex');
  assert.equal(gm.accountId, 'a2');
});

test('pickReviewTasks, buildBatchReviewPrompt, and resolveBatchReview handle batches cleanly', () => {
  const tasks = [
    { id: 3, status: 'review', doer: 'dev-1@pc-a', note: DONE },
    { id: 1, status: 'review', doer: 'dev-1@pc-a', note: DONE },
    { id: 2, status: 'review', doer: 'dev-1@pc-a', note: DONE, question: { text: '问一下' } },
    { id: 4, status: 'review', doer: 'lead@pc-a', note: DONE },
  ];
  assert.deepEqual(pickReviewTasks(tasks, 'lead', { roleNames: ['lead'] }).map(t => t.id), [1, 3]);

  const prompt = buildBatchReviewPrompt({
    level: 'lead',
    project: { repo: 'org/app' },
    items: [
      { task: tasks[1], commits: ['c1'], stat: 'a.js | 2 +', merged: { tests: 'passed', text: '测试通过' } },
      { task: tasks[0], commits: ['c2'], stat: 'b.js | 3 +', merged: { tests: 'passed', text: '测试通过' } },
    ],
    guideFiles: ['AGENTS.md'],
    memory: '## 记忆',
    canRemember: true,
  });
  assert.match(prompt, /批量验收以下 2 个任务：#1、#3/);
  assert.equal(prompt.split('先读项目规矩（只需读一次）').length - 1, 1);
  assert.match(prompt, /接口不一致/);
  assert.match(prompt, /无需重复跑/);

  const out = resolveBatchReview({
    verdicts: [
      { taskId: 1, verdict: 'accept', reason: '通过', checked: ['看了 a.js'], remember: { text: '约定 X', scope: '' } },
      { taskId: true, verdict: 'accept', reason: '布尔值应忽略', checked: ['x'] },
      { taskId: [3], verdict: 'accept', reason: '数组应忽略', checked: ['x'] },
      { taskId: 1, verdict: 'redo', reason: '重复项应忽略' },
      { taskId: 999, verdict: 'accept', reason: '未知任务应忽略', checked: ['x'] },
      { taskId: 3, verdict: 'redo', reason: '漏了边界' },
    ],
  }, { tasks: [tasks[1], tasks[0]], level: 'lead' });
  assert.deepEqual(out.missingIds, []);
  assert.equal(out.resolved.get(1).decision.verdict, 'accept');
  assert.equal(out.resolved.get(1).remember.text, '约定 X');
  assert.equal(out.resolved.get(3).decision.verdict, 'redo');

  const partial = resolveBatchReview({ verdicts: [{ taskId: 1, verdict: 'accept', reason: 'ok', checked: ['x'] }] }, { tasks: [tasks[1], tasks[0]], level: 'lead' });
  assert.deepEqual(partial.missingIds, [3]);
});

test('evaluateLowRiskAutoAccept is strictly fail-closed', () => {
  const policy = { tieredReview: { enabled: true, autoAcceptLowRisk: true, maxLowRiskLines: 40, maxLowRiskFiles: 5 } };
  const okTask = { id: 1, note: DONE };
  const okDiff = parseNumstat('5\t2\tdocs/guide.md\n3\t1\tworker/ui/web/style.css\n10\t0\tlocales/en.json\n1\t0\tplan.md\n');
  const yes = evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy });
  assert.equal(yes.eligible, true);
  assert.equal(yes.totalLines, 21);

  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tworker/runner.mjs\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tREADME.js\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tworker/ui/web/i18n-en.js\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tdocs/security.md\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tsrc/auth.mjs => README.md\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('41\t0\tdocs/guide.md\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('-\t-\tdocs/pic.md\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tdocs/a.md\nbad line\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\tdocs/\u2028bad.md\n'), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: parseNumstat('1\t1\t\0src/auth.mjs\0docs/README.md\0', { nul: true }), merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: null, merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: null, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'gm', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: { id: 1, note: `${DONE}；负责人拿不准 2026-12-28 11:00 +0800：x` }, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy: { ...policy, reviewer: 'gm' } }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: okTask, level: 'lead', commits: ['abc'], diffStats: okDiff, pictures: ['a.png'], merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: { id: 1, note: `${DONE}；打回 2026-12-28 11:00 +0800：旧问题` }, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: { id: 1, note: '[review:manual]；' + DONE }, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy }).eligible, false);
  assert.equal(evaluateLowRiskAutoAccept({ task: { id: 1, note: `${DONE}；待复核 gm 2026-12-28 11:00 +0800：x` }, level: 'lead', commits: ['abc'], diffStats: okDiff, merged: { tests: 'passed' }, policy }).eligible, false);
});

test('reviewPlanTasksBatch commits multiple reviews in one commit and skips ALREADY_REVIEWED items', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-batch-cli-'));
  try {
    const bare = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['checkout', '-q', '-B', 'dev']);
    gitExec(seed, ['config', 'user.name', 't']);
    gitExec(seed, ['config', 'user.email', 't@local']);
    fs.writeFileSync(path.join(seed, 'plan.md'), plan([
      [1, 'T1', '计划', '已做', DONE],
      [2, 'T2', '计划', '已做', `${DONE}；验收通过 2026-12-28 10:05 +0800（用户）：已验`],
      [3, 'T3', '计划', '已做', DONE],
    ]));
    gitExec(seed, ['add', 'plan.md']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);
    const beforeCount = Number(gitExec(bare, ['rev-list', '--count', 'dev']).trim());
    const out = await reviewPlanTasksBatch({
      repo: 'org/app', url: bare, branch: 'dev', reviewer: 'lead@pc-a', onlyWaiting: true,
      reviews: [
        { id: 1, verdict: 'accept', note: '通过 1' },
        { id: 2, verdict: 'accept', note: '重复' },
        { id: 99, verdict: 'accept', note: '已删任务' },
        { id: 3, verdict: 'redo', note: '补单测' },
      ],
    });
    const afterCount = Number(gitExec(bare, ['rev-list', '--count', 'dev']).trim());
    assert.equal(afterCount - beforeCount, 1);
    assert.equal(out.appliedCount, 2);
    assert.equal(out.skippedCount, 2);
    const updated = gitExec(bare, ['show', 'dev:plan.md']);
    assert.equal(byId(updated, 1).status, 'done');
    assert.equal(byId(updated, 2).status, 'done');
    assert.equal(byId(updated, 3).status, 'todo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runReviewBatch combines tasks into 1 CLI launch, peels L0 tasks off, and guards partial claim loss', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-batch-run-'));
  try {
    const bare = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['checkout', '-q', '-B', 'dev']);
    gitExec(seed, ['config', 'user.name', 't']);
    gitExec(seed, ['config', 'user.email', 't@local']);
    fs.writeFileSync(path.join(seed, 'plan.md'), plan([
      [1, 'Doc', '计划', '已做', DONE],
      [2, 'Code A', '计划', '已做', DONE],
      [3, 'Code B', '计划', '已做', DONE],
      [4, 'Untagged Code Merge', '计划', '已做', DONE],
    ]));
    gitExec(seed, ['add', 'plan.md']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    // Task 1: small docs change merged with passing tests -> L0 eligible
    gitExec(seed, ['checkout', '-q', '-b', 'task/1-e1']);
    fs.mkdirSync(path.join(seed, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'docs/note.md'), 'hello\n');
    gitExec(seed, ['add', 'docs/note.md']);
    gitExec(seed, ['commit', '-q', '-m', 'task(1): docs']);
    gitExec(seed, ['checkout', '-q', 'dev']);
    gitExec(seed, ['merge', '--no-ff', '-q', 'task/1-e1', '-m', 'Merge task/1-e1 (task #1) [auto-merge]\n\n合并前测试：已跑过并通过\n命令：npm test']);
    // Task 2: code change
    fs.writeFileSync(path.join(seed, 'a.mjs'), 'export const a = 1;\n');
    gitExec(seed, ['add', 'a.mjs']);
    gitExec(seed, ['commit', '-q', '-m', 'task(2): code a']);
    // Task 3: code change (claim will be stolen during CLI run -> must NOT be committed!)
    fs.writeFileSync(path.join(seed, 'b.mjs'), 'export const b = 2;\n');
    gitExec(seed, ['add', 'b.mjs']);
    gitExec(seed, ['commit', '-q', '-m', 'task(3): code b']);
    // Task 4: untagged code commit inside merge whose tagged commit only edits docs -> must NOT pass L0!
    gitExec(seed, ['checkout', '-q', '-b', 'task/4-e1']);
    fs.writeFileSync(path.join(seed, 'sneaky.mjs'), 'export const sneaky = 1;\n');
    gitExec(seed, ['add', 'sneaky.mjs']);
    gitExec(seed, ['commit', '-q', '-m', 'helper tweak']);
    fs.writeFileSync(path.join(seed, 'docs/t4.md'), 'doc only\n');
    gitExec(seed, ['add', 'docs/t4.md']);
    gitExec(seed, ['commit', '-q', '-m', 'task(4): docs']);
    gitExec(seed, ['checkout', '-q', 'dev']);
    gitExec(seed, ['merge', '--no-ff', '-q', 'task/4-e1', '-m', 'Merge task/4-e1 (task #4) [auto-merge]\n\n合并前测试：已跑过并通过\n命令：npm test']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);

    const adapters = path.join(tmp, 'adapters');
    fs.mkdirSync(adapters);
    const countFile = path.join(tmp, 'cli-calls.txt');
    fs.writeFileSync(path.join(tmp, 'judge.mjs'), `
      import fs from 'node:fs';
      import { execFileSync } from 'node:child_process';
      const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
      const p = process.argv[2];
      if (!p.includes('#2') || !p.includes('#3') || !p.includes('#4') || p.includes('批量验收以下 4 个')) process.exit(7);
      // Simulate another node taking over task #3's claim mid-review.
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@local' };
      const thief = execFileSync('git', ['--git-dir', ${JSON.stringify(bare)}, 'commit-tree', 'dev^{tree}', '-m', 'stolen claim'], { encoding: 'utf8', env: gitEnv }).trim();
      execFileSync('git', ['--git-dir', ${JSON.stringify(bare)}, 'update-ref', 'refs/claims/3', thief]);
      fs.writeFileSync('.fleet-review.json', JSON.stringify({
        verdicts: [
          { taskId: 2, verdict: 'accept', reason: 'A 好了', checked: ['看了 a.mjs'] },
          { taskId: 3, verdict: 'accept', reason: 'B 好了', checked: ['看了 b.mjs'] },
          { taskId: 4, verdict: 'accept', reason: 'T4 好了', checked: ['看了 sneaky.mjs'] },
        ],
      }));
    `);
    fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: [path.join(tmp, 'judge.mjs'), '{prompt}'] }));

    const runner = new FleetRunner({
      pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false, slots: { total: 3 },
      reviewPolicy: { batchReview: true, tieredReview: { enabled: true, autoAcceptLowRisk: true, maxLowRiskLines: 40 } },
      projects: [{ repo: 'org/app', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }, { id: 'lead', cli: 'mock' }] }],
    }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    await runner.refreshDoctor();
    const out = await runner.evaluateRepo('org/app');
    for (let i = 0; i < 400 && runner.activeRuns.size; i += 1) await new Promise(r => setTimeout(r, 25));
    assert.equal(out.decisions.filter(d => d.action === 'review').length, 1);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1);
    const updated = gitExec(bare, ['show', 'dev:plan.md']);
    assert.equal(byId(updated, 1).status, 'done');
    assert.match(byId(updated, 1).note, /系统 L0 门禁/);
    assert.equal(byId(updated, 2).status, 'done');
    assert.equal(byId(updated, 3).status, 'review'); // claim lost -> must NOT write verdict
    assert.equal(byId(updated, 4).status, 'done');   // caught by AI, NOT L0
    assert.doesNotMatch(byId(updated, 4).note, /系统 L0 门禁/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HTTP /api/tasks/review-batch and MCP batch tools enforce scope and forward correctly', async () => {
  const calls = [];
  const ui = createUiServer({
    port: 0,
    runner: {
      config: { pc: 'pc-a', projects: [{ repo: 'org/app', branch: 'dev', roles: [{ id: 'dev-1', cli: 'codex' }] }] },
      getSnapshot: () => ({ pc: 'pc-a', paused: false, activeRuns: [], tasks: [] }),
      getSanitizedConfig: () => ({ pc: 'pc-a', projects: [] }),
      _writeAudit: e => calls.push({ audit: e }),
      evaluateRepo: async () => ({}),
    },
    reviewTasksBatchFn: async payload => {
      calls.push(payload);
      return { ok: true, repo: payload.repo, branch: payload.branch, appliedCount: payload.reviews.length, skippedCount: 0, results: payload.reviews.map(r => ({ id: r.id, ok: true, verdict: r.verdict, title: `T${r.id}` })) };
    },
  });
  const addr = await ui.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    assert.ok(MCP_TOOLS.some(t => t.name === 'fleet_task_add_batch'));
    assert.ok(MCP_TOOLS.some(t => t.name === 'fleet_task_review_batch'));
    // Cross-repo lead must be rejected with 403
    const crossRes = await fetch(`${baseUrl}/api/tasks/review-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'org/app', reviewer: 'lead:org/other', reviews: [{ task: 1, verdict: 'accept' }] }),
    });
    assert.equal(crossRes.status, 403);

    const mcp = createMcpHandler({ baseUrl });
    const revOut = await mcp({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'fleet_task_review_batch',
        arguments: {
          repo: 'org/app', reviewer: 'lead:org/app',
          reviews: [
            { task: 1, verdict: 'accept', note: 'good', selected: ['a.png'] },
            { task: 2, verdict: 'redo', note: 'fix test' },
          ],
        },
      },
    });
    assert.equal(revOut.result.isError, false);
    const parsed = JSON.parse(revOut.result.content[0].text);
    assert.equal(parsed.appliedCount, 2);
    assert.match(calls[0].reviews[0].note, /选用 a\.png；good/);
  } finally {
    await ui.close();
  }
});

test('config-store validates batch and tiered review policy; goal-plan sanitizes acceptance contract', () => {
  const cfg = sanitizeWorkerConfig({
    reviewPolicy: {
      batchReview: true,
      batchMaxTasks: 6,
      batchMaxDiffLines: 1200,
      tieredReview: { enabled: true, autoAcceptLowRisk: true, maxLowRiskLines: 30, maxLowRiskFiles: 3, l1Cli: 'workbuddy', l1Model: 'fast-1', l1Effort: 'low' },
    },
  });
  assert.equal(cfg.reviewPolicy.batchMaxTasks, 6);
  assert.equal(cfg.reviewPolicy.tieredReview.l1Cli, 'workbuddy');
  assert.equal(cfg.reviewPolicy.tieredReview.l1Model, 'fast-1');

  const stringFalse = sanitizeWorkerConfig({
    reviewPolicy: { tieredReview: { enabled: 'false', autoAcceptLowRisk: 'false' } },
  });
  assert.equal(stringFalse.reviewPolicy.tieredReview.enabled, false);
  assert.equal(stringFalse.reviewPolicy.tieredReview.autoAcceptLowRisk, false);

  const gp = readGoalPlan({
    summary: '实现登录',
    tasks: [{
      title: '加页面',
      role: 'dev-1',
      done: '页面能打开',
      files: ['src/login.js', '../etc/passwd', '/abs/path', 'docs/login.md', 'src/login.js'],
      verify: 'npm test',
    }],
  }, { roles: [{ id: 'dev-1' }] });
  assert.deepEqual(gp.tasks[0].workPaths, ['src/login.js', 'docs/login.md']);
  assert.equal(gp.tasks[0].verify, 'npm test');
  assert.match(gp.tasks[0].note, /验证：npm test/);
});
