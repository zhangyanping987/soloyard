// Finished work must arrive once, from the run that holds the task, and into the right branch.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseMarkdownPlan, pickNextTask } from '../worker/sources/markdown-plan.mjs';
import { applyVerifyResult, planRefusal, updatePlanRow } from '../templates/merge-finish.mjs';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { scrubKeys } from '../worker/lib/feedback.mjs';
import { drainPushQueue, enqueuePush, gitExec, releaseClaim, tryClaim } from '../worker/lib/git-engine.mjs';
import { buildEnvelope } from '../worker/lib/envelope.mjs';
import { readJsonSafe, writeJsonAtomic } from '../worker/lib/state.mjs';
import { mergeFinishedWork } from '../worker/lib/local-merge.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = ['-c', 'user.name=T', '-c', 'user.email=t@local'];
const unixOnly = { skip: process.platform === 'win32' ? 'the workflow runs on ubuntu' : false };
const PLAN = rows => `| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;

function makeRemote(t, { branch = 'dev', files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20 }));
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  gitExec(root, ['init', '-q', '--bare', '-b', branch, bare]);
  gitExec(root, ['init', '-q', '-b', branch, work]);
  for (const [f, text] of Object.entries({ 'a.txt': 'a', ...files })) {
    fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    fs.writeFileSync(path.join(work, f), text);
  }
  gitExec(work, ['add', '.']);
  gitExec(work, [...ID, 'commit', '-qm', 'init']);
  gitExec(work, ['remote', 'add', 'origin', bare]);
  gitExec(work, ['push', '-q', 'origin', branch]);
  const commit = (name, file, text = name) => {
    gitExec(work, ['checkout', '-q', '-B', name, `origin/${branch}`]);
    fs.writeFileSync(path.join(work, file), text);
    gitExec(work, ['add', '.']);
    gitExec(work, [...ID, 'commit', '-qm', name]);
    return gitExec(work, ['rev-parse', 'HEAD']).trim();
  };
  const remoteSha = name => { try { return gitExec(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).trim(); } catch { return ''; } };
  return { root, bare, work, commit, remoteSha };
}

// Holds a push open while the test does something else, on any system.
function slowPushes(bare, ms = 700) {
  const hook = path.join(bare, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nsleep ${ms / 1000}\n`, { mode: 0o755 });
}

test('push queue: work added while another item is being pushed is not lost', async t => {
  const r = makeRemote(t);
  const queue = path.join(r.root, 'queue.json');
  const a = r.commit('task/1-e1', 'one.txt');
  const b = r.commit('task/2-e1', 'two.txt');
  slowPushes(r.bare);
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/1-e1', sha: a });
  const draining = drainPushQueue(queue);
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/2-e1', sha: b });
  assert.equal((await draining).pushed, 1);
  assert.deepEqual(readJsonSafe(queue).map(q => q.branch), ['task/2-e1']);
  await drainPushQueue(queue);
  assert.deepEqual([r.remoteSha('task/1-e1'), r.remoteSha('task/2-e1')], [a, b]);
  assert.deepEqual(readJsonSafe(queue), []);
});

test('push queue: newer work on the same branch survives the older push, and two rounds at once push once', async t => {
  const r = makeRemote(t);
  const queue = path.join(r.root, 'queue.json');
  const first = r.commit('task/1-e1', 'one.txt');
  slowPushes(r.bare);
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/1-e1', sha: first });
  const draining = drainPushQueue(queue);
  const second = drainPushQueue(queue);
  fs.writeFileSync(path.join(r.work, 'more.txt'), 'more');
  gitExec(r.work, ['add', '.']);
  gitExec(r.work, [...ID, 'commit', '-qm', 'more']);
  const newer = gitExec(r.work, ['rev-parse', 'HEAD']).trim();
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/1-e1', sha: newer });
  assert.equal((await second).pushed, 0);
  assert.equal((await draining).pushed, 1);
  assert.deepEqual(readJsonSafe(queue).map(q => q.sha), [newer]);
  await drainPushQueue(queue);
  assert.equal(r.remoteSha('task/1-e1'), newer);
});

test('push queue: a failed push stays, a file written by an older version still works', async t => {
  const r = makeRemote(t);
  const queue = path.join(r.root, 'queue.json');
  const sha = r.commit('task/2-e1', 'two.txt');
  writeJsonAtomic(queue, [
    { workspaceDir: r.work, branch: 'task/9-e1', queuedAt: '2026-12-30T00:00:00Z' },
    { workspaceDir: r.work, branch: 'task/2-e1', queuedAt: '2026-12-30T00:00:01Z' },
  ]);
  const out = await drainPushQueue(queue);
  assert.deepEqual([out.pushed, out.remaining], [1, 1]);
  assert.deepEqual(readJsonSafe(queue).map(q => q.branch), ['task/9-e1']);
  assert.equal(r.remoteSha('task/2-e1'), sha);
});

