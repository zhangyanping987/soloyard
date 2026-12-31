// A real run with a stand-in AI: what gets isolated, and how long the task stays ours.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { enqueuePush, gitExec, tryClaim } from '../worker/lib/git-engine.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { removeWhenIdle } from './mock-cli-fixture.mjs';

const PLAN = '| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | A | 计划 | 待做 | 由 dev-1 做 |\n';

async function fleet(t, { config = {}, role = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-iso-'));
  const runners = [];
  removeWhenIdle(t, tmp, runners);
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['init', '-q', '-b', 'dev', seed]);
  fs.writeFileSync(path.join(seed, 'plan.md'), PLAN);
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit', '-qm', 'init']);
  gitExec(seed, ['push', '-q', bare, 'dev']);
  const ai = path.join(tmp, 'ai.mjs');
  fs.writeFileSync(ai, "import fs from 'node:fs'; fs.writeFileSync('made.txt', 'x'); console.log('RAW-OUTPUT-MARK' + ' .'.repeat(500)); console.log('token: ' + 'sk-' + 'abcdefgh12345678'); console.log('做好了 staff' + '@example.invalid');");
  const adapters = path.join(tmp, 'adapters');
  fs.mkdirSync(adapters);
  fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: [ai, '{prompt}'] }));
  const runner = new FleetRunner({
    pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false,
    projects: [{ repo: 'org/app', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock', ...role }] }],
    ...config,
  }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  runners.push(runner);
  await runner.refreshDoctor();
  const refs = () => gitExec(bare, ['for-each-ref', '--format=%(refname)']);
  const settle = async () => { for (let i = 0; i < 400 && runner.activeRuns.size; i++) await new Promise(r => setTimeout(r, 50)); };
  return { tmp, bare, runner, refs, settle };
}

test('isolation that does not work: no task is taken, and the board says why', async t => {
  const { runner, refs } = await fleet(t, { config: { sandboxBackend: 'container' } });
  assert.equal((await runner.evaluateRepo('org/app')).reason, 'sandbox_unavailable');
  assert.doesNotMatch(refs(), /claims/);
  assert.match(runner.getRunnerAlerts().find(a => a.code === 'sandbox_unavailable').action, /容器/);
});

test('the tests of a role run in the same isolation as its AI', { skip: process.platform === 'win32' }, async t => {
  // ~/.local/bin is searched before the system folders, which may hold a real docker.
  const saved = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-home-'));
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  });
  // Stands in for docker: notes the command, then runs what comes after the image name.
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> "${bin}/calls"\nwhile [ "$1" != "my-image" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const { bare, runner, settle } = await fleet(t, {
    config: { sandboxBackend: 'container', containerSandbox: { runtime: 'docker', image: 'my-image' } },
    role: { testCommand: ['node', '-e', '"role-test"'] },
  });
  await runner.evaluateRepo('org/app');
  await settle();
  const calls = fs.readFileSync(path.join(bin, 'calls'), 'utf8');
  assert.match(calls, /my-image .*ai\.mjs/);
  assert.match(calls, /my-image node -e "role-test"/);
  const sent = gitExec(bare, ['show', 'task/1-e1:.worker-envelope.json']);
  assert.equal(JSON.parse(sent).localTestExitCode, 0);
  assert.equal(JSON.parse(sent).logTail, '');
  assert.match(JSON.parse(sent).summary, /做好了/);
  assert.doesNotMatch(gitExec(bare, ['log', '-p', '--all']), /RAW-OUTPUT-MARK|abcdefgh12345678|staff@/);
});

test('the task stays ours while long tests run, and is given up when another run has taken it', async t => {
  const { bare, runner, refs, settle } = await fleet(t, {
    config: { renewIntervalMinutes: 0.005 },
    role: { testCommand: ['node', '-e', 'setTimeout(() => {}, 2500)'] },
  });
  const claims = () => gitExec(bare, ['for-each-ref', '--format=%(objectname)', 'refs/claims/1']).trim();
  await runner.evaluateRepo('org/app');
  const seen = new Set();
  for (let i = 0; i < 200 && runner.activeRuns.size; i++) {
    if (claims()) seen.add(claims());
    await new Promise(r => setTimeout(r, 50));
  }
  await settle();
  assert.ok(seen.size > 1, 'the claim was renewed after the AI had ended');
  assert.match(refs(), /refs\/heads\/task\/1-e1/);

  const other = await fleet(t, {
    config: { renewIntervalMinutes: 0.005 },
    role: { testCommand: ['node', '-e', 'require("fs").writeFileSync("testing", ""); setTimeout(() => {}, 20000)'] },
  });
  await other.runner.evaluateRepo('org/app');
  const flag = path.join(other.runner.workspacesDir, 'org_app-dev-1', 'testing');
  for (let i = 0; i < 300 && !fs.existsSync(flag); i++) await new Promise(r => setTimeout(r, 50));
  const tree = gitExec(other.bare, ['rev-parse', 'refs/claims/1^{tree}']).trim();
  const theirs = gitExec(other.bare, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit-tree', tree, '-m', JSON.stringify({ task: 1, epoch: 2, runId: 'other', role: 'dev-1', pc: 'pc-b', expiresAt: '2099-01-01T00:00:00Z' })]).trim();
  // Our side may renew at this very moment; the last writer has to be the other run.
  gitExec(other.bare, ['update-ref', 'refs/claims/1', theirs]);
  const began = Date.now();
  await other.settle();
  assert.ok(Date.now() - began < 15_000, 'the tests were stopped');
  assert.doesNotMatch(other.refs(), /refs\/heads\/task/);
  assert.equal(gitExec(other.bare, ['rev-parse', 'refs/claims/1']).trim(), theirs, 'the claim of the other run is left alone');
});

test('an older result that is not handed in shows on the board, and its files stay', async t => {
  const { tmp, bare, runner, settle } = await fleet(t);
  const seed = path.join(tmp, 'seed');
  gitExec(seed, ['remote', 'add', 'origin', bare]);
  const sha = gitExec(seed, ['rev-parse', 'HEAD']).trim();
  assert.equal((await tryClaim(seed, 1, { role: 'dev-1', pc: 'pc-b', runId: 'other' })).acquired, true);
  enqueuePush(runner.queueFile, { workspaceDir: seed, branch: 'task/1-e1', sha, repo: 'org/app', task: 1, runId: 'mine' });
  await runner.evaluateRepo('org/app');
  await settle();
  const alert = runner.getRunnerAlerts().find(a => a.code === 'late_delivery_dropped');
  assert.match(alert.conclusion, /#1 .*旧成果没有交/);
  assert.equal(gitExec(seed, ['rev-parse', 'refs/late/mine']).trim(), sha);
});
