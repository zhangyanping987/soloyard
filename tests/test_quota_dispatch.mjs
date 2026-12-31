import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeWhenIdle, waitForRuns, writeMockCli } from './mock-cli-fixture.mjs';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { createSimpleAdapter } from '../worker/adapters/base.mjs';
import { readCodexAccountFingerprint } from '../worker/lib/codex-probe.mjs';
import {
  computeTaskDigest,
  isConfirmedCodexQuotaFailure,
  reconcileParkedClaim,
  scanProtectedQuotaWaits,
} from '../worker/lib/quota-dispatch.mjs';
import {
  gitExec,
  listActiveClaims,
  parkQuotaClaim,
  readClaim,
  tryClaim,
} from '../worker/lib/git-engine.mjs';
import { runMaintenance } from '../worker/lib/maintenance.mjs';
import { protectedQuotaWaits, quotaWaitFile } from '../worker/lib/quota-wait.mjs';
import { appendPlanTask } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createMarkdownPlanSource } from '../worker/sources/markdown-plan.mjs';
import { runTask } from '../worker/task-executor.mjs';

const THREAD_1 = '11111111-2222-4333-8444-555555555555';
const THREAD_2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const POLICY = JSON.parse(fs.readFileSync(new URL('../templates/policy.json', import.meta.url), 'utf8'));

// Local mock Codex CLI supporting BOTH `app-server` JSON-RPC and `exec --json` / `exec ... resume <uuid> -- <prompt>`.
const MOCK_CODEX_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const stateFile = process.env.MOCK_CODEX_STATE;
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const logEvent = entry => {
  const s = readState();
  fs.appendFileSync(s.logFile, JSON.stringify(entry) + '\\n');
};

if (args[0] === 'app-server') {
  let accountReads = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    const s = readState();
    logEvent({ kind: 'rpc', method });
    if (method === 'initialize') {
      console.log(JSON.stringify({ id, result: { userAgent: 'mock-codex' } }));
    } else if (method === 'initialized') {
      continue;
    } else if (method === 'config/read') {
      console.log(JSON.stringify({ id, result: { config: { model_provider: null } } }));
    } else if (method === 'account/read') {
      accountReads++;
      const wsId = s.rpcMode === 'identity_changed' ? 'other-workspace' : (s.workspaceId || 'ws-alpha');
      const userId = s.rpcMode === 'user_changed' ? 'other-user' : (s.userId || 'user-alpha');
      console.log(JSON.stringify({
        id,
        result: {
          account: { type: 'chatgpt', email: 'mock@example.invalid' },
          userId,
          workspaceRouting: { chatgptAccountId: wsId, backendOrigin: 'https://example.invalid' },
        },
      }));
    } else if (method === 'account/rateLimits/read') {
      if (s.rpcMode === 'rpc_error') {
        console.log(JSON.stringify({ id, error: { code: -1, message: 'backend down' } }));
        continue;
      }
      if (s.rpcMode === 'disconnect') process.exit(1);
      const nowSec = Math.floor(Date.now() / 1000);
      const primaryReset = s.primaryResetSec ?? (nowSec + 3600);
      const secondaryReset = s.secondaryResetSec ?? (nowSec + 86400);
      const primaryUsed = s.rpcMode === 'only_one_window' ? 10 : (s.primaryUsed ?? 10);
      const secondaryUsed = s.rpcMode === 'only_one_window' ? 100 : (s.secondaryUsed ?? 20);
      const primary = { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: primaryReset };
      const secondary = { usedPercent: secondaryUsed, windowDurationMins: 10080, resetsAt: secondaryReset };
      const bucket = {
        limitId: 'codex',
        primary,
        secondary,
        rateLimitReachedType: s.rateLimitReachedType ?? null,
      };
      const result = { rateLimits: bucket };
      if (s.rpcMode === 'unknown_bucket') {
        result.rateLimitsByLimitId = {
          codex: bucket,
          mystery_bucket: { ...bucket, limitId: 'mystery_bucket' },
        };
      }
      console.log(JSON.stringify({ id, result }));
    }
  }
  process.exit(0);
}