test('push queue: what is pushed is the finished commit, and a task that went to another run is not pushed', async t => {
  const r = makeRemote(t);
  const queue = path.join(r.root, 'queue.json');
  const sha = r.commit('task/1-e1', 'one.txt');
  // The next task moved the branch name on.
  gitExec(r.work, ['checkout', '-q', '-B', 'task/1-e1', 'origin/dev']);
  const mine = await tryClaim(r.work, 1, { role: 'dev-1', pc: 'a', runId: 'run-old' });
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/1-e1', sha, task: 1, runId: 'run-old' });
  await drainPushQueue(queue);
  assert.equal(r.remoteSha('task/1-e1'), sha);

  await releaseClaim(r.work, 1, { expectedSha: mine.sha });
  const beside = await tryClaim(r.work, 1, { role: 'dev-1', pc: 'b', runId: 'run-next' });
  assert.equal(beside.epoch, 2, 'the branch of round 1 is still there and would refuse the new work');
  await releaseClaim(r.work, 1, { expectedSha: beside.sha });
  gitExec(r.work, ['push', '-q', 'origin', '--delete', 'task/1-e1']);
  const again = await tryClaim(r.work, 1, { role: 'dev-1', pc: 'b', runId: 'run-new' });
  assert.equal(again.epoch, 1, 'a released task starts again at 1, so the round number cannot tell the two runs apart');
  gitExec(r.bare, ['update-ref', '-d', 'refs/heads/task/1-e1']);
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/1-e1', sha, task: 1, runId: 'run-old' });
  const out = await drainPushQueue(queue);
  assert.deepEqual([out.pushed, out.staleItems.length, out.remaining], [0, 1, 0]);
  assert.equal(r.remoteSha('task/1-e1'), '');
  assert.equal(gitExec(r.work, ['rev-parse', 'refs/late/run-old']).trim(), sha);
});

test('push queue: work whose files or commit are gone leaves the list and is reported; an unplugged drive is waited for', async t => {
  const r = makeRemote(t);
  const queue = path.join(r.root, 'queue.json');
  enqueuePush(queue, { workspaceDir: path.join(r.root, 'deleted'), branch: 'task/1-e1', sha: 'a'.repeat(40), task: 1, runId: 'r1' });
  enqueuePush(queue, { workspaceDir: r.work, branch: 'task/2-e1', sha: 'b'.repeat(40), task: 2, runId: 'r2' });
  enqueuePush(queue, { workspaceDir: path.join(r.root, 'drive', 'w'), branch: 'task/3-e1', sha: 'c'.repeat(40), task: 3, runId: 'r3' });
  const out = await drainPushQueue(queue);
  assert.deepEqual(out.staleItems.map(i => [i.task, i.lost]), [[1, true], [2, true]]);
  assert.deepEqual(readJsonSafe(queue).map(q => q.task), [3]);
});

test('push queue: two programs adding work at the same time lose nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = path.join(dir, 'queue.json');
  const code = `import { enqueuePush } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'worker/lib/git-engine.mjs')).href)};
    for (let i = 0; i < 40; i++) enqueuePush(${JSON.stringify(queue)}, { workspaceDir: 'w', branch: process.argv[1] + i });`;
  await Promise.all(['a', 'b', 'c'].map(n => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, n])));
  assert.equal(readJsonSafe(queue).length, 120);
  assert.equal(fs.existsSync(`${queue}.lock`), false);
});

const ENV = {
  schemaVersion: 1, runId: 'run-new', task: 1, epoch: 1, status: 'done', role: 'dev-1', pc: 'a', cli: 'x', model: 'm', headline: '加好了',
  startedAt: '2026-12-30T00:00:00Z', finishedAt: '2026-12-30T00:01:00Z', summary: '加好了', localTestExitCode: null,
};

test('merge gate: the same round from another run is refused, and never marks the task blocked', () => {
  const judge = claim => evaluateMergeGate({
    envelope: ENV, policy: {}, currentClaim: { task: 1, epoch: 1, role: 'dev-1', ...claim }, branchName: 'task/1-e1', changes: [],
  });
  assert.equal(judge({ runId: 'run-new' }).ok, true);
  for (const claim of [{ runId: 'run-old' }, {}]) {
    const r = judge(claim);
    assert.deepEqual([r.ok, r.trusted], [false, false]);
    assert.match(r.violations.join(), /run mismatch/);
  }
});

