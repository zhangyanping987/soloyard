// Work that only needs the AI to try again does not wait for a person: what it is told beforehand, and what happens
// when its tool loses the line or it leaves a clash unsorted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { renderPrProofOfWork, updatePlanRow, applyVerifyResult } from '../templates/merge-finish.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { buildRolePrompt, describeLimits } from '../worker/lib/roles.mjs';
import { loadAdapters } from '../worker/adapters/index.mjs';
import { createLoopDetector } from '../worker/lib/run-guard.mjs';
import { createProgressTracker } from '../worker/lib/run-progress.mjs';
import { readUsage } from '../worker/lib/stats.mjs';
import { rememberSession } from '../worker/lib/sessions.mjs';
import { FleetRunner } from '../worker/runner.mjs';

const plan = rows => `# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const MIN = 60_000;

test('the AI is told before it starts what it may change, and a long list is cut short', () => {
  const policy = { protectedPaths: ['plan.md'], roles: { art: { allowedPaths: Array.from({ length: 20 }, (_, i) => `art/${i}/**`), addOnly: true, allowedExtensions: ['.png'] } } };
  const limits = describeLimits(policy, 'art-2');
  assert.match(limits, /只能改这些路径：art\/0\/\*\*[\s\S]*等 20 条[\s\S]*不能碰：plan\.md[\s\S]*只能新增[\s\S]*\.png[\s\S]*不要硬改/);
  assert.ok(!limits.includes('art/15'));
  assert.equal(describeLimits({}, 'dev'), '');
  assert.ok(buildRolePrompt({ role: { id: 'art' }, project: { repo: 'o/r' }, task: { id: 1, title: 'A' }, limits }).includes(limits));
});

test('rules about paths can be put right by the AI; everything else still stops', () => {
  const envelope = { schemaVersion: 1, status: 'done', role: 'dev', task: 1, epoch: 1 };
  const check = (changes, policy) => evaluateMergeGate({ envelope, policy: { requireActiveClaim: false, roles: { dev: { allowedPaths: ['src/**'] } }, ...policy }, changes });
  const out = check([{ status: 'M', path: 'docs/a.md' }]);
  assert.ok(out.fixable);
  assert.match(out.how, /docs\/a\.md 不在岗位 dev 能改的范围里.*src\/\*\*.*提问/);
  assert.equal(check([{ status: 'M', path: 'docs/a.md' }], { allowedRoles: ['qa'] }).fixable, false);
  assert.equal(check([{ status: 'D', path: 'docs/t.test.js' }], { testPathPatterns: ['**/*.test.js'] }).fixable, false);
});

test('GitHub merging sends back the same way, and only a real test failure does', () => {
  const env = { task: 1, status: 'done', role: 'dev', pc: 'a', cli: 'x', headline: '好了', ciTests: undefined };
  const failed = applyVerifyResult(env, { result: 'failure', tail: 'x'.repeat(900) });
  assert.ok(failed.retry.why.length < 400);
  assert.equal(updatePlanRow(plan([[1, 'A', '计划', '待做', '']]), failed).sentBack, true);
  assert.equal(applyVerifyResult(env, { result: 'cancelled' }).retry, undefined);
  assert.equal(applyVerifyResult(env, { result: 'success', tests: 'conflict' }).retry.said, '好了');
  assert.match(renderPrProofOfWork({ ...failed, sentBack: true }), /接着改/);
  assert.match(renderPrProofOfWork({ ...failed, sentBack: false }), /已阻塞/);
});

test('a dropped line stops the run after ten quiet minutes, unless anything else happens', () => {
  const lost = ['Connection lost, reconnecting to the service… (attempt 1)...\n', 'Retry attempt 1...\n'];
  const after = (chunks, then, opts) => {
    const d = createLoopDetector({}, { now: 0, ...opts });
    chunks.forEach((c, i) => d.onChunk(c, MIN + i));
    then?.(d);
    return d.check({ now: 12 * MIN })?.code ?? null;
  };
  assert.equal(after(lost), 'connection_lost');
  assert.equal(after(lost, null, { heavy: true }), 'connection_lost');
  assert.equal(after(['Connection lost, recon', 'necting (attempt 2)...\n']), 'connection_lost');
  assert.equal(after(['{"type":"error","message":"Reconnecting... 2/5"}\n']), 'connection_lost');
  assert.equal(after([...lost, 'Reading the next file\n']), null);
  assert.equal(after(lost, d => d.noteFileChange('a.txt', 2 * MIN)), null);
  assert.equal(after([...lost, '{"type":"item.completed","item":{"text":"hi"}}\n']), null);
  // What the AI read or ran is not the tool speaking.
  assert.equal(after(['{"type":"item.completed","item":{"aggregated_output":"Connection lost, reconnecting (attempt 1)","exit_code":1}}\n']), null);
  // A tool connecting to something of the task's, then compiling in silence, has not lost its line.
  assert.equal(after(['Connecting to database...\n']), null);
  assert.equal(after(['The test prints "Connection lost, reconnecting…" when offline\n']), null);
  const off = createLoopDetector({ enabled: false }, { now: 0 });
  off.onChunk(lost[0], 0);
  assert.equal(off.check({ now: 60 * MIN }), null);
});

