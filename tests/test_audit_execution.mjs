import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getTouchedFiles, gitExec, prepareRoleWorkspace, readClaim, releaseClaim, tryClaim } from '../worker/lib/git-engine.mjs';
import { pruneOrphanWorkspaces } from '../worker/lib/maintenance.mjs';
import { isModelFallbackError, normalizeModelId } from '../worker/lib/model-policy.mjs';
import { selectAvailableCli } from '../worker/lib/scheduler.mjs';
import { parseOptions } from '../worker/lib/task-options.mjs';
import { appendPlanTask } from '../worker/lib/tasks-cli.mjs';
import { createMarkdownPlanSource, parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';
import { recheckWorkPaths, runTask } from '../worker/task-executor.mjs';

const add = (plan = '', opts = {}) => appendPlanTask(plan, { title: 'Fixture', assignee: 'dev-1', ...opts }).content;
const source = createMarkdownPlanSource();
const project = { repo: 'org/test', branch: 'dev' };

function setup(t, plan = add()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-execution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const origin = path.join(root, 'origin');
  const mirror = path.join(root, 'mirror.git');
  const ws = path.join(root, 'work', 'dev-1');
  gitExec(root, ['init', '-q', '-b', 'dev', origin]);
  fs.writeFileSync(path.join(origin, 'plan.md'), plan);
  fs.writeFileSync(path.join(origin, '.gitignore'), 'cache/\n');
  const commit = () => {
    gitExec(origin, ['add', '.']);
    gitExec(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'fixture']);
  };
  commit();
  gitExec(root, ['clone', '--bare', '-q', origin, mirror]);
  return { root, origin, mirror, ws, commit };
}

test('task headers keep the model and write scope across review modes and reject broken data', () => {
  for (const reviewMode of ['step', 'concentrated', 'manual', 'manager', 'auto']) {
    const { tasks: [task] } = parseMarkdownPlan(add('', { reviewMode, model: 'm', modelCli: 'test', workPaths: ['src/a'] }));
    assert.deepEqual([task.model, task.modelCli, task.workPaths], ['m', 'test', ['src/a']]);
  }
  for (const id of ['file:/tmp/model', 'https:example.com', 'C:/models/local']) assert.throws(() => normalizeModelId(id));
  assert.equal(normalizeModelId('provider/model:latest'), 'provider/model:latest');
  for (const text of ['[options:[]]', '[review:step]；[options:42]', '[review:concentrated]；[options:']) {
    assert.ok(parseOptions(text).optionError);
  }
});

test('quota preference never overrides disabled, reserved or cooling alternate tools', () => {
  const names = ['alpha', 'beta', 'gamma', 'delta'];
  const adapters = Object.fromEntries(names.map(name => [name, { name, detect() { assert.fail('unexpected detect'); } }]));
  const role = { cli: 'alpha', fallbackClis: names.slice(1), accountId: 'primary-only' };
  const doctorClis = names.map(name => ({ name, status: 'ready', bin: name,
    ...(name === 'gamma' ? { accountSummary: { activeAccountId: 'another', coolingDown: true } } : {}) }));
  const choice = selectAvailableCli({ adapters, role, doctorClis, disabledClis: ['ALPHA'],
    quotaPolicy: { reservedClis: ['BETA'], preferExpiring: true, expiresAt: { gamma: '2099-01-01' } } });
  assert.equal(choice.adapter.name, 'delta');
  assert.equal(isModelFallbackError('model unavailable', { kind: 'need_login' }), false);
});

test('tracked, staged and untracked work is recoverable, and ignored caches survive ordinary reuse', async t => {
  const { mirror, ws } = setup(t);
  const { baseSha } = await prepareRoleWorkspace(mirror, ws, 'task/1-e1');
  fs.mkdirSync(path.join(ws, 'cache'));
  fs.writeFileSync(path.join(ws, 'cache', 'a'), 'cache');
  fs.writeFileSync(path.join(ws, 'draft'), 'local');
  const first = await prepareRoleWorkspace(mirror, ws, 'task/2-e1');
  assert.equal(fs.readFileSync(path.join(first.recoveredPath, 'draft'), 'utf8'), 'local');
  assert.equal(fs.readFileSync(path.join(ws, 'cache', 'a'), 'utf8'), 'cache');
  const before = fs.readFileSync(path.join(ws, 'plan.md'));
  fs.writeFileSync(path.join(ws, 'plan.md'), 'staged');
  gitExec(ws, ['add', 'plan.md']);
  fs.writeFileSync(path.join(ws, 'plan.md'), before);
  assert.deepEqual(getTouchedFiles(ws, baseSha, { strict: true }), ['plan.md']);
  assert.throws(() => getTouchedFiles(ws, 'invalid-base', { strict: true }));
  const next = await prepareRoleWorkspace(mirror, ws, 'task/3-e1');
  assert.equal(gitExec(next.recoveredPath, ['show', ':plan.md']), 'staged');
  assert.equal(gitExec(ws, ['status', '--porcelain']), '');
  assert.equal(pruneOrphanWorkspaces(path.dirname(ws), { activeNames: ['dev-1'], forceDirty: true }).removed, 0);
});

test('a symlink or junction pointing to a valid unrelated repository is never checked out or cleaned', async t => {
  const { mirror, ws, origin } = setup(t);
  fs.mkdirSync(path.dirname(ws));
  fs.writeFileSync(path.join(origin, 'draft'), 'untouched');
  fs.symlinkSync(origin, ws, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await prepareRoleWorkspace(mirror, ws, 'task/1-e1');
  assert.ok(fs.lstatSync(result.recoveredPath).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(origin, 'draft'), 'utf8'), 'untouched');
  assert.equal(gitExec(origin, ['branch', '--show-current']).trim(), 'dev');
});