test('a dropped, accepted or missing task is neither marked nor merged', () => {
  const plan = PLAN([[1, 'A', '计划', '放弃', '不要了'], [2, 'B', '计划', '已做', '负责人：验收通过'], [3, 'C', '计划', '已做', '等 2 验收通过'], [4, 'D', '计划', '待做', '上次验收通过后返工']]);
  const of = task => ({ ...ENV, task });
  for (const [task, why] of [[1, /放弃/], [2, /验收通过/], [9, /没有这个任务/]]) {
    assert.match(planRefusal(plan, of(task)), why);
    assert.deepEqual(updatePlanRow(plan, of(task)), { changed: false, text: plan });
    assert.equal(updatePlanRow(plan, { ...of(task), status: 'blocked' }).changed, false);
  }
  for (const task of [3, 4]) assert.equal(updatePlanRow(plan, of(task)).changed, true);
  assert.match(planRefusal(`${plan}| 4 | E | 计划 | 待做 | |\n`, of(4)), /同一个编号/);
  assert.match(planRefusal('', of(4)), /没有这个任务/);
  // The number stayed, the request did not.
  const titled = t => ({ ...of(4), title: t });
  assert.match(planRefusal(plan, titled('另一项工作')), /换了内容/);
  assert.deepEqual(updatePlanRow(plan, titled('另一项工作')), { changed: false, text: plan });
  for (const same of ['D', ' d。', undefined]) assert.equal(planRefusal(plan, titled(same)), '', 'spaces, punctuation and older workers');
  for (const [was, now, same] of [
    ['改为 x > 10', '改为 x < 10', false], ['改为 x > 10', '改为 x＞10。', true], ['温度设成 -5', '温度设成 5', false], ['间隔 1.5 秒', '间隔 15 秒', false],
    ['a >= b', 'a > b', false], ['a+b', 'a-b', false], ['提到 50%', '提到 50', false], ['10:30 提醒', '1030 提醒', false], ['开 !debug', '开 debug', false],
    ['修“登录”，再测', '修登录, 再测。', true], ['改 `a|b`', '改 a\\|b', true], ['**加** 按钮', '加按钮！', true], ['按钮（蓝）', '按钮(蓝)', true],
  ]) assert.equal(planRefusal(PLAN([[4, now, '计划', '待做', '']]), titled(was)) === '', same, `${was} / ${now}`);
  const progress = PLAN([[4, 'D', '计划', '进行中', '做到一半'], [5, 'E', '计划', '待做', '新加的']]);
  assert.equal(planRefusal(progress, titled('D')), '', 'progress and other rows do not matter');
  // Issue numbers have nothing to do with the rows of a plan.md that happens to be there.
  assert.equal(planRefusal(plan, { ...of(9), taskSource: 'github-issues' }), '');
  assert.equal(updatePlanRow(plan, { ...of(4), taskSource: 'github-issues' }).changed, false);
});

test('only a statement of its own accepts a task, in the worker and in the merge script alike', () => {
  const line = file => /const ACCEPTED_MARK_RE = .*/.exec(fs.readFileSync(path.join(ROOT, file), 'utf8'))[0];
  assert.equal(line('worker/sources/markdown-plan.mjs'), line('templates/merge-finish.mjs'));
  const judge = note => {
    const plan = PLAN([[1, 'A', '计划', '已做', note], [2, 'B', '计划', '待做', '等 1 验收通过']]);
    const parsed = parseMarkdownPlan(plan);
    return [pickNextTask(parsed, { id: 'dev-1' }).task?.id === 2, planRefusal(plan, { ...ENV, task: 1 }) !== ''];
  };
  for (const yes of ['验收通过', '做好了；验收通过 2026-12-30 20:00 +0800（负责人 AI lead@a）', '负责人：验收通过', '等 3 验收通过；验收通过 2026-12-30', '已验收通过', '验收通过了', '验收通过。', '验收通过，下一步谁来做？', '验收通过，未发现问题', '验收通过（待发布）', '验收通过，需要定期检查', '验收通过，未发现不确定的地方', '验收通过，可以发版了吗', '整批验收通过，可以发版', '验收通过；会话：甲', '验收通过、基线相同', '验收通过（第 3 批返工后）', '验收通过 2026-12-31 09:22 +0800（负责人 AI lead@a）：都查了。要不要加英文？']) assert.deepEqual(judge(yes), [true, true], yes);
  for (const no of ['待验收', '尚未验收通过', '未验收通过', '没有验收通过', '如果验收通过再发版', '验收通过后发版', '等 3 验收通过', '等 3、4 验收通过', '参考任务 5 验收通过的做法', '验收通过了吗？', '负责人：验收通过？', '验收通过标准：完成测试', '验收通过率还不够', '验收通过，对吗？', '验收通过（真的吗）', '验收通过 的标准见文档', '验收通过（待确认）', '验收通过，未确认', '验收通过（待负责人确认）', '验收通过，等用户拍板', '验收通过。真的吗？', '']) assert.deepEqual(judge(no), [false, false], no);
});

test('requireTests: nothing tested is not a pass; the relaxed policy still only reports it', () => {
  const strict = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/policy.strict.json'), 'utf8'));
  assert.equal(strict.requireTests, true);
  const say = (tests, policy, env = ENV) => applyVerifyResult(env, { result: 'success', tests, policy }).status;
  assert.equal(say('skipped', strict), 'blocked');
  assert.equal(say('passed', strict), 'done');
  assert.equal(say('skipped', {}), 'done');
  const local = { ...strict, verifyMode: 'ci_lint_plus_local_attest' };
  assert.equal(say('skipped', local), 'blocked');
  assert.equal(say('skipped', local, { ...ENV, localTestExitCode: 0 }), 'done');
});