// exec mode
const s = readState();
const isResume = args.includes('resume');
if (args.includes('--last')) {
  logEvent({ kind: 'forbidden_last', args });
  process.exit(98);
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : '';
const resumeIdx = args.indexOf('resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
logEvent({ kind: 'exec', isResume, model, resumeId, args, cwd: process.cwd() });

const mode = s.execQueue?.length ? s.execQueue.shift() : (s.execMode || 'quota_with_edits');
if (s.execQueue) fs.writeFileSync(stateFile, JSON.stringify(s));

if (mode === 'model_unavailable_then_quota') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: '${THREAD_1}' }));
  console.error('model not found: ' + model);
  process.exit(1);
}
if (mode === 'timeout') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: '${THREAD_1}' }));
  setTimeout(() => process.exit(0), 10000);
} else if (mode === 'quota_with_edits') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: s.threadId || '${THREAD_1}' }));
  fs.writeFileSync('tracked.txt', 'staged-content');
  execFileSync('git', ['add', 'tracked.txt']);
  fs.writeFileSync('tracked.txt', 'unstaged-content');
  fs.writeFileSync('untracked.txt', 'new-file-content');
  console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'You hit your usage limit' } }));
  process.exit(1);
} else if (mode === 'quota_repeat') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: resumeId || '${THREAD_1}' }));
  fs.writeFileSync('round2.txt', 'keep-round2');
  console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' } }));
  process.exit(1);
} else if (mode === 'session_deleted') {
  console.log(JSON.stringify({ type: 'error', message: 'No rollout found for thread id ' + resumeId }));
  process.exit(1);
} else if (mode === 'bare_quota_word') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: '${THREAD_1}' }));
  console.error('failed parsing quota.config.json in project');
  process.exit(1);
} else if (mode === 'resume_success') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: resumeId || '${THREAD_1}' }));
  fs.writeFileSync('finished.txt', 'completed-after-resume');
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Completed task cleanly after resuming session.' } }));
  process.exit(0);
} else if (mode === 'parallel_ok') {
  fs.writeFileSync('parallel.txt', 'done-in-parallel');
  console.log('Parallel role completed cleanly.');
  process.exit(0);
} else {
  console.error('Unknown mock mode: ' + mode);
  process.exit(2);
}
`;

function createMockCodex(root, initialState) {
  const script = path.join(root, 'mock-codex.mjs');
  const stateFile = path.join(root, 'mock-state.json');
  const logFile = path.join(root, 'mock-events.jsonl');
  fs.writeFileSync(script, MOCK_CODEX_SCRIPT);
  const bin = writeMockCli(script);
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(stateFile, JSON.stringify({ ...initialState, logFile }));
  const setState = patch => {
    const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }));
  };
  const readEvents = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { bin, script, stateFile, logFile, setState, readEvents };
}

function makeCodexAdapter(bin) {
  const base = createSimpleAdapter({
    name: 'codex',
    displayName: 'OpenAI Codex CLI',
    binaries: [bin],
    lazyAuth: true,
    buildArgs: ({ prompt, model }) => [
      'exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write',
      ...(model && model !== 'default' ? ['--model', model] : []),
      prompt,
    ],
  });
  return {
    ...base,
    detect: () => ({ installed: true, bin, version: 'mock-0.179' }),
  };
}

function makeOtherAdapter(bin) {
  const base = createSimpleAdapter({
    name: 'gemini',
    displayName: 'Gemini CLI',
    binaries: [bin],
    lazyAuth: true,
    buildArgs: ({ prompt }) => [prompt],
  });
  return {
    ...base,
    detect: () => ({ installed: true, bin, version: 'mock-gemini' }),
  };
}

async function setupFleet(t, { planText = null, resumeCodex = true, roles = null, testCommand = null, extraConfig = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-quota-dispatch-'));
  const runners = [];
  removeWhenIdle(t, root, runners);

  const origin = path.join(root, 'origin');
  const bare = path.join(root, 'remote.git');
  gitExec(root, ['init', '-q', '-b', 'dev', origin]);
  const defaultPlan = planText ?? appendPlanTask('', { title: 'Implement quota feature', assignee: 'dev-1' }).content;
  fs.writeFileSync(path.join(origin, 'plan.md'), defaultPlan);
  fs.writeFileSync(path.join(origin, 'tracked.txt'), 'base-content');
  fs.writeFileSync(path.join(origin, 'check.mjs'), 'process.exit(0);\n');
  const commitOrigin = (msg = 'init') => {
    gitExec(origin, ['add', '.']);
    gitExec(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', msg]);
    gitExec(origin, ['push', '-q', bare, 'dev']);
  };
  gitExec(origin, ['add', '.']);
  gitExec(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'init']);
  gitExec(root, ['clone', '--bare', '-q', origin, bare]);

  const mock = createMockCodex(root, { execMode: 'quota_with_edits', rpcMode: 'ok' });
  const prevStateEnv = process.env.MOCK_CODEX_STATE;
  const prevKeyEnv = process.env.OPENAI_API_KEY;
  const prevBaseEnv = process.env.OPENAI_BASE_URL;
  process.env.MOCK_CODEX_STATE = mock.stateFile;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  t.after(() => {
    if (prevStateEnv === undefined) delete process.env.MOCK_CODEX_STATE; else process.env.MOCK_CODEX_STATE = prevStateEnv;
    if (prevKeyEnv === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKeyEnv;
    if (prevBaseEnv === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prevBaseEnv;
  });

  const projectRoles = roles ?? [{
    id: 'dev-1',
    cli: 'codex',
    model: 'gpt-5-codex',
    ...(testCommand ? { testCommand } : {}),
  }];
  const project = { repo: 'org/demo', url: bare, ownMerging: true, branch: 'dev', roles: projectRoles };
  const codexAdapter = makeCodexAdapter(mock.bin);
  const geminiAdapter = makeOtherAdapter(mock.bin);

  const makeRunner = (pc, dirName, cfgOverride = {}) => {
    const dataDir = path.join(root, dirName);
    const config = {
      pc,
      dataDir,
      useBwrap: false,
      minFreeDiskGb: 0,
      slots: { total: 3 },
      capabilities: ['code'],
      projects: [project],
      modelProfiles: { codex: { models: ['gpt-5-codex', 'o4-mini'], defaultModel: 'gpt-5-codex', fallbackModels: ['o4-mini'] } },
      quotaPolicy: { resumeCodex, recheckIntervalMs: 1, ...extraConfig.quotaPolicy },
      ...extraConfig,
      ...cfgOverride,
    };
    if (cfgOverride.quotaPolicy) config.quotaPolicy = { resumeCodex, recheckIntervalMs: 1, ...cfgOverride.quotaPolicy };
    const runner = new FleetRunner(config, { baseDir: root });
    runners.push(runner);
    runner.adapters = new Map([['codex', codexAdapter], ['gemini', geminiAdapter]]);
    runner.doctorReport = {
      ok: true,
      capabilities: ['code'],
      clis: [
        { name: 'codex', status: 'ready', bin: mock.bin, installed: true },
        { name: 'gemini', status: 'ready', bin: mock.bin, installed: true },
      ],
      alerts: [],
      environment: { freeDiskGb: 100 },
    };
    return runner;
  };

  const runnerA = makeRunner('pc-a', 'data-a');
  const runnerB = makeRunner('pc-b', 'data-b');
  const source = createMarkdownPlanSource();
  return { root, origin, bare, project, mock, runnerA, runnerB, makeRunner, codexAdapter, geminiAdapter, source, commitOrigin };
}

function getAuditEvents(runner) {
  const file = path.join(runner.dataDir, 'audit.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

test('strict quota detector rejects bare quota substring and accepts Codex structured errors', () => {
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, stderr: 'failed parsing quota.config.json' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, stdout: JSON.stringify({ type: 'item.completed', item: { text: 'quota exceeded' } }) }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 0, stderr: 'rate limit exceeded' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, timedOut: true, stderr: 'rate limit exceeded' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, preempted: true, stderr: 'rate limit exceeded' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, guardTripped: true, stderr: 'rate limit exceeded' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, hasQuestion: true, stderr: 'rate limit exceeded' }), false);
  assert.equal(isConfirmedCodexQuotaFailure({
    code: 1,
    stdout: JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'hit limit' } }),
  }), true);
  assert.equal(isConfirmedCodexQuotaFailure({ code: 1, stderr: 'Your quota has been exhausted' }), true);
});

test('row 1: quota exhaustion waits only after close, preserves staged/unstaged/untracked, blocks pc-b and leaks nothing', async t => {
  const { runnerA, runnerB, project, mock, bare, source, codexAdapter } = await setupFleet(t);
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });

  const inspectedA = await runnerA.inspectRepo(project);
  const task = inspectedA.parsed.tasks[0];
  const status = await runTask(runnerA, project, project.roles[0], task, inspectedA.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'run-first' });
  assert.equal(status, 'quota_wait');

  // Remote claim is parked in quota_wait; pc-b cannot acquire it.
  const claim = await readClaim(inspectedA.mirrorPath, 1);
  assert.equal(claim.claim.status, 'quota_wait');
  assert.equal(claim.claim.runId, 'run-first');
  const claimB = await tryClaim((await runnerB.inspectRepo(project)).mirrorPath, 1, { pc: 'pc-b', role: 'dev-1', runId: 'run-b' });
  assert.equal(claimB.acquired, false);
  assert.equal(claimB.reason, 'active_lease');

  // No premature task branch pushed.
  assert.equal(gitExec(bare, ['branch', '--list', 'task/*']).trim(), '');

  // Staged, unstaged, and untracked files are preserved verbatim.
  const ws = path.join(runnerA.workspacesDir, 'org_demo-dev-1');
  assert.equal(gitExec(ws, ['show', ':tracked.txt']), 'staged-content');
  assert.equal(fs.readFileSync(path.join(ws, 'tracked.txt'), 'utf8'), 'unstaged-content');
  assert.equal(fs.readFileSync(path.join(ws, 'untracked.txt'), 'utf8'), 'new-file-content');

  // Wait record has confirmed exit evidence; UI/audit/Git never leak thread UUID or workspaceId.
  const waits = protectedQuotaWaits(runnerA.dataDir);
  assert.equal(waits.length, 1);
  assert.equal(waits[0].context.exit.confirmed, true);
  assert.equal(Number.isSafeInteger(waits[0].context.exit.closedAtMs), true);
  assert.equal(waits[0].context.exit.closedAtMs >= waits[0].failedAtMs, true);

  await runnerA.evaluateRepo(null);
  const snapText = JSON.stringify(runnerA.getSnapshot());
  const auditText = JSON.stringify(getAuditEvents(runnerA));
  const claimText = JSON.stringify(claim.claim);
  for (const text of [snapText, auditText, claimText]) {
    assert.doesNotMatch(text, new RegExp(THREAD_1, 'i'));
    assert.doesNotMatch(text, /ws-alpha|user-alpha|mock@example\.invalid/);
  }
  const snapTask = runnerA.getSnapshot().tasks.find(x => x.id === 1);
  assert.equal(snapTask.phase, 'quota_wait');
  assert.notEqual(snapTask.phase, 'merging');
});

test('row 2: unconfirmed exit, rpc failure, stale/partial/unknown bucket and identity change never resume', async t => {
  const { runnerA, project, mock, source, codexAdapter } = await setupFleet(t);
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-neg-1' }), 'quota_wait');

  const pastSec = Math.floor(Date.now() / 1000) - 300;
  for (const patch of [
    { rpcMode: 'rpc_error', primaryResetSec: pastSec },
    { rpcMode: 'disconnect', primaryResetSec: pastSec },
    { rpcMode: 'only_one_window' },
    { rpcMode: 'unknown_bucket' },
    { rpcMode: 'identity_changed' },
    { rpcMode: 'user_changed' },
    { rpcMode: 'ok', primaryUsed: 100, primaryResetSec: pastSec },
  ]) {
    mock.setState(patch);
    const wait = protectedQuotaWaits(runnerA.dataDir)[0];
    const res = await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
      { adapter: codexAdapter, bin: mock.bin }, { runId: `check-${Math.random().toString(16).slice(2, 8)}`, quotaWait: wait });
    assert.equal(res, 'quota_wait_skip', JSON.stringify(patch));
  }
  // Zero resume exec processes were launched.
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);
});

test('row 3 & 6: restart, cross-day UTC, concurrent triggers & pc-b race produce exactly one resume with real testCommand and merge gate pass', async t => {
  const { runnerA, runnerB, makeRunner, project, mock, bare, source, codexAdapter } = await setupFleet(t, {
    testCommand: [process.execPath, 'check.mjs'],
  });
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-orig' }), 'quota_wait');

  // Simulate process restart with a brand new FleetRunner instance on pc-a.
  const runnerA2 = makeRunner('pc-a', 'data-a');
  const nowSec = Math.floor(Date.now() / 1000);
  // Early/late cross-day recovery: positive reading with future reset.
  mock.setState({ execMode: 'resume_success', rpcMode: 'ok', primaryUsed: 5, secondaryUsed: 15, primaryResetSec: nowSec + 1800, secondaryResetSec: nowSec + 2 * 86400 });

  // Concurrent evaluation on pc-a (two triggers) and pc-b.
  await Promise.all([
    runnerA2.evaluateRepo(null),
    runnerA2.evaluateRepo(null),
    runnerB.evaluateRepo(null),
  ]);
  await waitForRuns(runnerA2);
  await waitForRuns(runnerB);

  const resumes = mock.readEvents().filter(e => e.kind === 'exec' && e.isResume);
  assert.equal(resumes.length, 1, 'exactly one resumed exec must run');
  assert.equal(resumes[0].resumeId, THREAD_1);
  assert.equal(mock.readEvents().some(e => e.kind === 'forbidden_last'), false);

  // Branch task/1-e2 was pushed with epoch 2 and passes merge-gate.
  const envelopeText = gitExec(bare, ['show', 'task/1-e2:.worker-envelope.json']);
  const envelope = JSON.parse(envelopeText);
  assert.equal(envelope.epoch, 2);
  assert.equal(envelope.status, 'done');
  assert.equal(envelope.localTestExitCode, 0);
  const claim = await readClaim(inspected.mirrorPath, 1);
  const gate = evaluateMergeGate({
    envelope,
    policy: POLICY,
    currentClaimEpoch: claim.claim.epoch,
    currentClaim: claim.claim,
    branchName: 'task/1-e2',
    changes: [{ status: 'A', path: 'finished.txt' }, { status: 'A', path: '.worker-envelope.json' }],
  });
  assert.equal(gate.ok, true);
  // Original wait marker is finished after successful handover push.
  assert.equal(protectedQuotaWaits(runnerA2.dataDir).length, 0);
});

test('row 4: paused, switch off, access_blocked, workspace replaced, cleanProjectFiles, intervene and corrupt record all protect work', async t => {
  const { runnerA, project, mock, origin, commitOrigin, source, codexAdapter } = await setupFleet(t);
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-prot' }), 'quota_wait');

  // Switch off still protects workspace from normal tasks, intervene, cleanProjectFiles and maintenance.
  runnerA.config.quotaPolicy.resumeCodex = false;
  const evalOff = await runnerA.evaluateRepo(null);
  assert.equal(evalOff.decisions.some(d => d.reason === 'quota_wait_protected'), true, JSON.stringify(evalOff));
  await assert.rejects(() => runnerA.interveneTask({ repo: project.repo, taskId: 1, roleId: 'dev-1', cli: 'codex' }), /等待额度恢复/);
  const cleaned = runnerA.cleanProjectFiles(project.repo, ['dev-1']);
  assert.equal(cleaned.freedMb, 0);
  assert.match(cleaned.note, /等待额度恢复/);
  const scan = scanProtectedQuotaWaits(runnerA.dataDir);
  const maint = await runMaintenance({
    dataDir: runnerA.dataDir,
    activeRunIds: scan.protectedRunIds,
    activeWorkspaceNames: [],
    runningWorkspaceNames: scan.protectedWorkspaceNames,
    forceDirtyWorkspaces: true,
  });
  assert.equal(maint.workspaces.removed, 0);

  // Re-enable switch, but pause or access_blocked must block resume.
  runnerA.config.quotaPolicy.resumeCodex = true;
  runnerA.setPaused(true);
  await runnerA.evaluateRepo(null);
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);
  runnerA.setPaused(false);

  runnerA._coolDown('codex', { kind: 'access_blocked', cooldownMs: 86400_000, conclusion: 'blocked', action: 'check' });
  await runnerA.evaluateRepo(null);
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);
  assert.equal(runnerA.cliCooldownReasons.get('codex').blocked, true, 'access_blocked must never be cleared');
  runnerA._liftQuotaCooldown('codex', 'default');
  assert.equal(runnerA.cliCooldownReasons.get('codex').blocked, true, '_liftQuotaCooldown must never clear access_blocked');
  runnerA._liftCoolDown('codex');

  // Cancelled task escalates to manual without touching files.
  fs.writeFileSync(path.join(origin, 'plan.md'), appendPlanTask('', { title: 'Implement quota feature', assignee: 'dev-1' }).content.replace('待做', '放弃'));
  commitOrigin('cancel task');
  const wait = protectedQuotaWaits(runnerA.dataDir)[0];
  const cancelRes = await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-cancel', quotaWait: wait });
  assert.equal(cancelRes, 'quota_wait_skip');
  assert.equal(scanProtectedQuotaWaits(runnerA.dataDir).waits[0].state.state, 'manual');

  // Corrupted record triggers quota_wait_corrupt alert.
  fs.writeFileSync(path.join(runnerA.dataDir, 'quota-waits', `${'f'.repeat(64)}.json`), '{broken');
  assert.equal(runnerA.getRunnerAlerts().some(a => a.code === 'quota_wait_corrupt'), true);
});

test('row 5: post-reservation CAS failure keeps .reserved and escalates to manual; offline park retries safely', async t => {
  const { runnerA, project, mock, source, codexAdapter } = await setupFleet(t);
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-crash' }), 'quota_wait');

  // Simulate post-reservation crash: .reserved marker already exists on disk.
  const wait = protectedQuotaWaits(runnerA.dataDir)[0];
  fs.writeFileSync(quotaWaitFile(runnerA.dataDir, wait, 'reserved'), JSON.stringify({ runId: 'crashed-run', at: Date.now() }));
  assert.equal(scanProtectedQuotaWaits(runnerA.dataDir).waits[0].reserved, true);
  await runnerA.evaluateRepo(null);
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);
  assert.equal(runnerA.getRunnerAlerts().some(a => a.code === 'quota_wait_manual'), true);

  // Safe conditional release verifies expectedSha and finishes local wait only after remote release.
  const claim = await readClaim(inspected.mirrorPath, 1);
  await assert.rejects(() => runnerA.releaseTaskClaim({ repo: project.repo, task: 1, expectedSha: '0'.repeat(40) }), /已变化/);
  assert.equal(protectedQuotaWaits(runnerA.dataDir).length, 1);
  await runnerA.releaseTaskClaim({ repo: project.repo, task: 1, expectedSha: claim.sha });
  assert.equal((await readClaim(inspected.mirrorPath, 1)).exists, false);
  assert.equal(protectedQuotaWaits(runnerA.dataDir).length, 0);

  // Offline park reconciliation: claim still running with matching SHA retries parkQuotaClaim cleanly.
  const run2 = { repo: project.repo, task: 1, pc: 'pc-a', role: 'dev-1', cli: 'codex', model: 'gpt-5-codex', accountId: 'default', runId: 'r-park-retry', workspaceDir: path.join(runnerA.workspacesDir, 'org_demo-dev-1') };
  const c2 = await tryClaim(inspected.mirrorPath, 1, { pc: 'pc-a', role: 'dev-1', runId: 'r-park-retry' });
  const rec = await reconcileParkedClaim({
    dataDir: runnerA.dataDir,
    mirrorPath: inspected.mirrorPath,
    wait: { ...run2, context: { claimSha: c2.sha } },
  });
  assert.equal(rec.ok, true);
  assert.equal((await readClaim(inspected.mirrorPath, 1)).claim.status, 'quota_wait');
});

test('row 6: second quota hit keeps files and caps repeats; deleted session does not open a fresh session', async t => {
  const { runnerA, project, mock, source, codexAdapter } = await setupFleet(t, {
    extraConfig: { quotaPolicy: { resumeCodex: true, maxResumeAttempts: 2, recheckIntervalMs: 1 } },
  });
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-rep-0' }), 'quota_wait');

  // Second quota hit on resume records new wait BEFORE finishing old wait and preserves round2.txt.
  mock.setState({ execMode: 'quota_repeat', rpcMode: 'ok', primaryUsed: 10, secondaryUsed: 10 });
  const wait0 = protectedQuotaWaits(runnerA.dataDir)[0];
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-rep-1', quotaWait: wait0 }), 'quota_wait');
  const wait1 = protectedQuotaWaits(runnerA.dataDir)[0];
  assert.equal(wait1.runId, 'r-rep-1');
  assert.equal(wait1.context.resumeAttempt, 1);
  assert.equal(fs.readFileSync(path.join(runnerA.workspacesDir, 'org_demo-dev-1', 'round2.txt'), 'utf8'), 'keep-round2');

  // Third quota hit reaches maxResumeAttempts=2 -> manual wait.
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-rep-2', quotaWait: wait1 }), 'quota_wait');
  const wait2 = protectedQuotaWaits(runnerA.dataDir)[0];
  assert.equal(wait2.manual, true);
  assert.equal(wait2.context.reason, 'max_attempts_reached');

  // Deleted session test on a fresh wait: never falls back to lostSession retry.
  const { runnerA: rDel, project: pDel, mock: mDel, source: sDel, codexAdapter: aDel } = await setupFleet(t);
  mDel.setState({ execMode: 'quota_with_edits', threadId: THREAD_2 });
  const inspDel = await rDel.inspectRepo(pDel);
  assert.equal(await runTask(rDel, pDel, pDel.roles[0], inspDel.parsed.tasks[0], inspDel.mirrorPath, sDel,
    { adapter: aDel, bin: mDel.bin }, { runId: 'r-del-0' }), 'quota_wait');
  mDel.setState({ execMode: 'session_deleted', rpcMode: 'ok', primaryUsed: 10, secondaryUsed: 10 });
  const waitDel = protectedQuotaWaits(rDel.dataDir)[0];
  const delStatus = await runTask(rDel, pDel, pDel.roles[0], inspDel.parsed.tasks[0], inspDel.mirrorPath, sDel,
    { adapter: aDel, bin: mDel.bin }, { runId: 'r-del-1', quotaWait: waitDel });
  assert.equal(delStatus, 'blocked', 'deleted session must block instead of silently opening a new session');
  assert.equal(mDel.readEvents().filter(e => e.kind === 'exec' && !e.isResume).length, 1, 'only the original exec should have run without --resume');
});

test('row 7: switch off preserves fallback behavior; unrelated role runs in parallel while dev-1 waits', async t => {
  const plan = appendPlanTask(
    appendPlanTask('', { title: 'Task for dev-1', assignee: 'dev-1', workPaths: ['dir-a'] }).content,
    { title: 'Task for dev-2', assignee: 'dev-2', workPaths: ['dir-b'] }
  ).content;
  const roles = [
    { id: 'dev-1', cli: 'codex', model: 'gpt-5-codex' },
    { id: 'dev-2', cli: 'gemini' },
  ];
  const { runnerA, project, mock, source, codexAdapter } = await setupFleet(t, { planText: plan, roles });
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  const task1 = inspected.parsed.tasks.find(x => x.id === 1);
  assert.equal(await runTask(runnerA, project, roles[0], task1, inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-par-1' }), 'quota_wait');

  // While dev-1 is protected in quota_wait, dev-2 (unrelated workspace) runs in parallel.
  mock.setState({ execMode: 'parallel_ok', rpcMode: 'ok', primaryUsed: 100 });
  const ev = await runnerA.evaluateRepo(null);
  assert.equal(ev.decisions.some(d => d.role === 'dev-1' && (d.reason === 'quota_wait_protected' || d.action === 'quota_resume')), true, JSON.stringify(ev));
  assert.equal(ev.decisions.some(d => d.role === 'dev-2' && d.action === 'dispatch'), true, JSON.stringify(ev));
  await waitForRuns(runnerA);
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0, 'exhausted quota must not launch a resume exec');

  // With resumeCodex OFF, model_unavailable_then_quota runs backup model fallback as before.
  const off = await setupFleet(t, { resumeCodex: false });
  off.mock.setState({ execMode: 'model_unavailable_then_quota' });
  const offInsp = await off.runnerA.inspectRepo(off.project);
  const offStatus = await runTask(off.runnerA, off.project, off.project.roles[0], offInsp.parsed.tasks[0], offInsp.mirrorPath, off.source,
    { adapter: off.codexAdapter, bin: off.mock.bin }, { runId: 'r-off' });
  assert.equal(offStatus, 'blocked');
  const offExecs = off.mock.readEvents().filter(e => e.kind === 'exec');
  assert.deepEqual(offExecs.map(e => e.model), ['gpt-5-codex', 'o4-mini']);
  assert.equal(protectedQuotaWaits(off.runnerA.dataDir).length, 0);
});

test('workspace directory replacement (inode change) refuses resume and escalates to manual', async t => {
  const { runnerA, project, mock, source, codexAdapter } = await setupFleet(t);
  mock.setState({ execMode: 'quota_with_edits', threadId: THREAD_1 });
  const inspected = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-inode' }), 'quota_wait');

  // Replace workspace directory with a copy (different inode).
  const ws = path.join(runnerA.workspacesDir, 'org_demo-dev-1');
  const backup = path.join(runnerA.workspacesDir, 'org_demo-dev-1.bak');
  fs.cpSync(ws, backup, { recursive: true });
  fs.rmSync(ws, { recursive: true, force: true });
  fs.renameSync(backup, ws);

  const wait = protectedQuotaWaits(runnerA.dataDir)[0];
  const res = await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-inode-check', quotaWait: wait });
  assert.equal(res, 'quota_wait_skip');
  assert.equal(scanProtectedQuotaWaits(runnerA.dataDir).waits[0].state.reason, 'workspace_changed');
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);
});

test('resume timeout must preserve manual wait, park claim, keep files and never trigger a fresh launch', async t => {
  const { runnerA, runnerB, project, mock, source, codexAdapter, makeRunner } = await setupFleet(t);
  const inspected = await runnerA.inspectRepo(project);
  const call = opts => runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, opts);
  assert.equal(await call({ runId: 'old' }), 'quota_wait');

  mock.setState({ execMode: 'timeout', rpcMode: 'ok', primaryUsed: 4, secondaryUsed: 5 });
  runnerA.config.maxRunMinutes = 0.005;
  const status = await call({ runId: 'timed', quotaWait: protectedQuotaWaits(runnerA.dataDir)[0] });
  assert.equal(status, 'quota_wait');

  const waits = protectedQuotaWaits(runnerA.dataDir);
  assert.equal(waits.length, 1);
  assert.equal(waits[0].manual, true);
  assert.equal(waits[0].context.reason, 'resume_timeout');
  assert.equal(waits[0].context.exit.confirmed, false);
  const claim = await readClaim(inspected.mirrorPath, 1);
  assert.equal(claim.claim.status, 'quota_wait');
  assert.equal(claim.claim.runId, 'timed');

  const ws = path.join(runnerA.workspacesDir, 'org_demo-dev-1');
  assert.equal(gitExec(ws, ['show', ':tracked.txt']), 'staged-content');
  assert.equal(fs.readFileSync(path.join(ws, 'tracked.txt'), 'utf8'), 'unstaged-content');
  assert.equal(fs.readFileSync(path.join(ws, 'untracked.txt'), 'utf8'), 'new-file-content');

  // Repeated wakeups, restarted runner on pc-a, and pc-b patrol must NEVER launch a fresh session.
  mock.setState({ execMode: 'quota_with_edits' });
  const restarted = makeRunner('pc-a', 'data-a');
  await restarted.evaluateRepo(null);
  await restarted.evaluateRepo(null);
  await runnerB.evaluateRepo(null);
  await waitForRuns(restarted);
  await waitForRuns(runnerB);

  const flags = mock.readEvents().filter(e => e.kind === 'exec').map(e => e.isResume);
  assert.deepEqual(flags, [false, true]);
});

test('resume need_login and network_error preserve manual wait, park claim and block fresh launches', async t => {
  for (const [execCode, expectedReason] of [
    ['need_login', 'resume_need_login'],
    ['network_error', 'resume_network_error'],
  ]) {
    const { runnerA, runnerB, project, mock, source, codexAdapter, makeRunner } = await setupFleet(t);
    const inspected = await runnerA.inspectRepo(project);
    assert.equal(await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
      { adapter: codexAdapter, bin: mock.bin }, { runId: `orig-${execCode}` }), 'quota_wait');

    // Inject custom mode into mock script output via a temporary wrapper binary.
    const errScript = path.join(path.dirname(mock.bin), `err-codex-${execCode}.mjs`);
    fs.writeFileSync(errScript, `
      import fs from 'node:fs';
      import { spawnSync } from 'node:child_process';
      const args = process.argv.slice(2);
      if (args[0] === 'app-server') {
        const r = spawnSync(process.execPath, [${JSON.stringify(mock.script)}, ...args], { stdio: 'inherit', env: process.env });
        process.exit(r.status ?? 1);
      }
      const s = JSON.parse(fs.readFileSync(process.env.MOCK_CODEX_STATE, 'utf8'));
      fs.appendFileSync(s.logFile, JSON.stringify({ kind: 'exec', isResume: args.includes('resume'), args }) + '\\n');
      console.log(JSON.stringify({ type: 'thread.started', thread_id: '${THREAD_1}' }));
      console.error(${JSON.stringify(execCode === 'need_login' ? 'not logged in: please log in again' : 'ECONNRESET network error')});
      process.exit(1);
    `);
    const errBin = writeMockCli(errScript);
    const errAdapter = { ...codexAdapter, detect: () => ({ installed: true, bin: errBin, version: 'mock' }) };
    mock.setState({ rpcMode: 'ok', primaryUsed: 5, secondaryUsed: 5 });

    const res = await runTask(runnerA, project, project.roles[0], inspected.parsed.tasks[0], inspected.mirrorPath, source,
      { adapter: errAdapter, bin: errBin }, { runId: `res-${execCode}`, quotaWait: protectedQuotaWaits(runnerA.dataDir)[0] });
    assert.equal(res, 'quota_wait');
    const waits = protectedQuotaWaits(runnerA.dataDir);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].manual, true);
    assert.equal(waits[0].context.reason, expectedReason);
    assert.equal((await readClaim(inspected.mirrorPath, 1)).claim.status, 'quota_wait');

    const ws = path.join(runnerA.workspacesDir, 'org_demo-dev-1');
    assert.equal(gitExec(ws, ['show', ':tracked.txt']), 'staged-content');
    assert.equal(fs.readFileSync(path.join(ws, 'untracked.txt'), 'utf8'), 'new-file-content');

    const restarted = makeRunner('pc-a', 'data-a');
    await restarted.evaluateRepo(null);
    await runnerB.evaluateRepo(null);
    await waitForRuns(restarted);
    await waitForRuns(runnerB);
    assert.deepEqual(mock.readEvents().filter(e => e.kind === 'exec').map(e => e.isResume), [false, true]);
  }
});

test('Auto-selected model resumes once with original model and UUID; disabling Auto or changing model stops with config_changed', async t => {
  const { runnerA, makeRunner, mock, project } = await setupFleet(t, {
    roles: [{ id: 'dev-1', cli: 'codex', model: 'auto' }],
    extraConfig: { autoRouting: { enabled: true } },
  });
  await runnerA.evaluateRepo(null);
  await waitForRuns(runnerA);
  const first = protectedQuotaWaits(runnerA.dataDir)[0];
  assert.ok(first?.model);
  assert.equal(first.context.modelSource, 'auto_routing');

  // Config revocation: disabling autoRouting stops resume with config_changed.
  mock.setState({ execMode: 'resume_success', rpcMode: 'ok', primaryUsed: 3, secondaryUsed: 5 });
  const revoked = makeRunner('pc-a', 'data-a', { autoRouting: { enabled: false } });
  const insp = await revoked.inspectRepo(project);
  const revStatus = await runTask(revoked, project, project.roles[0], insp.parsed.tasks[0], insp.mirrorPath,
    createMarkdownPlanSource(), { adapter: revoked.adapters.get('codex'), bin: mock.bin },
    { runId: 'r-revoked', quotaWait: first });
  assert.equal(revStatus, 'quota_wait_skip');
  assert.equal(scanProtectedQuotaWaits(revoked.dataDir).waits[0].state.reason, 'config_changed');
  assert.equal(mock.readEvents().filter(e => e.kind === 'exec' && e.isResume).length, 0);

  // Restore autoRouting on fresh fixture and verify normal single resume & delivery.
  const ok = await setupFleet(t, {
    roles: [{ id: 'dev-1', cli: 'codex', model: 'auto' }],
    extraConfig: { autoRouting: { enabled: true } },
  });
  await ok.runnerA.evaluateRepo(null);
  await waitForRuns(ok.runnerA);
  const waitOk = protectedQuotaWaits(ok.runnerA.dataDir)[0];
  ok.mock.setState({ execMode: 'resume_success', rpcMode: 'ok', primaryUsed: 3, secondaryUsed: 5 });
  const restarted = ok.makeRunner('pc-a', 'data-a');
  await restarted.evaluateRepo(null);
  await waitForRuns(restarted);
  const execs = ok.mock.readEvents().filter(e => e.kind === 'exec');
  assert.deepEqual(execs.map(e => e.isResume), [false, true]);
  assert.equal(execs[1].model, waitOk.model);
  assert.equal(execs[1].resumeId, waitOk.sessionId);
  assert.equal(protectedQuotaWaits(restarted.dataDir).length, 0);
});

test('runtime-fallback model hitting quota resumes once with the actual fallback model and delivers', async t => {
  const { runnerA, makeRunner, mock, project, source, codexAdapter } = await setupFleet(t, {
    roles: [{ id: 'dev-1', cli: 'codex', model: 'gpt-5-codex' }],
  });
  mock.setState({ execQueue: ['model_unavailable_then_quota', 'quota_with_edits'], rpcMode: 'ok' });
  const insp = await runnerA.inspectRepo(project);
  assert.equal(await runTask(runnerA, project, project.roles[0], insp.parsed.tasks[0], insp.mirrorPath, source,
    { adapter: codexAdapter, bin: mock.bin }, { runId: 'r-fb-0' }), 'quota_wait');

  const wait = protectedQuotaWaits(runnerA.dataDir)[0];
  assert.equal(wait.model, 'o4-mini');
  assert.equal(wait.context.modelSource, 'runtime_fallback');
  assert.equal(wait.context.requestedModel, 'gpt-5-codex');

  mock.setState({ execMode: 'resume_success', execQueue: null, rpcMode: 'ok', primaryUsed: 5, secondaryUsed: 5 });
  const restarted = makeRunner('pc-a', 'data-a');
  await restarted.evaluateRepo(null);
  await waitForRuns(restarted);
  const execs = mock.readEvents().filter(e => e.kind === 'exec');
  assert.deepEqual(execs.map(e => [e.isResume, e.model]), [[false, 'gpt-5-codex'], [false, 'o4-mini'], [true, 'o4-mini']]);
  assert.equal(protectedQuotaWaits(restarted.dataDir).length, 0);
});