function project(tmp) {
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  const save = msg => { gitExec(seed, ['add', '.']); gitExec(seed, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit', '-q', '-m', msg]); return gitExec(seed, ['rev-parse', 'HEAD']).trim(); };
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  fs.writeFileSync(path.join(seed, 'plan.md'), plan([[1, 'A', '计划', '待做', '']]));
  fs.writeFileSync(path.join(seed, 'shared.txt'), 'one\n');
  save('init');
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  return { bare, seed, save };
}

async function runnerFor(tmp, url, script) {
  const adapters = path.join(tmp, 'adapters');
  fs.mkdirSync(adapters);
  fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: ['-e', script, '{prompt}'] }));
  const runner = new FleetRunner({
    pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false,
    projects: [{ repo: 'org/app', ownMerging: true, url, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }] }],
  }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  await runner.refreshDoctor();
  return runner;
}

const ends = tmp => {
  try { return fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.event === 'run_end'); } catch { return []; }
};

async function rounds(runner, tmp, n, during) {
  for (let want = 1; want <= n; want += 1) {
    runner.cliCooldowns.clear();
    await runner.evaluateRepo('org/app');
    if (during) await during();
    for (let i = 0; i < 800 && (runner.activeRuns.size || ends(tmp).length < want); i += 1) await delay(25);
  }
}

test('a tool that lost its line starts again with the work kept, and gives up only after three rounds', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-going-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
  const { bare } = project(tmp);
  const runner = await runnerFor(tmp, bare, "require('fs').appendFileSync('half.txt','a'); setInterval(()=>{},1000)");
  // What the guard does after ten quiet minutes.
  await rounds(runner, tmp, 3, async () => {
    let run;
    for (let i = 0; i < 400 && !(run = [...runner.activeRuns.values()][0])?.kill; i += 1) await delay(25);
    await delay(300);
    run.guardTripped = { code: 'connection_lost', action: '看网络', detail: '' };
    run.kill();
  });
  assert.deepEqual(ends(tmp).map(e => e.status), ['env_error', 'env_error', 'blocked']);
  const sent = JSON.parse(gitExec(bare, ['show', 'task/1-e1:.worker-envelope.json']));
  assert.match(sent.headline, /^Mock 连不上它自己的服务，试了 3 次$/);
  assert.equal(gitExec(bare, ['show', 'task/1-e1:half.txt']).length, 3, 'each round went on from the one before');
  assert.equal(runner._transientFails.size, 0);
});