test('the file that goes into the repository carries no raw output', () => {
  const text = fs.readFileSync(path.join(ROOT, 'worker/task-executor.mjs'), 'utf8');
  const handedIn = text.slice(text.indexOf('  const envelope = buildEnvelope({'), text.indexOf('  const commitWork'));
  assert.ok(handedIn.length > 200);
  assert.doesNotMatch(handedIn, /logTail:/);
  assert.equal(buildEnvelope({ ...ENV }).logTail, '');
});

test('the gate scripts also work from a folder that is a link, like /tmp on macOS', unixOnly, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync(path.join(ROOT, 'templates'), path.join(dir, 'link'));
  fs.writeFileSync(path.join(dir, 'e.json'), '{}');
  for (const [name, args] of [['merge-gate.mjs', ['--envelope', 'e.json', '--policy', 'e.json']], ['merge-finish.mjs', []]]) {
    const r = spawnSync(process.execPath, [path.join(dir, 'link', name), ...args], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(r.status, 0, `${name} did nothing and called it a pass`);
  }
});

// --- The workflow itself, run with a local remote instead of GitHub ---

function workflowSteps() {
  const yml = fs.readFileSync(path.join(ROOT, 'templates/merge-task.yml'), 'utf8');
  const steps = {};
  for (const part of yml.split(/^ {6}- name: /m).slice(1)) {
    const name = part.split('\n')[0];
    const body = (/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m.exec(`${part}\n`) ?? /^ {8}run: >-\n((?: {10}.*\n)+)/m.exec(`${part}\n`)?.map(x => `${x.trim().replace(/\n\s+/g, ' ')}\n`))?.[1];
    if (body) steps[name] = body.replace(/^ {10}/gm, '');
  }
  return steps;
}

async function runWorkflow(t, { branch = 'dev', plan, claimRun = 'run-new', envelope = {}, policy: extra = {}, others = {}, beforeMerge = null, beforeBlocked = null, duringPush = null }) {
  const r = makeRemote(t, { branch, files: { 'plan.md': plan } });
  const policy = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/policy.json'), 'utf8')), targetBranch: branch, ...extra };
  for (const [from, to] of [['merge-gate.mjs', '.github/scripts'], ['merge-finish.mjs', '.github/scripts']]) {
    fs.mkdirSync(path.join(r.work, to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'templates', from), path.join(r.work, to, from));
  }
  writeJsonAtomic(path.join(r.work, '.agent-fleet/policy.json'), policy);
  gitExec(r.work, ['add', '.']);
  gitExec(r.work, [...ID, 'commit', '-qm', 'gate']);
  gitExec(r.work, ['push', '-q', 'origin', branch]);
  gitExec(r.work, ['checkout', '-q', '-B', 'task/1-e1']);
  fs.writeFileSync(path.join(r.work, 'feature.txt'), 'new');
  writeJsonAtomic(path.join(r.work, '.worker-envelope.json'), { ...ENV, ...envelope });
  gitExec(r.work, ['add', '.']);
  gitExec(r.work, [...ID, 'commit', '-qm', 'work']);
  const sha = gitExec(r.work, ['rev-parse', 'HEAD']).trim();
  const claim = await tryClaim(r.work, 1, { role: 'dev-1', pc: 'a', runId: claimRun });
  gitExec(r.work, ['push', '-q', 'origin', 'task/1-e1']);
  // Someone else's work, merged into the target branch.
  const mergeOther = files => {
    gitExec(r.work, ['checkout', '-q', '-B', 'other', `origin/${branch}`]);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(r.work, f), text);
    gitExec(r.work, ['add', '.']);
    gitExec(r.work, [...ID, 'commit', '-qm', 'other']);
    gitExec(r.work, ['push', '-q', 'origin', `other:${branch}`]);
    gitExec(r.work, ['fetch', '-q', 'origin']);
    gitExec(r.work, ['checkout', '-q', 'task/1-e1']);
  };
  if (Object.keys(others).length) mergeOther(others);

  const tmp = path.join(r.root, 'tmp');
  fs.mkdirSync(tmp);
  const outFile = path.join(r.root, 'out');
  const steps = workflowSteps();
  const outputs = {};
  const run = (name, step) => {
    fs.writeFileSync(outFile, '');
    const script = steps[name].replaceAll('/tmp/', `${tmp}/`)
      .replace(/\$\{\{ (?:steps|needs)\.(\w+)\.outputs\.(\w+)(?: \|\| '(\w+)')? \}\}/g, (_, s, k, or) => outputs[`${s}.${k}`] || or || '')
      .replaceAll('${{ needs.verify.result }}', outputs.verifyResult)
      .replace(/^(\s*)sleep .*$/gm, '$1:')
      // Someone else pushes right before this step does, once.
      .replace(/^/, step === 'blocked' && duringPush ? `git() { if [ "$1 $2" = "push --atomic" ] && [ ! -e "${tmp}/raced" ]; then touch "${tmp}/raced"; bash "${tmp}/race.sh" >&2; fi; command git "$@"; }\n` : '');
    assert.doesNotMatch(script, /\$\{\{/);
    const res = spawnSync('bash', ['-e', '-c', script], {
      cwd: r.work, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, GITHUB_OUTPUT: outFile, GITHUB_REF_NAME: 'task/1-e1', GITHUB_SHA: sha, GITHUB_RUN_ID: '77', RUNNER_TEMP: tmp, TARGET_BRANCH: branch },
    });
    for (const line of fs.readFileSync(outFile, 'utf8').split('\n').filter(Boolean)) {
      const at = line.indexOf('=');
      outputs[`${step}.${line.slice(0, at)}`] = line.slice(at + 1);
    }
    return res;
  };
  if (duringPush) {
    fs.writeFileSync(path.join(tmp, 'race.sh'), `set -e\ncommand git clone -q -b ${branch} "${r.bare}" "${tmp}/race"\ncd "${tmp}/race"\n${duringPush}\ncommand git add .\ncommand git -c user.name=x -c user.email=x@x commit -qm race\ncommand git push -q origin ${branch}\n`);
  }
  const LATE = 'Move a late result out of the way';
  const verify = run('Re-run tests with the trusted policy from the target branch', 'verify');
  outputs.verifyResult = verify.status === 0 ? 'success' : 'failure';
  // Every job starts from a fresh checkout.
  gitExec(r.work, ['checkout', '-q', '-f', '-B', 'task/1-e1', sha]);
  const gate = run('Read envelope and verify fencing token & merge gate', 'gate');
  if (gate.status !== 0) return { ...r, sha, gate, late: run(LATE, 'late'), outputs };
  run('Apply test result (failed tests block the task instead of merging it)', 'tested');
  await beforeMerge?.({ ...r, claim, mergeOther });
  const merge = ['done', 'partial'].includes(outputs['tested.status'])
    ? run('Merge into the target branch, update plan.md (CAS retry x8), and clean claim', 'merge') : { status: 0 };
  const stopped = outputs['merge.conflict'] === 'true' || outputs['tested.status'] === 'blocked';
  if (stopped) await beforeBlocked?.({ ...r, claim, mergeOther });
  const blocked = stopped ? run('Handle blocked task (update plan.md without merging code)', 'blocked') : null;
  const late = merge.status !== 0 || (blocked && blocked.status !== 0) ? run(LATE, 'late') : null;
  return { ...r, sha, gate, merge, blocked, late, outputs };
}