test('remote recheck enforces sequential policy, notices new overlaps and guards against stale release', async t => {
  const plan = add(add('', { workPaths: ['src'] }), { workPaths: ['test'] });
  const { mirror, origin, commit } = setup(t, plan);
  const [task] = parseMarkdownPlan(plan).tasks;
  const claim = await tryClaim(mirror, 1, { runId: 'a', pc: 'pc-a', role: 'dev-1' });
  await tryClaim(mirror, 2, { runId: 'b', pc: 'pc-b', role: 'dev-2' });
  const check = (mode, candidate = task) => recheckWorkPaths(mirror, project, source, candidate, 'a', mode);
  assert.equal(await check(), null);
  assert.equal((await check('sequential')).reason, 'sequential');
  fs.writeFileSync(path.join(origin, 'plan.md'), add(add('', { workPaths: ['src'] }), { workPaths: ['src/a'] }));
  commit();
  assert.equal((await check()).reason, 'path_conflict');
  // Merged by somebody between the look at the list and the claim: doing it once more would only cost quota.
  fs.writeFileSync(path.join(origin, 'plan.md'), plan.replace('| 待做 |', '| 已做 |'));
  commit();
  assert.equal((await check()).reason, 'plan_changed');
  fs.writeFileSync(path.join(origin, 'plan.md'), add(add(), { workPaths: ['src/a'] }));
  commit();
  assert.equal((await check()).reason, 'plan_changed');
  assert.equal((await check('auto_parallel', parseMarkdownPlan(add()).tasks[0])).reason, 'sequential');
  await releaseClaim(mirror, 1, { expectedSha: claim.sha });
  const next = await tryClaim(mirror, 1, { runId: 'next', pc: 'pc-b', role: 'dev-2' });
  await assert.rejects(releaseClaim(mirror, 1, { expectedSha: claim.sha }));
  assert.equal((await readClaim(mirror, 1)).sha, next.sha);
});

async function execute(t, { edit = false, preempt = false, failBackup = false } = {}) {
  const plan = add('', { model: 'first', modelCli: 'mock', reviewMode: 'step' });
  const { root, mirror, origin } = setup(t, plan);
  const calls = [], audit = [];
  const adapter = {
    name: 'mock', supportsModel: true, pinsSessionId: true,
    buildCommand({ model, sessionId }) {
      calls.push({ model, sessionId });
      const code = model === 'first' || failBackup ? 1 : 0;
      return { cmd: process.execPath, args: ['-e', `
        if (process.env.HOME !== ${JSON.stringify(root)}) process.exit(99);
        ${edit ? "require('node:fs').writeFileSync('draft.txt', 'preserve me');" : ''}
        ${preempt ? `require('node:child_process').execFileSync('git', ['-C', ${JSON.stringify(origin)}, 'update-ref', 'refs/claims/1', 'dev']);` : ''}
        console.error(${code} ? 'model unavailable' : 'done');
        process.exit(${code});
      `] };
    },
    classifyError(output, code) {
      assert.notEqual(code, 99, output);
      return code ? { kind: 'quota_exceeded', cooldownMs: 1000 } : { kind: 'ok' };
    },
    parseOutput() { return { summary: 'mock' }; },
  };
  const runner = {
    config: { pc: 'local', useBwrap: false, modelProfiles: { mock: { fallbackModels: ['second', 'third'] } } },
    baseDir: root, dataDir: root, workspacesDir: path.join(root, 'work'), runtimeDir: path.join(root, 'runs'),
    activeRuns: new Map(), tasksCache: [], _transientFails: new Map(), _dispatchErrors: new Map(), _dispatchRetries: new Map(),
    _writeAudit: e => audit.push(e), _emit() {}, _watchMerge() {}, _readMemory() {}, _coolDown() {},
    accountManager: {
      resolveAccount(name, { preferredAccountId }) {
        assert.equal(name, 'mock');
        assert.equal(preferredAccountId, null);
        return { id: 'default', cliHome: root };
      },
      recordRunUsage() {},
    },
  };
  const role = { id: 'dev-1', cli: 'primary', accountId: 'private', cliHome: path.join(root, 'private') };
  const status = await runTask(runner, project, role, parseMarkdownPlan(plan).tasks[0], mirror, source,
    { adapter, bin: process.execPath }, { runId: 'test' });
  return { calls, status, audit, mirror, origin, root };
}

test('runtime fallback switches models and sessions once, even if the backup fails too', async t => {
  for (const failBackup of [false, true]) {
    const { calls, audit, status } = await execute(t, { failBackup });
    assert.deepEqual(calls.map(c => c.model), ['first', 'second']);
    assert.notEqual(calls[0].sessionId, calls[1].sessionId);
    assert.equal(audit.filter(e => e.event === 'model_fallback').length, 1);
    assert.equal(status, failBackup ? 'env_error' : 'done');
  }
});

test('runtime fallback never replays partial work or clears a replacement claim', async t => {
  const edited = await execute(t, { edit: true });
  assert.equal(edited.calls.length, 1);
  assert.equal(edited.status, 'env_error');
  assert.equal(gitExec(edited.mirror, ['show', 'task/1-e1:draft.txt']), 'preserve me');
  const replaced = await execute(t, { preempt: true, edit: true });
  assert.equal(replaced.calls.length, 1);
  assert.equal(gitExec(replaced.origin, ['rev-parse', 'refs/claims/1']), gitExec(replaced.origin, ['rev-parse', 'dev']));
});
