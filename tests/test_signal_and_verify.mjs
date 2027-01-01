import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetRunner } from '../worker/runner.mjs';
import { launchCli } from '../worker/lib/doctor.mjs';
import { buildSessionTitle, withSessionTitle } from '../worker/lib/roles.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import { applyVerifyResult, renderPrProofOfWork, updatePlanRow } from '../templates/merge-finish.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-signal-'));
const audit = dir => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const idle = repo => ({
  mirrorPath: '/fake',
  source: { pickNext: () => ({ task: null, reason: 'no_eligible_task' }) },
  claims: [],
  parsed: { tasks: [{ id: 1, repo, title: 't' }] },
});
function makeRunner(dir, extra = {}) {
  return new FleetRunner({
    pc: 't', dataDir: dir, minFreeDiskGb: 0, signalRetryDelaysMs: [5, 5],
    projects: [{ repo: 'org/a', roles: [{ id: 'dev-1', cli: 'x' }] }], ...extra,
  }, { baseDir: dir, dryRun: true });
}

test('a signal whose check fails is retried, recorded, and never reported as handled', async () => {
  const dir = tmpDir();
  try {
    const runner = makeRunner(dir);
    runner.config.trigger = { mode: 'bell-sse', url: 'http://127.0.0.1:9' };
    const { onChange } = runner._buildTrigger();
    let calls = 0;
    runner.inspectRepo = async p => { if (++calls < 3) throw new Error('fetch timed out'); return idle(p.repo); };
    await onChange({ repo: 'org/a' });
    assert.equal(calls, 3);
    let log = audit(dir);
    assert.equal(log.filter(e => e.event === 'evaluate_error').length, 1, 'same error is recorded once');
    assert.deepEqual(log.filter(e => e.event === 'signal').map(e => [e.attempts, e.outcome]), [[3, 'dev-1: no_eligible_task']]);

    runner.inspectRepo = async () => { throw new Error('still offline'); };
    await assert.rejects(() => onChange({ repo: 'org/a' }), /still offline/);
    assert.equal(audit(dir).at(-1).outcome, 'error');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a signal that arrives during another check waits and runs its own check', async () => {
  const dir = tmpDir();
  try {
    const runner = makeRunner(dir);
    runner._started = true;
    let calls = 0;
    let release;
    const gate = new Promise(r => { release = r; });
    runner.inspectRepo = async p => { if (++calls === 1) await gate; return idle(p.repo); };
    const patrol = runner.evaluateRepo(null);
    let handled = false;
    const signals = Promise.all([1, 2].map(() => runner.evaluateReliably('org/a', { source: 'bell' }))).then(() => { handled = true; });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(handled, false);
    release();
    await patrol;
    await signals;
    assert.equal(calls, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a dispatch that fails before the CLI starts is recorded and retried a bounded number of times', async () => {
  const dir = tmpDir();
  try {
    const runner = makeRunner(dir, { dispatchRetryMs: 5 });
    runner._started = true;
    let evals = 0;
    runner.evaluateRepo = async () => { evals++; return { decisions: [] }; };
    for (let i = 0; i < 5; i++) {
      runner.activeRuns.set('r', {});
      runner._onDispatchError('org/a', 7, 'r', new Error('worktree failed'));
      assert.equal(runner.activeRuns.size, 0);
    }
    await new Promise(r => setTimeout(r, 60));
    assert.equal(evals, 3);
    assert.equal(audit(dir).filter(e => e.event === 'dispatch_error' && e.task === 7).length, 5);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('session title keeps the task text and doubao can rename a session', () => {
  assert.equal(buildSessionTitle({ repo: 'o/demo-game', displayName: '演示项目' }, { id: 31, title: '异兽的入口，和混沌的样子' }), '演示项目31 异兽的入口，和混沌的样子');
  assert.equal(buildSessionTitle({ repo: 'o/agent-fleet-sandbox' }, { id: 3, title: '新增 subtract 函数和单测' }), 'agent-fleet-sandbox3 新增 subtrac');
  const prompt = withSessionTitle('演示项目31 异兽的入口', 'Repository: o/r');
  assert.equal(prompt.slice(0, 48).trim(), '演示项目31 异兽的入口');
  assert.match(prompt, /\n\nRepository: o\/r$/);
  assert.equal(doubao.sessionIdRegex.exec('[cli-chat] {"conversation_id":"38462322725674754"}')[1], '38462322725674754');
  assert.deepEqual(doubao.renameArgs({ sessionId: '9', title: 'T' }), ['rename', '9', 'T']);
  // Doubao refuses names over 20 characters, which used to leave the session unnamed.
  assert.equal([...doubao.renameArgs({ sessionId: '9', title: 'agent-fleet-sandbox15 自检：pc-b 的豆包' })[2]].length <= 20, true);
});

test('a session is named after the AI has answered, so the app cannot put its own title back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-name-'));
  try {
    const cli = path.join(dir, 'cli.mjs');
    fs.writeFileSync(cli, `import fs from 'node:fs';
      const [cmd, id, name] = process.argv.slice(2);
      if (cmd === 'rename') fs.appendFileSync('order.txt', 'named ' + id + ' ' + name);
      else { console.log('session=1234567'); fs.appendFileSync('order.txt', 'answered,'); }`);
    const fake = {
      name: 'fake', sessionIdRegex: /session=(\d+)/,
      buildCommand: () => ({ cmd: process.execPath, args: [cli, 'run'] }),
      renameArgs: ({ sessionId, title }) => [cli, 'rename', sessionId, title],
    };
    await launchCli(fake, process.execPath, { prompt: 'p', title: '试 能不能用', workdir: dir, timeoutMs: 10_000, config: { useBwrap: false }, dataDir: dir });
    assert.equal(fs.readFileSync(path.join(dir, 'order.txt'), 'utf8'), 'answered,named 1234567 试 能不能用');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed re-run blocks the task, and the default policy asks for the re-run', () => {
  const env = { task: 3, epoch: 1, status: 'done', role: 'dev-1', pc: 'a', cli: 'x', runId: 'r', summary: '写好了', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z' };
  const failed = applyVerifyResult(env, { result: 'failure' });
  assert.equal(failed.status, 'blocked');
  assert.match(updatePlanRow('| 3 | T | 计划 | 待做 | n |', failed).text, /\| 未做 \|.*自动续做.*GitHub 重跑测试没通过/);
  assert.match(renderPrProofOfWork(failed), /GitHub 重跑测试\*\*：没通过/);
  assert.equal(applyVerifyResult(env, { result: 'success', tests: 'passed' }).status, 'done');
  assert.equal(applyVerifyResult(env, { result: 'success', tests: 'skipped' }).ciTests, 'skipped');
  assert.equal(applyVerifyResult({ ...env, status: 'blocked' }, { result: 'success' }).ciTests, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/policy.json'), 'utf8')).verifyMode, 'ci_full');
});

test('setup-repo fills in the npm test command and says so when it finds none', () => {
  const dir = tmpDir();
  try {
    const setup = name => {
      const repo = path.join(dir, name);
      const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/agent-fleet.mjs'), 'setup-repo', repo], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return { out: r.stdout, policy: JSON.parse(fs.readFileSync(path.join(repo, '.agent-fleet/policy.json'), 'utf8')) };
    };
    for (const name of ['npm', 'other']) execFileSync('git', ['init', '-q', path.join(dir, name)]);
    fs.writeFileSync(path.join(dir, 'npm', 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    assert.deepEqual(setup('npm').policy.testCommand, ['npm', 'test']);
    const other = setup('other');
    assert.deepEqual(other.policy.testCommand, []);
    assert.match(other.out, /没找到测试命令/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('doubao: only the reply text becomes the summary, not its logs or tool calls', () => {
  const out = [
    '[cli-chat] {"eventName":"SSE_ACK","conversation_id":"38462322725674754"}',
    JSON.stringify({ type: 'result', session_id: '38462322725674754', result: { type: 'text', content: '做好了。\n\n结果：新建了一个文件' }, tool_calls: [{ name: 'Bash', input: { command: 'ls' } }] }),
    '[cli-chat] {"eventName":"cli_task_finished"}',
  ].join('\n');
  const r = doubao.parseOutput(out, '');
  assert.equal(r.sessionId, '38462322725674754');
  assert.equal(r.summary, '做好了。\n\n结果：新建了一个文件');
  assert.equal(doubao.parseOutput('[cli-chat] {"a":1}\n出错了', '').summary, '出错了');
});