const inBranch = (r, branch, file) => { try { return execFileSync('git', ['show', `${branch}:${file}`], { cwd: r.bare, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const claimLeft = r => { try { return JSON.parse(gitExec(r.bare, ['log', '-1', '--format=%B', 'refs/claims/1'])).runId; } catch { return null; } };
const TODO = PLAN([[1, 'A', '计划', '待做', '由 dev-1 做']]);

test('workflow: merges into the chosen branch and gives the claim back', unixOnly, async t => {
  for (const branch of ['dev', 'main']) {
    const r = await runWorkflow(t, { branch, plan: TODO });
    assert.equal(r.gate.status, 0, r.gate.stderr + r.gate.stdout);
    assert.equal(r.merge.status, 0, r.merge.stderr);
    assert.equal(inBranch(r, branch, 'feature.txt'), 'new');
    assert.match(inBranch(r, branch, 'plan.md'), /\| 已做 \|/);
    assert.equal(inBranch(r, branch, '.worker-envelope.json'), null);
    assert.equal(claimLeft(r), null);
    assert.equal(r.remoteSha('task/1-e1'), '');
  }
});

test('workflow: a result from an earlier run of the same round is moved aside, not merged', unixOnly, async t => {
  const r = await runWorkflow(t, { plan: TODO, claimRun: 'run-other' });
  assert.equal(r.gate.status, 1);
  assert.equal(inBranch(r, 'dev', 'feature.txt'), null);
  assert.equal(inBranch(r, 'dev', 'plan.md'), TODO);
  assert.equal(claimLeft(r), 'run-other');
  assert.deepEqual([r.remoteSha('late/1-77'), r.remoteSha('task/1-e1')], [r.sha, ''], 'the new run needs the branch name');
});

test('workflow: the task goes to another run between the check and the merge', unixOnly, async t => {
  const r = await runWorkflow(t, {
    plan: TODO,
    beforeMerge: async ({ work, claim }) => {
      await releaseClaim(work, 1, { expectedSha: claim.sha });
      await tryClaim(work, 1, { role: 'dev-1', pc: 'b', runId: 'run-other' });
    },
  });
  assert.equal(r.merge.status, 1);
  assert.equal(inBranch(r, 'dev', 'feature.txt'), null);
  assert.equal(inBranch(r, 'dev', 'plan.md'), TODO);
  assert.equal(claimLeft(r), 'run-other');
  assert.equal(r.remoteSha('late/1-77'), r.sha);
});

test('workflow: a task dropped while it was being done keeps its state, and its code is set aside', unixOnly, async t => {
  const dropped = PLAN([[1, 'A', '计划', '放弃', '不要了']]);
  const r = await runWorkflow(t, { plan: dropped });
  assert.equal(r.merge.status, 0, r.merge.stderr);
  assert.equal(r.blocked.status, 0, r.blocked.stderr);
  assert.equal(inBranch(r, 'dev', 'feature.txt'), null);
  assert.equal(inBranch(r, 'dev', 'plan.md'), dropped);
  assert.equal(r.remoteSha('blocked/1-77'), r.sha);
  assert.equal(claimLeft(r), null);
});

const giveAway = async ({ work, claim }) => {
  await releaseClaim(work, 1, { expectedSha: claim.sha });
  await tryClaim(work, 1, { role: 'dev-1', pc: 'b', runId: 'run-other' });
};

test('workflow: marking a task blocked never touches the row of a run that took it over', unixOnly, async t => {
  const r = await runWorkflow(t, { plan: TODO, envelope: { status: 'blocked' }, beforeBlocked: giveAway });
  assert.equal(r.blocked.status, 1);
  assert.equal(inBranch(r, 'dev', 'plan.md'), TODO);
  assert.equal(claimLeft(r), 'run-other');
  assert.deepEqual([r.remoteSha('late/1-77'), r.remoteSha('blocked/1-77'), r.remoteSha('task/1-e1')], [r.sha, '', ''], 'kept, and out of the way');

  const mine = await runWorkflow(t, { plan: TODO, envelope: { status: 'blocked' } });
  assert.equal(mine.blocked.status, 0, mine.blocked.stderr);
  assert.match(inBranch(mine, 'dev', 'plan.md'), /\| 阻塞 \|/);
  assert.equal(claimLeft(mine), null);
  assert.deepEqual([mine.remoteSha('blocked/1-77'), mine.remoteSha('task/1-e1')], [mine.sha, '']);
});

test('workflow: what is tested is this work together with what was merged before it', unixOnly, async t => {
  // Each passes alone; together they fail.
  const testCommand = ['bash', '-c', '! { test -f feature.txt && test -f other.txt; }'];
  const r = await runWorkflow(t, { plan: TODO, policy: { testCommand }, others: { 'other.txt': 'x' } });
  assert.equal(inBranch(r, 'dev', 'feature.txt'), null);
  assert.match(inBranch(r, 'dev', 'plan.md'), /自动续做.*重跑测试没通过/);

  const clash = await runWorkflow(t, { plan: TODO, others: { 'feature.txt': 'theirs' } });
  assert.match(inBranch(clash, 'dev', 'plan.md'), /自动续做.*冲突/);
  assert.equal(inBranch(clash, 'dev', 'feature.txt'), 'theirs');
});

test('workflow: other work merged after the tests stops a strict merge, and is reported by a relaxed one', unixOnly, async t => {
  const during = files => ({ mergeOther }) => mergeOther(files);
  const testCommand = ['true'];
  const strict = await runWorkflow(t, { plan: TODO, policy: { testCommand, requireTests: true }, beforeMerge: during({ 'other.txt': 'x' }) });
  assert.equal(inBranch(strict, 'dev', 'feature.txt'), null);
  assert.match(inBranch(strict, 'dev', 'plan.md'), /阻塞.*没有测过/);
  const relaxed = await runWorkflow(t, { plan: TODO, policy: { testCommand }, beforeMerge: during({ 'other.txt': 'x' }) });
  assert.equal(inBranch(relaxed, 'dev', 'feature.txt'), 'new');
  assert.equal(JSON.parse(fs.readFileSync(path.join(relaxed.root, 'tmp', 'envelope.json'), 'utf8')).ciTests, 'outdated');
  // Only the task list moved: nothing to test again.
  const plan = await runWorkflow(t, { plan: TODO, policy: { testCommand, requireTests: true }, beforeMerge: during({ 'plan.md': `${TODO}\n` }) });
  assert.equal(inBranch(plan, 'dev', 'feature.txt'), 'new');
});

test('workflow: rules changed after the tests stop the merge, or leave it to the computer that merges now', unixOnly, async t => {
  const now = extra => ({ mergeOther, work }) => {
    const policy = JSON.parse(fs.readFileSync(path.join(work, '.agent-fleet/policy.json'), 'utf8'));
    mergeOther({ '.agent-fleet/policy.json': `${JSON.stringify({ ...policy, ...extra }, null, 2)}\n` });
  };
  const tests = await runWorkflow(t, { plan: TODO, policy: { testCommand: ['true'] }, beforeMerge: now({ testCommand: ['false'] }) });
  assert.equal(inBranch(tests, 'dev', 'feature.txt'), null);
  assert.match(inBranch(tests, 'dev', 'plan.md'), /阻塞.*合并规则改了/);
  assert.equal(tests.remoteSha('blocked/1-77'), tests.sha);

  const moved = await runWorkflow(t, { plan: TODO, policy: { testCommand: ['true'] }, beforeMerge: now({ mergeBy: 'computer', mergeComputer: 'main-pc' }) });
  assert.deepEqual([inBranch(moved, 'dev', 'feature.txt'), inBranch(moved, 'dev', 'plan.md'), claimLeft(moved)], [null, TODO, 'run-new']);
  assert.equal(moved.remoteSha('task/1-e1'), moved.sha, 'the computer finds it there');

  // The old tests failed, or the rules change right before the row is written: also left for the computer, which then merges it once.
  const toComputer = now({ mergeBy: 'computer', mergeComputer: 'main-pc', testCommand: ['true'] });
  const setPolicy = `node -e 'const f = ".agent-fleet/policy.json", fs = require("fs"); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), mergeBy: "computer", mergeComputer: "main-pc" }, null, 2))'`;
  for (const [when, change] of [['beforeMerge', toComputer], ['beforeBlocked', toComputer], ['duringPush', setPolicy]]) {
    const failed = await runWorkflow(t, { plan: TODO, policy: { testCommand: ['false'], requireTests: true }, [when]: change });
    assert.equal(failed.blocked.status, 1, when);
    assert.deepEqual([inBranch(failed, 'dev', 'plan.md'), claimLeft(failed), failed.remoteSha('task/1-e1'), failed.remoteSha('blocked/1-77'), failed.remoteSha('late/1-77')],
      [TODO, 'run-new', failed.sha, '', ''], when);
    const mirror = path.join(failed.root, 'mirror.git');
    gitExec(failed.root, ['clone', '-q', '--bare', failed.bare, mirror]);
    const take = () => mergeFinishedWork({ mirror, url: failed.bare, target: 'dev', branch: 'task/1-e1', sha: failed.sha, workRoot: path.join(failed.root, 'merging'), runTests: async () => ({ code: 0 }) });
    assert.deepEqual([(await take()).result, (await take()).result], ['merged', 'gone']);
    assert.equal(inBranch(failed, 'dev', 'feature.txt'), 'new');
  }
  const still = await runWorkflow(t, { plan: TODO, policy: { testCommand: ['false'] }, beforeMerge: now({ testCommand: ['true'] }) });
  assert.deepEqual([still.blocked.status, claimLeft(still), still.remoteSha('blocked/1-77'), still.remoteSha('task/1-e1')], [0, null, still.sha, ''], 'GitHub still merges it');
});

test('workflow: the policy and the workflow must name the same branch', () => {
  const r = evaluateMergeGate({ envelope: ENV, policy: { targetBranch: 'dev' }, targetBranch: 'main', currentClaim: { task: 1, epoch: 1, role: 'dev-1', runId: 'run-new' }, changes: [] });
  assert.deepEqual([r.ok, r.trusted], [false, true]);
});

// --- setup-repo ---

function setup(dir, ...flags) {
  // Which way of merging is the default depends on whether this computer has settings.
  const cfg = path.join(path.dirname(dir), 'worker.json');
  return spawnSync(process.execPath, [path.join(ROOT, 'bin/agent-fleet.mjs'), 'setup-repo', dir, '--config', cfg, ...flags], { encoding: 'utf8', timeout: 60_000 });
}
const FILES = ['.github/workflows/merge-task.yml', '.github/scripts/merge-gate.mjs', '.github/scripts/merge-finish.mjs'];
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const target = dir => [/TARGET_BRANCH: '(.*)'/.exec(read(dir, FILES[0]))[1], JSON.parse(read(dir, '.agent-fleet/policy.json')).targetBranch];

test('setup-repo: picks the branch the project has, refuses one it does not have', t => {
  const main = makeRemote(t, { branch: 'main' }).work;
  assert.equal(setup(main).status, 0);
  assert.deepEqual(target(main), ['main', 'main']);

  const both = makeRemote(t, { branch: 'main' }).work;
  gitExec(both, ['branch', 'dev']);
  assert.equal(setup(both).status, 0);
  assert.deepEqual(target(both), ['dev', 'dev']);
  assert.equal(setup(both, '--branch', 'main').status, 0);
  assert.deepEqual(target(both), ['main', 'main']);

  const dev = makeRemote(t).work;
  assert.match(setup(dev, '--branch', 'release').stderr, /release/);
  assert.equal(setup(dev, '--branch', 'x;rm').status, 1);
  assert.equal(fs.existsSync(path.join(dev, '.github')), false);
  assert.equal(setup(dev).status, 0);
  assert.deepEqual(target(dev), ['dev', 'dev']);
});

test('setup-repo: merges on this computer once it has settings, unless GitHub is asked for', t => {
  const { root, work } = makeRemote(t);
  assert.match(setup(work, '--merge-by', 'computer').stderr, /soloyard up/);
  writeJsonAtomic(path.join(root, 'worker.json'), { pc: 'main-pc', projects: [] });
  assert.equal(setup(work, '--merge-by', 'moon').status, 1);
  const out = setup(work);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /main-pc/);
  assert.equal(fs.existsSync(path.join(work, '.github')), false);
  assert.match(setup(work, '--merge-by', 'github').stdout, /GitHub/);
  assert.equal(JSON.parse(read(work, '.agent-fleet/policy.json')).mergeBy, 'github');
  assert.equal(fs.existsSync(path.join(work, FILES[0])), true);
});

test('setup-repo: never replaces a file the project made, unless told to, and then keeps a copy', t => {
  const { work } = makeRemote(t, { files: { [FILES[2]]: 'mine' } });
  const no = setup(work);
  assert.equal(no.status, 1);
  assert.match(no.stderr, /merge-finish\.mjs/);
  assert.equal(read(work, FILES[2]), 'mine');
  assert.deepEqual([FILES[0], FILES[1], '.agent-fleet/policy.json'].map(f => fs.existsSync(path.join(work, f))), [false, false, false]);

  const yes = setup(work, '--force');
  assert.equal(yes.status, 0, yes.stderr);
  const backup = path.join(work, '.git', 'agent-fleet-backup');
  assert.equal(read(path.join(backup, fs.readdirSync(backup)[0]), FILES[2]), 'mine');
  assert.notEqual(read(work, FILES[2]), 'mine');

  gitExec(work, ['add', '.']);
  gitExec(work, [...ID, 'commit', '-qm', 'gate']);
  assert.equal(setup(work).status, 0);
  assert.equal(gitExec(work, ['status', '--porcelain']).trim(), '', 'running it again changes nothing');

  // A file we installed ourselves, in an older version, is simply updated.
  const older = `${read(work, FILES[1])}// older\n`;
  fs.writeFileSync(path.join(work, FILES[1]), older);
  const record = JSON.parse(read(work, '.agent-fleet/installed.json'));
  record.files[FILES[1]] = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))', path.join(work, FILES[1])], { encoding: 'utf8' });
  writeJsonAtomic(path.join(work, '.agent-fleet/installed.json'), record);
  assert.equal(setup(work).status, 0);
  assert.notEqual(read(work, FILES[1]), older);
});

test('what an AI wrote is cleaned of keys before it goes into the history', () => {
  const pem = [`-----BEGIN ${'OPENSSH'} PRIVATE KEY-----`, 'b3BlbnNzaA', `-----END ${'OPENSSH'} PRIVATE KEY-----`].join('\n');
  const said = `用了 ${'AKIA'}${'Z'.repeat(16)} 和 ${'xoxb'}-123456789-abcdef，还有\n${pem}\n改好了 src/a.js`;
  assert.equal(scrubKeys(said), '用了 [密钥] 和 [密钥]，还有\n[密钥]\n改好了 src/a.js');
});

test('workflow: setting a blocked result aside leaves the branch of the run that has the task now', unixOnly, async t => {
  let theirs = '';
  const r = await runWorkflow(t, {
    plan: TODO, envelope: { status: 'blocked' },
    beforeBlocked: async ({ work, claim }) => {
      await releaseClaim(work, 1, { expectedSha: claim.sha });
      await tryClaim(work, 1, { role: 'dev-1', pc: 'b', runId: 'run-other' });
      gitExec(work, [...ID, 'commit', '-q', '--allow-empty', '-m', 'their work']);
      theirs = gitExec(work, ['rev-parse', 'HEAD']).trim();
      gitExec(work, ['push', '-q', '-f', 'origin', `${theirs}:refs/heads/task/1-e1`]);
    },
  });
  assert.equal(r.blocked.status, 1);
  assert.deepEqual([r.remoteSha('task/1-e1'), r.remoteSha('late/1-77')], [theirs, r.sha]);
  assert.equal(inBranch(r, 'dev', 'plan.md'), TODO);
});

test('workflow: a result for what the row used to ask is set aside, and the new request stays to be done', unixOnly, async t => {
  const r = await runWorkflow(t, { plan: TODO, envelope: { title: '原来的要求' } });
  assert.equal(r.blocked.status, 0, r.blocked.stderr);
  assert.equal(inBranch(r, 'dev', 'feature.txt'), null);
  assert.equal(inBranch(r, 'dev', 'plan.md'), TODO);
  assert.equal(claimLeft(r), null, 'free to be taken again');
  assert.deepEqual([r.remoteSha('blocked/1-77'), r.remoteSha('task/1-e1')], [r.sha, '']);
  assert.equal((await runWorkflow(t, { plan: TODO, envelope: { title: 'A' } })).merge.status, 0);
});