test('a tool that goes silent gets one more round, sharing the limit with a lost line', async t => {
  for (const [codes, want] of [
    [['no_progress', 'no_progress'], ['env_error', 'blocked']],
    [['connection_lost', 'no_progress'], ['env_error', 'blocked']],
    [['no_progress', 'connection_lost', 'connection_lost'], ['env_error', 'env_error', 'blocked']],
    [['repeated_error'], ['blocked']],
    [['mass_delete'], ['blocked']],
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-going-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
    const { bare } = project(tmp);
    const runner = await runnerFor(tmp, bare, "require('fs').appendFileSync('half.txt','a'); setInterval(()=>{},1000)");
    let n = 0;
    await rounds(runner, tmp, codes.length, async () => {
      let run;
      for (let i = 0; i < 400 && !(run = [...runner.activeRuns.values()][0])?.kill; i += 1) await delay(25);
      await delay(300);
      run.guardTripped = { code: codes[n], minutes: 25, conclusion: 'stopped', action: 'look', detail: '' };
      n += 1;
      run.kill();
    });
    assert.deepEqual(ends(tmp).map(e => e.status), want, codes.join());
    if (codes[0] === 'no_progress') assert.equal(ends(tmp)[0].error, 'Mock 25 分钟没有动静，接着上次的再做一次');
    if (codes.join() === 'no_progress,no_progress') {
      assert.equal(JSON.parse(gitExec(bare, ['show', 'task/1-e1:.worker-envelope.json'])).headline, 'Mock 25 分钟没有动静，做了 2 次都这样');
      assert.equal(runner.cliCooldowns.size, 0);
    }
  }
});

test('an unchanged old Grok Build command is brought up to date, an edited one is left alone', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-args-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const load = async args => {
    fs.writeFileSync(path.join(tmp, 'cursor.json'), JSON.stringify({ name: 'cursor', binaries: ['cursor-agent'], args, maxConcurrent: 2 }));
    return (await loadAdapters({ customAdaptersDir: tmp })).get('cursor');
  };
  const old = ['-p', '--force', '--trust', '--workspace', '{workdir}', '{prompt}'];
  for (const args of [old, ['-p', '{prompt}']]) {
    const a = await load(args);
    const run = model => a.buildCommand({ bin: 'c', prompt: 'P', workdir: '/w', model }).args;
    assert.deepEqual(run('m1'), ['-p', '--force', '--trust', '--output-format', 'stream-json', '--workspace', '/w', '--model', 'm1', 'P']);
    assert.deepEqual(run(''), ['-p', '--force', '--trust', '--output-format', 'stream-json', '--workspace', '/w', 'P']);
    assert.equal(a.maxConcurrent, 2);
  }
  const edited = [...old.slice(0, -1), '--extra', '{prompt}'];
  assert.deepEqual((await load(edited)).argsTemplate, edited);

  // What cursor-agent 2026.10.14 prints in that form.
  const line = o => JSON.stringify({ ...o, session_id: 'abc-123' });
  const stream = [
    line({ type: 'system', subtype: 'init' }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Connection lost, reconnecting (attempt 1) 运行测试 提问' }] } }),
    line({ type: 'thinking', subtype: 'delta', text: 'Error: Connection lost, reconnecting', timestamp_ms: 1 }),
    line({ type: 'tool_call', subtype: 'started', call_id: 'c', tool_call: { shellToolCall: { args: { command: 'cat a.txt' } } } }),
    line({ type: 'tool_call', subtype: 'completed', call_id: 'c', tool_call: { shellToolCall: { result: { success: { stdout: 'TypeError: x\nRetry attempt 1...' } } } } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } }),
    line({ type: 'result', subtype: 'success', is_error: false, result: '回答', usage: { inputTokens: 7789, outputTokens: 116, cacheReadTokens: 21248, cacheWriteTokens: 0 } }),
  ];
  const a = await load(old);
  const out = a.parseOutput(stream.join('\n'));
  assert.deepEqual([out.summary, out.sessionId], ['回答', 'abc-123']);
  assert.deepEqual(readUsage(stream.join('\n')), { tokens: 7905 });
  const guard = createLoopDetector({ errorDebounceMs: 0, maxRepeatErrors: 2 }, { now: 0 });
  const progress = createProgressTracker({ now: 0 });
  for (const [i, l] of [...stream, ...stream].entries()) guard.onChunk(`${l}\n`, i * 1000);
  assert.equal(guard.check({ now: 12 * MIN }), null);
  assert.equal(guard.getState().repeatCount, 0);
  progress.onChunk(`${stream[0]}\n${stream[1]}\n`);
  assert.equal(progress.snapshot().phase, 'reading');
});

test('conflict markers left in place are not handed in as finished', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-clash-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
  const { bare, seed, save } = project(tmp);
  const runner = await runnerFor(tmp, bare, "console.log('结果：做完了')");
  await runner.evaluateRepo('org/app'); // makes the mirror and the role's folder
  for (let i = 0; i < 800 && (runner.activeRuns.size || !ends(tmp).length); i += 1) await delay(25);
  const mirror = path.join(runner.mirrorsDir, fs.readdirSync(runner.mirrorsDir).find(d => d.endsWith('.git')));
  gitExec(bare, ['update-ref', '-d', 'refs/claims/1']);
  gitExec(bare, ['update-ref', '-d', 'refs/heads/task/1-e1']);
  // The earlier round changed a line that somebody else has changed since.
  fs.writeFileSync(path.join(seed, 'shared.txt'), 'mine\n');
  const sha = save('earlier work');
  gitExec(seed, ['push', '-q', 'origin', `${sha}:refs/heads/kept`]);
  gitExec(seed, ['reset', '-q', '--hard', 'HEAD~1']);
  fs.writeFileSync(path.join(seed, 'shared.txt'), 'theirs\n');
  save('others');
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  gitExec(mirror, ['fetch', '-q', bare, 'refs/heads/kept']);
  rememberSession(runner.dataDir, 'org/app:1', { role: 'dev-1', cli: 'mock', accountId: 'default', sessionId: null, runId: 'run-before', sha });
  fs.rmSync(path.join(tmp, 'data', 'audit.log'));
  await rounds(runner, tmp, 3);
  assert.deepEqual(ends(tmp).map(e => e.status), ['env_error', 'env_error', 'blocked']);
  assert.match(ends(tmp)[0].error, /shared\.txt 里留着冲突标记/);
});
