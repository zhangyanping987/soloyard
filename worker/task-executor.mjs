// One claimed task, from preparing its workspace through reporting the result.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parallelDecision } from './lib/conflict-guard.mjs';
import { runAcpProcess } from './lib/acp-client.mjs';
import { runWebhookJob } from './lib/webhook-job.mjs';
import { loadCliEnv } from './lib/cli-auth.mjs';
import { isGmRole } from './lib/ai-review.mjs';
import { askPlanTask } from './lib/tasks-cli.mjs';
import { MAX_QUESTIONS, QUESTION_FILE, questionsAsked, readQuestion } from './lib/questions.mjs';
import { findSession, forgetSession, rememberSession, restoreWork, unresolvedConflicts } from './lib/sessions.mjs';
import { ENVELOPE_FILENAME, buildEnvelope, pickHeadline, signEnvelope, withoutLocalPaths } from './lib/envelope.mjs';
import { scrubKeys } from './lib/feedback.mjs';
import { withoutAiKeys } from './lib/plugins.mjs';
import { readCodexAccountFingerprint, resolveCodexRecoveryLimitIds } from './lib/codex-probe.mjs';
import { captureCodexThread } from './lib/codex-resume.mjs';
import { inTheirLanguage } from './lib/lang.mjs';
import {
  DEFAULT_RECHECK_INTERVAL_MS,
  MAX_QUOTA_RESUME_ATTEMPTS,
  buildTaskExecutionEnv,
  canUseCodexQuotaResume,
  computeTaskDigest,
  extractCodexLimitId,
  isConfirmedCodexQuotaFailure,
  prepareQuotaResume,
  writeWaitState,
} from './lib/quota-dispatch.mjs';
import { finishQuotaWait, protectManualWait, recordQuotaWait } from './lib/quota-wait.mjs';
import {
  enqueuePush,
  ensureGitIdentity,
  getDiffStats,
  getTouchedFiles,
  gitExec,
  parkQuotaClaim,
  dropWorkflowEdits,
  prepareRoleWorkspace,
  largeFilesFor,
  listActiveClaims,
  pullLargeFiles,
  pushTaskBranch,
  readClaim,
  releaseClaim,
  renewClaim,
  retryOffline,
  sshEnv,
  tryClaim,
  verifyLfsTracked,
} from './lib/git-engine.mjs';
import { runHooks } from './lib/hooks.mjs';
import { inspectModelSelection, isModelFallbackError, pickFallbackModel, resolveEffort, resolveModelPolicy } from './lib/model-policy.mjs';
import { memoryPrompt } from './lib/memory.mjs';
import { createLoopDetector } from './lib/run-guard.mjs';
import { createProgressTracker } from './lib/run-progress.mjs';
import { formatSkillsPrompt, loadReusableSkills, matchSkillsForTask } from './lib/skills.mjs';
import { setupWorkspace } from './lib/project-setup.mjs';
import { sandboxProblem, sanitizeEnv, spawnProcess, wrapSandbox } from './lib/platform.mjs';
import { buildRolePrompt, buildSessionTitle, isLeadRole, withSessionTitle, describeLimits } from './lib/roles.mjs';
import { mergeResourceDemands } from './lib/scheduler.mjs';
import { formatUtcIso, readJsonSafe, writeJsonAtomic } from './lib/state.mjs';
import { readUsage } from './lib/stats.mjs';

const MAX_TRANSIENT_RETRIES = 2;

// CAS protects one task ID. Another computer may have claimed a different,
// overlapping task after our scheduler's snapshot and before this push.
export async function recheckWorkPaths(mirrorPath, project, source, task, runId, scheduleMode = 'auto_parallel') {
  if (source.name !== 'markdown-plan') return null;
  const claims = await listActiveClaims(mirrorPath, { repo: project.repo, sshKeyPath: project.sshKeyPath, strict: true, planBranch: project.branch ?? 'dev' });
  if (!claims.some(c => c.task === task.id && c.runId === runId)) return { reason: 'claim_lost' };
  const raw = gitExec(mirrorPath, ['show', `refs/remotes/origin/${project.branch ?? 'dev'}:plan.md`]);
  const plan = source.parse(raw, { activeClaims: claims, repo: project.repo });
  if (!plan.ok) throw new Error('任务表读不到，无法核对修改范围');
  const current = plan.tasks.find(t => t.id === task.id);
  // Finished, dropped or reworded since the list was read: what was picked is no longer what is asked for.
  if (current && (current.rawState !== task.rawState || current.title !== task.title)) return { reason: 'plan_changed' };
  if (!current?.claim || current.optionError || (current.parallelGroup ?? null) !== (task.parallelGroup ?? null)
      || JSON.stringify(current.workPaths ?? []) !== JSON.stringify(task.workPaths ?? [])
      || claims.some(c => !plan.tasks.some(t => t.id === c.task))) {
    return { reason: 'plan_changed' };
  }
  for (const other of plan.tasks) {
    if (!other.claim || other.id === task.id || other.status !== 'running') continue;
    if (scheduleMode === 'sequential') return { reason: 'sequential', otherTask: other.id };
    const decision = parallelDecision(task, other);
    if (!decision.ok) return { reason: decision.reason, otherTask: other.id, message: decision.message };
  }
  return null;
}

export async function runTask(runner, project, role, task, mirrorPath, source, { adapter, bin }, {
  intervention = '',
  preAcquiredClaim = null,
  runId,
  quotaWait = null,
  quotaResumeHooks = null,
  autoRoute = null,
} = {}) {
  const noSandbox = sandboxProblem(runner.config);
  if (noSandbox) throw new Error(noSandbox);
  const startedAt = formatUtcIso();
  const runDir = path.join(runner.runtimeDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const logPath = path.join(runDir, 'output.log');

  const isQuotaResume = Boolean(quotaWait);
  const codexQuotaResumeEnabled = canUseCodexQuotaResume({ config: runner.config, adapter, source, intervention });

  let modelPolicy;
  let claimRes;
  let baseSha;
  let workspaceDir;
  let branchName;
  let execEnv = null;
  let resumedArgs = null;
  let resumedPrompt = null;
  let recovered = '';
  let activeTask = task;

  // Kept for later when offline; see FleetRunner._giveBack.
  const giveBack = sha => (runner._giveBack
    ? runner._giveBack(project, task.id, sha, mirrorPath)
    : releaseClaim(mirrorPath, task.id, { sshKeyPath: project.sshKeyPath, expectedSha: sha }).catch(() => {}));

  const releaseOwnUnusedClaim = async (sha, reasonEvent) => {
    if (!sha) return;
    try {
      const live = await readClaim(mirrorPath, task.id, { sshKeyPath: project.sshKeyPath });
      if (!live.exists || live.sha !== sha || live.claim?.runId !== runId || live.claim?.status !== 'running') {
        return;
      }
      await releaseClaim(mirrorPath, task.id, { sshKeyPath: project.sshKeyPath, expectedSha: sha });
    } catch (err) {
      runner._writeAudit({
        event: 'auto_route_claim_release_failed',
        repo: project.repo,
        task: task.id,
        role: role.id,
        runId,
        reason: reasonEvent,
        error: String(err?.message ?? err).slice(0, 200),
      });
      await runHooks(runner.config.hooks, 'onAlert', {
        level: 'warn',
        code: 'auto_route_claim_release_failed',
        repo: project.repo,
        task: task.id,
        conclusion: `任务 #${task.id} 账号变化后未启动，但未能释放本机占用`,
        action: '请检查远端连接或稍后在看板核对释放该任务',
      }, { baseDir: runner.baseDir });
    }
  };

  if (isQuotaResume) {
    const resumeTitle = buildSessionTitle(project, task?.title ? task : { id: quotaWait.task, title: `#${quotaWait.task}` });
    resumedPrompt = withSessionTitle(resumeTitle, `继续完成任务 #${quotaWait.task}。上一次执行因额度耗尽中断，工作区里的现有改动和暂存区已完整保留。请从当前进度接着完成剩余工作，不要丢弃或覆盖已有成果。`);
    const prep = await prepareQuotaResume({
      runner,
      project,
      role,
      task,
      mirrorPath,
      source,
      adapter,
      bin,
      runId,
      quotaWait,
      prompt: resumedPrompt,
      recheckWorkPathsFn: recheckWorkPaths,
      ...(quotaResumeHooks ?? {}),
    });
    if (prep.status !== 'ready') {
      runner.activeRuns.delete(runId);
      runner._writeAudit({
        event: 'quota_wait_check',
        repo: project.repo,
        task: quotaWait.task,
        role: role.id,
        runId,
        status: prep.status,
        reason: prep.reason,
      });
      if (prep.status === 'manual') {
        await runHooks(runner.config.hooks, 'onAlert', {
          level: 'warn',
          code: 'quota_wait_manual',
          repo: project.repo,
          task: quotaWait.task,
          conclusion: `任务 #${quotaWait.task} 的额度续接需要人工核对（${prep.reason}）`,
          action: '已保留原工作区改动，请先核对任务与工作区状态',
        }, { baseDir: runner.baseDir });
      }
      return 'quota_wait_skip';
    }
    claimRes = prep.claimRes;
    baseSha = prep.baseSha;
    workspaceDir = prep.workspaceDir;
    branchName = prep.branchName;
    execEnv = prep.execEnv;
    modelPolicy = prep.modelPolicy;
    resumedArgs = prep.args;
    activeTask = prep.currentTask || task;
    runner._liftQuotaCooldown?.(adapter.name, execEnv.stateAccountId);
  } else {
    // Pre-claim account check: avoid acquiring an unused claim if the account changed after routing.
    if (autoRoute?.accountId) {
      const primaryPre = !role.cli || role.cli === adapter.name;
      const preAccount = runner.accountManager.resolveAccount(adapter.name, {
        preferredAccountId: (primaryPre && role.accountId) || null,
      });
      const preEffectiveCliHome = (primaryPre && role.cliHome) || preAccount.cliHome || null;
      const homeChanged = autoRoute.cliHome !== undefined && (preEffectiveCliHome || null) !== (autoRoute.cliHome || null);
      if (preAccount.id !== autoRoute.accountId || homeChanged) {
        if (preAcquiredClaim?.acquired && preAcquiredClaim.sha) {
          await releaseOwnUnusedClaim(preAcquiredClaim.sha, 'auto_route_account_changed');
        }
        runner.activeRuns.delete(runId);
        runner._writeAudit({ event: 'auto_route_account_changed', repo: project.repo, task: task.id, role: role.id, runId, cli: adapter.name });
        return;
      }
    }
    try {
      await runHooks(runner.config.hooks, 'beforeClaim', { repo: project.repo, role: role.id, task: task.id, runId }, { baseDir: runner.baseDir });

      claimRes = preAcquiredClaim ?? await tryClaim(mirrorPath, task.id, {
        role: role.id,
        pc: runner.config.pc,
        runId,
        leaseMinutes: runner.config.leaseMinutes ?? 20,
        sshKeyPath: project.sshKeyPath,
      });
      if (!claimRes.acquired) {
        runner.activeRuns.delete(runId);
        runner._writeAudit({ event: 'claim_rejected', repo: project.repo, task: task.id, role: role.id, runId, reason: claimRes.reason, holder: claimRes.claim?.pc ?? null });
        return;
      }

      if (task.optionError) {
        throw new Error(task.optionError);
      }
      const conflict = await recheckWorkPaths(mirrorPath, project, source, task, runId, runner.config.schedulePolicy?.mode);
      if (conflict) {
        if (conflict.reason !== 'claim_lost') {
          await releaseClaim(mirrorPath, task.id, { sshKeyPath: project.sshKeyPath, expectedSha: claimRes.sha });
        }
        runner.activeRuns.delete(runId);
        runner._writeAudit({ event: 'claim_rejected', repo: project.repo, task: task.id, role: role.id, runId, ...conflict });
        return;
      }
      modelPolicy = resolveModelPolicy({ config: runner.config, project, role, task, adapter });
      if (autoRoute?.model && runner.config.autoRouting?.enabled === true) {
        const selInfo = inspectModelSelection({ config: runner.config, project, role, task, adapter });
        if (selInfo.mode === 'auto' || (selInfo.mode === 'native' && (task?.autoRoute === true || role?.autoRoute === true))) {
          modelPolicy = { model: autoRoute.model, source: 'auto_routing' };
        }
      }
      branchName = `task/${task.id}-e${claimRes.epoch}`;
      const safeRepo = project.repo.replace(/[^a-zA-Z0-9._-]/g, '_');
      workspaceDir = role.workspaceDir ?? path.join(runner.workspacesDir, `${safeRepo}-${role.id}`);

      // Work put aside is only pointed out to the task it came from.
      const note = out => {
        if (out.recoveredPath && new RegExp(`^task/${task.id}-e\\d+$`).test(out.previousBranch)) {
          runner._rememberRecovered?.(project.repo, task.id, out.recoveredPath);
        }
      };
      try {
        const prepared = await prepareRoleWorkspace(mirrorPath, workspaceDir, branchName, {
          baseBranch: project.branch ?? 'dev',
          lfsSkipSmudge: project.lfsSkipSmudge !== false,
          sshKeyPath: project.sshKeyPath,
        });
        note(prepared);
        baseSha = prepared.baseSha;
      } catch (err) {
        note(err);
        throw err;
      }
      recovered = runner._recoveredFor?.(project.repo, task.id) ?? '';
      ensureGitIdentity(workspaceDir);
      fs.rmSync(path.join(workspaceDir, QUESTION_FILE), { force: true });
      const bigFiles = largeFilesFor(readJsonSafe(path.join(workspaceDir, '.agent-fleet', 'policy.json'), {}), role.id);
      if (bigFiles.length > 0) await pullLargeFiles(workspaceDir, bigFiles, { sshKeyPath: project.sshKeyPath });
    } catch (err) {
      runner.activeRuns.delete(runId);
      if (claimRes?.acquired) {
        // Nothing ran yet: hand the lease back instead of blocking the task until it expires.
        await giveBack(claimRes.sha);
      }
      throw err;
    }
  }

  let model = modelPolicy.model;
  const effortOf = m => resolveEffort({ config: runner.config, role, task: activeTask, adapter, info: runner.cliInfo?.(adapter.name), model: m ?? '' });
  const effort = effortOf(model);
  let modelSource = modelPolicy.source;
  const specFile = source.specPath(activeTask.id);
  const specPath = specFile && fs.existsSync(path.join(workspaceDir, specFile)) ? specFile : null;
  const guideCandidates = isLeadRole(role) ? ['AGENTS.md', 'CLAUDE.md', 'docs/lead.md'] : ['AGENTS.md', 'CLAUDE.md'];
  const guideFiles = guideCandidates.filter(f => fs.existsSync(path.join(workspaceDir, f)));
  const title = buildSessionTitle(project, activeTask);
  execEnv ??= buildTaskExecutionEnv({ runner, project, role, task: activeTask, adapter, workspaceDir });
  const { account, env, extraEnv, effectiveCliHome, stateAccountId } = execEnv;
  const sandboxOpts = recovered ? { ...execEnv.sandboxOpts, readOnlyDirs: [recovered] } : execEnv.sandboxOpts;
  // When the run itself had programs running: what it left open in its folder is closed afterwards.
  const left = { dir: workspaceDir, repo: project.repo, task: task.id, windows: [] };
  runner._leftovers?.set(runId, left);
  const during = async work => {
    const from = Date.now();
    try {
      return await work();
    } finally {
      left.windows.push([from, Date.now()]);
    }
  };
  const isIsolatedHomeScope = stateAccountId !== account.id;
  const homeChanged = autoRoute?.cliHome !== undefined && (effectiveCliHome || null) !== (autoRoute.cliHome || null);
  if (!isQuotaResume && autoRoute?.accountId && (account.id !== autoRoute.accountId || homeChanged)) {
    if (claimRes?.acquired && claimRes.sha) {
      await releaseOwnUnusedClaim(claimRes.sha, 'auto_route_account_changed');
    }
    runner.activeRuns.delete(runId);
    runner._writeAudit({ event: 'auto_route_account_changed', repo: project.repo, task: activeTask.id, role: role.id, runId, cli: adapter.name });
    return;
  }
  let setup = { ok: true };
  if (!isQuotaResume && project.setupCommand?.length) {
    const holder = runner.activeRuns.get(runId) ?? {};
    setup = await during(() => setupWorkspace({
      dataDir: runner.dataDir, workspaceDir, command: project.setupCommand,
      run: ([cmd, ...args]) => {
        const w = wrapSandbox(cmd, args, sandboxOpts);
        // Shorter than the lease, which nobody renews yet.
        return spawnProcess(w.cmd, w.args, {
          cwd: workspaceDir, env: withoutAiKeys(env, extraEnv), timeoutMs: Math.min(10, (runner.config.leaseMinutes ?? 20) / 2) * 60_000,
          onSpawn: (_pid, stopFn) => { holder.kill = stopFn; },
        });
      },
    })).catch(err => ({ ran: true, ok: false, output: err.message, tail: err.message }));
    if (setup.ran) {
      fs.appendFileSync(logPath, `[开工前准备] ${project.setupCommand.join(' ')}：${setup.ok ? '好了' : '没跑成'}\n${scrubKeys(setup.output ?? '').slice(-20_000)}\n`);
      runner._writeAudit({ event: 'project_setup', repo: project.repo, task: activeTask.id, runId, ok: setup.ok });
    }
    if (holder.preempted) {
      await releaseOwnUnusedClaim(claimRes.sha, 'stopped_in_setup');
      runner.activeRuns.delete(runId);
      return;
    }
  }
  const taskKey = `${project.repo}:${activeTask.id}`;
  const earlier = isQuotaResume ? null : findSession(runner.dataDir, taskKey, { role: role.id, cli: adapter.name, accountId: account.id });
  // Reuse files after reassignment, but never resume a session bound to a different model.
  let continued = isQuotaResume ? quotaWait.sessionId : (adapter.supportsResume && earlier?.model === model ? earlier?.sessionId ?? null : null);
  const restored = !isQuotaResume && earlier ? restoreWork(workspaceDir, earlier, baseSha) : { restored: false, conflicts: [], kept: [] };
  let limits = '';
  try {
    limits = describeLimits(JSON.parse(gitExec(workspaceDir, ['show', `${baseSha}:.agent-fleet/policy.json`])), role.id);
  } catch { /* no rules on this project */ }
  const matchedSkills = isQuotaResume ? [] : matchSkillsForTask({
    skills: loadReusableSkills(runner.config, { baseDir: runner.baseDir }),
    role,
    task: activeTask,
  });
  // A cloud bot cannot read a folder on this computer.
  const setAside = recovered && adapter.protocol !== 'webhook'
    ? `\n\n上一轮没交上来的改动在 ${recovered}，先看能不能接着用，能用的复制回来。那个文件夹只读，不改、不删。` : '';
  const prompt = inTheirLanguage(isQuotaResume ? resumedPrompt : withSessionTitle(title, buildRolePrompt({
    role,
    project,
    task: activeTask,
    specPath,
    guideFiles,
    pc: runner.config.pc,
    cli: adapter.name,
    intervention,
    unattended: true,
    resumed: { session: Boolean(continued), files: restored.restored, conflicts: restored.conflicts, kept: restored.kept, sha: earlier?.from ?? earlier?.sha },
    limits,
    memory: memoryPrompt(runner._readMemory(workspaceDir)),
    skills: formatSkillsPrompt(matchedSkills),
    setupFailed: setup.ok ? '' : `${project.setupCommand.join(' ')}\n${scrubKeys(setup.tail)}`,
  })) + setAside, runner.config);

  const permissionMode = runner.config.permissionModes?.[adapter.name];
  const newSession = async () => {
    if (adapter.pinsSessionId) return crypto.randomUUID();
    if (!adapter.newSessionArgs) return null;
    const opener = wrapSandbox(bin, adapter.newSessionArgs, sandboxOpts);
    const made = await spawnProcess(opener.cmd, opener.args, { cwd: workspaceDir, env, timeoutMs: 30_000 });
    return made.code === 0 ? /^[\w-]{8,64}$/m.exec(made.stdout)?.[0] ?? null : null;
  };
  let sessionId = continued ?? await newSession();
  const built = isQuotaResume
    ? { cmd: bin, args: effort.effort ? [resumedArgs[0], '-c', `model_reasoning_effort="${effort.effort}"`, ...resumedArgs.slice(1)] : resumedArgs }
    : adapter.buildCommand({ bin, prompt, workdir: workspaceDir, model, effort: effort.effort, title, permissionMode, sessionId });
  const wrapped = wrapSandbox(built.cmd, built.args, sandboxOpts);

  let accountFingerprint = isQuotaResume ? (quotaWait.context?.accountFingerprint ?? null) : null;
  if (!isQuotaResume && codexQuotaResumeEnabled) {
    accountFingerprint = await readCodexAccountFingerprint({ bin, env, cwd: workspaceDir, sandboxOpts });
    if (accountFingerprint) {
      runner.accountManager?.recordAccountFingerprint?.('codex', stateAccountId, accountFingerprint);
    }
  }

  const effectiveSlots = mergeResourceDemands(
    role.slots,
    role.heavy ? { heavy: Math.max(1, Number(role.slots?.heavy ?? 1)) } : null,
    task.slots
  );
  const progressTracker = createProgressTracker({ startedAt });
  let lastProgressEmitAt = 0;
  const emitProgress = (force = false) => {
    const snap = progressTracker.snapshot();
    runMeta.progress = snap;
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 5_000) return;
    lastProgressEmitAt = now;
    runner._emit('run_progress', { runId, repo: project.repo, task: task.id, progress: snap });
  };
  const runMeta = {
    runId,
    title,
    repo: project.repo,
    task: task.id,
    epoch: claimRes.epoch,
    role: role.id,
    pc: runner.config.pc,
    cli: adapter.name,
    accountId: account.id,
    model: model ?? 'default',
    effort: effort.effort ?? '',
    modelSource,
    branch: branchName,
    startedAt,
    logPath,
    slots: effectiveSlots,
    progress: progressTracker.snapshot(),
    kill: null,
    preempted: false,
  };
  runner.activeRuns.set(runId, runMeta);
  runner._dispatchRetries.delete(`${project.repo}:${task.id}`);
  runner._dispatchErrors.delete(`${project.repo}:${task.id}`);
  runner._writeAudit({ event: 'run_start', repo: project.repo, task: task.id, role: role.id, cli: adapter.name, model: model ?? '', ...(effort.effort ? { effort: effort.effort } : {}), modelSource, runId, epoch: claimRes.epoch, title, ...(continued ? { continued: true } : {}) });
  await runHooks(runner.config.hooks, 'beforeRun', runMeta, { baseDir: runner.baseDir });
  runner._emit('run_start', { run: { ...runMeta, kill: undefined } });

  // Lease renewal (5m) + Conflict Guard touchedFiles update (1m) + Loop/Stuck circuit breaker (1m)
  const loopDetector = createLoopDetector(runner.config.runGuard ?? {}, {
    heavy: ['heavy', 'gpu', 'unity'].some(k => Number(effectiveSlots?.[k] ?? 0) > 0),
  });
  const renewMs = (runner.config.renewIntervalMinutes ?? 5) * 60_000;
  let lastRenewAt = Date.parse(startedAt); // getting the folder ready took part of the lease
  let renewInFlight = null;
  const renewLease = async (touchedFiles, force = false) => {
    if (!force && Date.now() - lastRenewAt < renewMs) return;
    const rr = await renewClaim(mirrorPath, task.id, {
      epoch: claimRes.epoch,
      runId,
      role: role.id,
      pc: runner.config.pc,
      touchedFiles,
      leaseMinutes: runner.config.leaseMinutes ?? 20,
      sshKeyPath: project.sshKeyPath,
    });
    if (rr.ok) {
      claimRes.sha = rr.sha;
      lastRenewAt = Date.now();
    } else if (rr.kind === 'preempted') {
      runMeta.preempted = true;
      runMeta.kill?.();
    }
    // NOTE: network_error does NOT kill the CLI!
  };
  // The AI has ended, but tests and the upload can take longer than the lease lasts.
  const holdLease = async work => {
    const timer = setInterval(() => {
      renewInFlight ??= renewLease(touchedFiles).catch(() => {}).finally(() => { renewInFlight = null; });
    }, Math.min(60_000, renewMs));
    timer.unref?.();
    renewInFlight ??= renewLease(touchedFiles).catch(() => {}).finally(() => { renewInFlight = null; });
    try {
      return await work();
    } finally {
      clearInterval(timer);
      await renewInFlight;
    }
  };
  const watch = async () => {
    try {
      const touchedFiles = getTouchedFiles(workspaceDir, baseSha);
      const sortedKey = [...touchedFiles].sort().join('\n');
      loopDetector.noteFileChange(sortedKey);
      let deletedFiles = 0;
      let diffStats = { insertions: 0, deletions: 0 };
      if (touchedFiles.length > 0) {
        try {
          diffStats = getDiffStats(workspaceDir, baseSha);
          const statusOut = gitExec(workspaceDir, ['status', '--porcelain']);
          deletedFiles = String(statusOut ?? '').split(/\r?\n/).filter(l => /^D\s|^.D\s/.test(l)).length;
        } catch { /* best-effort check */ }
      }
      const tripped = loopDetector.check({
        deletedFiles,
        insertions: diffStats.insertions,
        deletions: diffStats.deletions,
      });
      const diffChanged = progressTracker.noteDiff({
        touchedFiles,
        insertions: diffStats.insertions,
        deletions: diffStats.deletions,
      });
      if (diffChanged) emitProgress(true);
      if (tripped && !runMeta.guardTripped) {
        runMeta.guardTripped = tripped;
        runner._writeAudit({ event: 'guard_tripped', repo: project.repo, task: task.id, role: role.id, runId, code: tripped.code, detail: tripped.detail });
        runMeta.kill?.();
        return;
      }
      await renewLease(touchedFiles);
    } catch {
      // Never kill the CLI on transient renewal errors.
    }
  };
  const watchTimer = setInterval(() => {
    if (!renewInFlight) renewInFlight = watch().finally(() => { renewInFlight = null; });
  }, 60_000);
  watchTimer.unref?.();

  // CLIs with a rename command get the title as soon as the session id shows up in their output.
  let sessionTail = '';
  let renaming = !adapter.renameArgs;
  let nameSession = null;
  const onOutput = chunk => {
    fs.appendFileSync(logPath, chunk);
    loopDetector.onChunk(chunk);
    const phaseChanged = progressTracker.onChunk(chunk);
    emitProgress(phaseChanged);
    if (renaming) return;
    sessionTail = (sessionTail + chunk).slice(-20_000);
    const sessionId = adapter.sessionIdRegex.exec(sessionTail)?.[1];
    if (!sessionId) return;
    renaming = true;
    const named = wrapSandbox(bin, adapter.renameArgs({ sessionId, title }), sandboxOpts);
    nameSession = async () => {
      for (const wait of [0, 10_000, 10_000]) {
        if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        const r = await spawnProcess(named.cmd, named.args, { cwd: workspaceDir, env, timeoutMs: 60_000 });
        if (r.code === 0) return;
      }
      runner._writeAudit({ event: 'session_rename_failed', repo: project.repo, task: task.id, runId, cli: adapter.name });
    };
    nameSession().catch(() => {});
  };
  if (effort.note) onOutput(`[soloyard] ${effort.note}\n`);

  const maxRunMs = (runner.config.maxRunMinutes ?? 180) * 60_000;
  const execOnce = async (runModel, prebuilt = null, prewrapped = null) => {
    const b = prebuilt ?? adapter.buildCommand({ bin, prompt, workdir: workspaceDir, model: runModel, effort: effortOf(runModel).effort, title, permissionMode, sessionId });
    const w = prewrapped ?? wrapSandbox(b.cmd, b.args, sandboxOpts);
    const p = b.protocol ?? adapter.protocol ?? 'cli';
    const threadCapture = codexQuotaResumeEnabled ? captureCodexThread() : null;
    let closedAtMs = null;
    const onNativeStdout = chunk => {
      threadCapture?.write(chunk);
      onOutput(chunk);
    };
    const res = await (p === 'webhook'
      ? runWebhookJob({
          cwd: workspaceDir, env, prompt, title, sshKeyPath: project.sshKeyPath, timeoutMs: maxRunMs, pollMs: runner.config.webhookPollMs,
          onSpawn: (_pid, stopFn) => { runMeta.kill = stopFn; }, onStdout: onOutput, onStderr: onOutput,
        })
      : p === 'acp'
      ? runAcpProcess(w.cmd, w.args, {
          cwd: workspaceDir,
          env,
          prompt,
          model: runModel,
          effort: effortOf(runModel).effort,
          resumeSessionId: continued,
          timeoutMs: maxRunMs,
          onSpawn: (_pid, stopFn) => { runMeta.kill = stopFn; },
          onStdout: onOutput,
          onStderr: onOutput,
        })
      : spawnProcess(w.cmd, w.args, {
          cwd: workspaceDir,
          env,
          timeoutMs: maxRunMs,
          onSpawn: (_pid, stopFn) => { runMeta.kill = stopFn; },
          onStdout: onNativeStdout,
          onStderr: onOutput,
          onClose: ts => { closedAtMs = ts; },
        }));
    const exitConfirmed = Boolean(
      Number.isSafeInteger(closedAtMs) && !res.timedOut && !runMeta.preempted && !runMeta.guardTripped && res.code >= 0
    );
    return {
      ...res,
      capturedThreadId: threadCapture ? threadCapture.finish() : null,
      closedAtMs: exitConfirmed ? closedAtMs : null,
      exitConfirmed,
    };
  };

  let result;
  let combined = '';
  let touchedFiles = [];
  let errClass = null;
  const triedModels = [];
  try {
    result = await during(() => execOnce(model, built, wrapped));
    combined = `${result.stdout}\n${result.stderr}`;
    touchedFiles = getTouchedFiles(workspaceDir, baseSha, { strict: true });
    errClass = adapter.classifyError(combined, result.code, { madeChanges: touchedFiles.length > 0 });
    const skipFallbackForQuota = codexQuotaResumeEnabled && isConfirmedCodexQuotaFailure({
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
      timedOut: result.timedOut,
      preempted: runMeta.preempted,
      guardTripped: Boolean(runMeta.guardTripped),
      hasQuestion: fs.existsSync(path.join(workspaceDir, QUESTION_FILE)),
    });
    // Safe runtime fallback: only retry before any file changes exist in the workspace.
    if (!isQuotaResume && !skipFallbackForQuota && result.code > 0 && !result.timedOut && !runMeta.preempted && !runMeta.guardTripped
        && touchedFiles.length === 0 && !fs.existsSync(path.join(workspaceDir, QUESTION_FILE))
        && isModelFallbackError(combined, errClass)) {
      triedModels.push(model ?? '');
      const backupModel = pickFallbackModel({ config: runner.config, adapter, failedModel: model ?? '', triedModels });
      if (backupModel) {
        await renewInFlight;
        const conflict = await recheckWorkPaths(mirrorPath, project, source, task, runId, runner.config.schedulePolicy?.mode);
        if (conflict) runMeta.preempted = true;
      }
      if (backupModel && !runMeta.preempted && !runMeta.guardTripped) {
        continued = null;
        sessionId = await newSession();
        runner._writeAudit({
          event: 'model_fallback', repo: project.repo, task: task.id, role: role.id,
          cli: adapter.name, fromModel: model ?? 'native', toModel: backupModel, runId,
        });
        model = backupModel;
        modelSource = 'runtime_fallback';
        runMeta.model = backupModel;
        runMeta.effort = effortOf(backupModel).effort ?? '';
        runMeta.modelSource = 'runtime_fallback';
        result = await during(() => execOnce(backupModel));
        combined = `${result.stdout}\n${result.stderr}`;
        touchedFiles = getTouchedFiles(workspaceDir, baseSha, { strict: true });
        errClass = adapter.classifyError(combined, result.code, { madeChanges: touchedFiles.length > 0 });
      }
    }
  } finally {
    clearInterval(watchTimer);
    await renewInFlight;
    runMeta.phase = 'handover';
    progressTracker.setPhase('finishing');
    emitProgress(true);
    // Again at the end: some apps put their own title on a session once it has an answer.
    nameSession?.().catch(() => {});
  }

  const parsedOut = adapter.parseOutput(result.stdout, result.stderr);
  const usage = readUsage(result.stdout, result.usage);
  const asked = readQuestion(readJsonSafe(path.join(workspaceDir, QUESTION_FILE)));
  // Question and report both end up in the repository's history.
  const question = asked && { ...asked, text: scrubKeys(asked.text), options: asked.options?.map(scrubKeys) };

  // Codex quota-wait path: atomically save minimal local wait BEFORE parking remote claim.
  // Never commits, cleans, releases claim, pushes branch, or records session handover here.
  if (codexQuotaResumeEnabled && isConfirmedCodexQuotaFailure({
    stdout: result.stdout,
    stderr: result.stderr,
    code: result.code,
    timedOut: result.timedOut,
    preempted: runMeta.preempted,
    guardTripped: Boolean(runMeta.guardTripped),
    hasQuestion: Boolean(question),
  })) {
    const quotaErrClass = { ...errClass, kind: 'quota_exceeded', accountId: stateAccountId };
    runner.accountManager.recordRunUsage(adapter.name, account.id, {
      ok: false,
      rateLimited: true,
      outputText: combined,
      cooldownMs: errClass.cooldownMs || 60 * 60_000,
      stateAccountId,
    });
    if (!isIsolatedHomeScope && (errClass.cooldownMs || 60 * 60_000) > 0) {
      runner._coolDown(adapter.name, { ...quotaErrClass, cooldownMs: errClass.cooldownMs || 60 * 60_000 });
    }
    const failedAtMs = result.exitConfirmed && Number.isSafeInteger(result.closedAtMs) ? result.closedAtMs : Date.now();
    const limitId = extractCodexLimitId(result.stdout, result.stderr);
    const limitIds = model ? resolveCodexRecoveryLimitIds({ model, limitId }) : null;
    const taskDigest = computeTaskDigest(activeTask, project.branch ?? 'dev');
    const nextAttempt = isQuotaResume ? Number(quotaWait.context?.resumeAttempt ?? 0) + 1 : 0;
    const maxAttempts = Number(runner.config.quotaPolicy?.maxResumeAttempts ?? MAX_QUOTA_RESUME_ATTEMPTS);
    const effectiveThreadId = isQuotaResume ? (result.capturedThreadId || quotaWait.sessionId) : result.capturedThreadId;

    let missingReason = '';
    if (nextAttempt >= maxAttempts) missingReason = 'max_attempts_reached';
    else if (!model || !limitIds) missingReason = 'model_missing';
    else if (!effectiveThreadId) missingReason = 'session_missing';
    else if (!accountFingerprint) missingReason = 'identity_missing';
    else if (!result.exitConfirmed || !Number.isSafeInteger(result.closedAtMs)) missingReason = 'exit_unconfirmed';

    const waitRun = {
      repo: project.repo,
      task: Number(activeTask.id),
      pc: runner.config.pc,
      role: role.id,
      cli: 'codex',
      model: model ?? '',
      accountId: account.id,
      runId,
      workspaceDir,
    };
    const context = {
      workspaceDir,
      accountFingerprint,
      stateAccountId,
      cliHome: effectiveCliHome,
      exit: { runId, confirmed: result.exitConfirmed, closedAtMs: result.closedAtMs },
      claimSha: claimRes.sha,
      claimExpiresAt: claimRes.claim?.expiresAt ?? null,
      epoch: claimRes.epoch,
      branch: project.branch ?? 'dev',
      taskDigest,
      resumeAttempt: nextAttempt,
      modelSource: isQuotaResume ? (quotaWait.context?.modelSource ?? modelSource) : modelSource,
      requestedModel: isQuotaResume ? (quotaWait.context?.requestedModel ?? null) : (modelPolicy?.requested ?? (triedModels[0] || null)),
      failedAtMs,
      ...(missingReason ? { reason: missingReason } : {}),
    };
    if (!missingReason) {
      recordQuotaWait(runner.dataDir, waitRun, {
        threadId: effectiveThreadId,
        failedAtMs,
        limitIds,
        baseSha,
        context,
      });
    } else {
      protectManualWait(runner.dataDir, waitRun, context);
    }

    const parkRes = await parkQuotaClaim(mirrorPath, activeTask.id, {
      expectedSha: claimRes.sha,
      runId,
      pc: runner.config.pc,
      role: role.id,
      sshKeyPath: project.sshKeyPath,
    });
    const recheckMs = Number(runner.config.quotaPolicy?.recheckIntervalMs ?? DEFAULT_RECHECK_INTERVAL_MS);
    if (parkRes.acquired) {
      writeWaitState(runner.dataDir, waitRun, {
        state: missingReason ? 'manual' : 'parked',
        parkedSha: parkRes.sha,
        reason: missingReason || 'parked',
        remoteUnparked: false,
        consecutiveFailures: 0,
        nextCheckAtMs: missingReason ? null : Date.now() + recheckMs,
      });
    } else {
      const pendingOffline = parkRes.reason === 'network_error' && !missingReason;
      writeWaitState(runner.dataDir, waitRun, {
        state: pendingOffline ? 'park_pending' : 'manual',
        reason: missingReason || `park_${parkRes.reason}`,
        remoteUnparked: true,
        nextCheckAtMs: pendingOffline ? Date.now() + recheckMs : null,
      });
    }
  if (isQuotaResume) {
      // Finish the previous wait marker ONLY after the new wait is durably persisted.
      finishQuotaWait(runner.dataDir, quotaWait);
    }

    const alertConclusion = parkRes.acquired
      ? (missingReason ? `任务 #${activeTask.id} 额度耗尽且无法自动续接，已保留现场等待人工处理` : `任务 #${activeTask.id} 额度耗尽，已保留现场等待恢复后续接`)
      : `任务 #${activeTask.id} 额度耗尽，本地现场已保留，但未能写回远端等待状态（其他电脑暂时未被阻止）`;
    const alertAction = missingReason
      ? `原因：${missingReason}，请检查本机原工作区`
      : (parkRes.acquired ? '额度确认恢复后会自动用原会话继续' : '联网后会自动尝试补写远端等待标记，或手动核对');
    await runHooks(runner.config.hooks, 'onAlert', {
      level: 'warn',
      code: 'quota_wait',
      repo: project.repo,
      task: activeTask.id,
      conclusion: alertConclusion,
      action: alertAction,
    }, { baseDir: runner.baseDir });

    const finishedAt = formatUtcIso();
    const waitEnvelope = buildEnvelope({
      runId,
      task: activeTask.id,
      epoch: claimRes.epoch,
      status: 'quota_wait',
      role: role.id,
      pc: runner.config.pc,
      cli: adapter.name,
      model: model ?? 'default',
      effort: effortOf(model).effort ?? '',
      baseDevSha: baseSha,
      startedAt,
      filesChanged: touchedFiles.length,
      headline: alertConclusion,
      summary: alertConclusion,
      logTail: combined.slice(-1000),
    });
    writeJsonAtomic(path.join(runDir, 'envelope.json'), waitEnvelope);
    runner._writeAudit({
      event: 'run_end',
      repo: project.repo,
      task: activeTask.id,
      role: role.id,
      cli: adapter.name,
      runId,
      epoch: claimRes.epoch,
      status: 'quota_wait',
      title,
      finishedAt,
      ...(missingReason ? { reason: missingReason } : {}),
      ...(!parkRes.acquired ? { remoteUnparked: true, parkReason: parkRes.reason } : {}),
    });
    runner.activeRuns.delete(runId);
    runner._emit('run_end', { envelope: waitEnvelope });
    if (runner._started) runner.refreshQuotas(adapter.name).catch(() => {});
    return 'quota_wait';
  }

  // Hard guard for resumed runs: timeout, unconfirmed exit, preemption, login loss, network/env failures
  // MUST NEVER commit drafts, release the remote claim, finish the wait, or retry as a fresh session.
  const resumedUnsafeReason = isQuotaResume ? (
    result.timedOut ? 'resume_timeout'
      : runMeta.preempted ? 'resume_exit_unconfirmed'
      : !result.exitConfirmed ? 'resume_exit_unconfirmed'
      : errClass.kind === 'need_login' ? 'resume_need_login'
      : ['access_blocked', 'sandbox_error', 'disk_full'].includes(errClass.kind) ? 'resume_env_error'
      : errClass.retryable ? 'resume_network_error'
      : ''
  ) : '';
  if (isQuotaResume && resumedUnsafeReason) {
    if (['need_login', 'access_blocked', 'sandbox_error', 'disk_full'].includes(errClass.kind) || errClass.retryable) {
      const usageRes = runner.accountManager.recordRunUsage(adapter.name, account.id, {
        ok: false,
        authRequired: errClass.kind === 'need_login',
        outputText: combined,
        cooldownMs: errClass.cooldownMs,
        stateAccountId,
      });
      if (errClass.cooldownMs > 0 && !usageRes?.failoverTo && (!isIsolatedHomeScope || !['quota_exceeded', 'need_login'].includes(errClass.kind))) {
        runner._coolDown(adapter.name, { ...errClass, accountId: stateAccountId });
      }
    }
    const failedAtMs = result.exitConfirmed && Number.isSafeInteger(result.closedAtMs) ? result.closedAtMs : Date.now();
    const waitRun = {
      repo: project.repo,
      task: Number(activeTask.id),
      pc: runner.config.pc,
      role: role.id,
      cli: 'codex',
      model: model ?? '',
      accountId: account.id,
      runId,
      workspaceDir,
    };
    const context = {
      workspaceDir,
      accountFingerprint,
      stateAccountId,
      cliHome: effectiveCliHome,
      exit: { runId, confirmed: result.exitConfirmed, closedAtMs: result.closedAtMs },
      claimSha: claimRes.sha,
      claimExpiresAt: claimRes.claim?.expiresAt ?? null,
      epoch: claimRes.epoch,
      branch: project.branch ?? 'dev',
      taskDigest: computeTaskDigest(activeTask, project.branch ?? 'dev'),
      previousRunId: quotaWait.runId,
      reason: resumedUnsafeReason,
      failedAtMs,
    };
    protectManualWait(runner.dataDir, waitRun, context);
    const parkRes = runMeta.preempted
      ? { acquired: false, reason: 'preempted' }
      : await parkQuotaClaim(mirrorPath, activeTask.id, {
          expectedSha: claimRes.sha,
          runId,
          pc: runner.config.pc,
          role: role.id,
          sshKeyPath: project.sshKeyPath,
        });
    writeWaitState(runner.dataDir, waitRun, {
      state: 'manual',
      reason: resumedUnsafeReason,
      parkedSha: parkRes.acquired ? parkRes.sha : null,
      remoteUnparked: !parkRes.acquired,
      nextCheckAtMs: null,
    });
    // Retire superseded wait ONLY AFTER the new manual protection record is durably persisted.
    finishQuotaWait(runner.dataDir, quotaWait);

    const alertConclusion = parkRes.acquired
      ? `任务 #${activeTask.id} 续接中断（${resumedUnsafeReason}），已保护现场并转人工`
      : `任务 #${activeTask.id} 续接中断（${resumedUnsafeReason}），本地现场已保护，但远端占用未更新（请人工核对）`;
    await runHooks(runner.config.hooks, 'onAlert', {
      level: 'warn',
      code: 'quota_wait_manual',
      repo: project.repo,
      task: activeTask.id,
      conclusion: alertConclusion,
      action: '请先确认旧进程状态与原工作区改动，切勿直接从头重跑',
    }, { baseDir: runner.baseDir });

    const finishedAt = formatUtcIso();
    const waitEnvelope = buildEnvelope({
      runId,
      task: activeTask.id,
      epoch: claimRes.epoch,
      status: 'quota_wait',
      role: role.id,
      pc: runner.config.pc,
      cli: adapter.name,
      model: model ?? 'default',
      effort: effortOf(model).effort ?? '',
      baseDevSha: baseSha,
      startedAt,
      filesChanged: touchedFiles.length,
      headline: alertConclusion,
      summary: alertConclusion,
      logTail: combined.slice(-1000),
    });
    writeJsonAtomic(path.join(runDir, 'envelope.json'), waitEnvelope);
    runner._writeAudit({
      event: 'run_end',
      repo: project.repo,
      task: activeTask.id,
      role: role.id,
      cli: adapter.name,
      runId,
      epoch: claimRes.epoch,
      status: 'quota_wait',
      reason: resumedUnsafeReason,
      title,
      finishedAt,
      ...(!parkRes.acquired ? { remoteUnparked: true, parkReason: parkRes.reason } : {}),
    });
    runner.activeRuns.delete(runId);
    runner._emit('run_end', { envelope: waitEnvelope });
    return 'quota_wait';
  }

  fs.rmSync(path.join(workspaceDir, QUESTION_FILE), { force: true });

  const transientFails = runner._transientFails.get(taskKey) ?? 0;
  if (!errClass.retryable && !result.timedOut) runner._transientFails.delete(taskKey);
  let status = 'done';
  let usageRes = null;
  // The old conversation may be gone (cleaned up, or made on another version): start a new one, keep the files.
  // NEVER silently fall back to a fresh session for an explicit quota-resume run.
  const lostSession = !isQuotaResume && Boolean(continued) && errClass.kind === 'unknown' && Date.now() - Date.parse(startedAt) < 60_000;
  const didNothing = result.code === 0 && errClass.kind === 'ok' && !question && touchedFiles.length === 0 && !String(parsedOut.summary ?? '').trim();
  if (runMeta.preempted) status = 'aborted';
  else if (['connection_lost', 'no_progress'].includes(runMeta.guardTripped?.code) && !question) {
    // The tool hung or lost its own service, often with the work already in the files: it starts again with files and
    // conversation kept. A silent tool gets one more round, a lost line two; both count towards the same limit.
    const lostLine = runMeta.guardTripped.code === 'connection_lost';
    const again = transientFails < (lostLine ? MAX_TRANSIENT_RETRIES : 1);
    const name = adapter.displayName || adapter.name;
    const what = lostLine ? `${name} 连不上它自己的服务` : `${name} ${runMeta.guardTripped.minutes} 分钟没有动静`;
    status = again ? 'env_error' : 'blocked';
    const conclusion = again ? (lostLine ? `${what}，过一会儿接着做` : `${what}，接着上次的再做一次`)
      : lostLine ? `${what}，试了 ${transientFails + 1} 次` : `${what}，做了 ${transientFails + 1} 次都这样`;
    errClass = { kind: lostLine ? 'network_error' : 'stalled', retryable: lostLine, cooldownMs: lostLine ? 2 * 60_000 : 0, conclusion, action: again ? '不用管，它会接着做' : runMeta.guardTripped.action };
    if (again) {
      runner._transientFails.set(taskKey, transientFails + 1);
      if (lostLine) runner._coolDown(adapter.name, errClass);
    } else runner._transientFails.delete(taskKey);
  }
  else if (runMeta.guardTripped) {
    status = 'blocked';
    errClass.conclusion = runMeta.guardTripped.conclusion;
    errClass.action = runMeta.guardTripped.action;
    runner._transientFails.delete(taskKey);
  }
  else if (result.timedOut) {
    // Long work goes on where it stopped: files and conversation are kept for the next run.
    const hours = Math.round(maxRunMs / 360_000) / 10;
    const again = transientFails < MAX_TRANSIENT_RETRIES;
    status = again ? 'env_error' : 'blocked';
    errClass.conclusion = again ? `做了 ${hours} 小时还没做完，成果留着，马上接着做` : `每次最多做 ${hours} 小时，做了 ${transientFails + 1} 次还没做完，要拆小一点`;
    errClass.action = '不用管，它会接着做';
    if (again) runner._transientFails.set(taskKey, transientFails + 1);
    else runner._transientFails.delete(taskKey);
  }
  else if (['quota_exceeded', 'need_login', 'access_blocked', 'sandbox_error', 'disk_full'].includes(errClass.kind)) {
    status = 'env_error';
    usageRes = runner.accountManager.recordRunUsage(adapter.name, account.id, {
      ok: false,
      rateLimited: errClass.kind === 'quota_exceeded',
      authRequired: errClass.kind === 'need_login',
      outputText: combined,
      cooldownMs: errClass.cooldownMs,
      stateAccountId,
    });
    if (errClass.cooldownMs > 0 && !usageRes?.failoverTo && (!isIsolatedHomeScope || !['quota_exceeded', 'need_login'].includes(errClass.kind))) {
      runner._coolDown(adapter.name, { ...errClass, accountId: stateAccountId });
    }
  } else if (didNothing) {
    // Some tools end with "success" when they were refused something on the way. That is not a finished task.
    const again = transientFails < MAX_TRANSIENT_RETRIES;
    status = again ? 'env_error' : 'blocked';
    const why = /auto-denied|"denied_actions"/.test(combined) ? 'AI 想做一件没有权限的事，被拦下就停了' : 'AI 没改文件，也没说做了什么';
    errClass.conclusion = again ? `${why}，会重新做` : `${why}，做了 ${transientFails + 1} 次都这样`;
    errClass.action = again ? '不用管，它会重新做' : '换一个 AI 做，或把要求写具体一点';
    if (again) runner._transientFails.set(taskKey, transientFails + 1);
  } else if (lostSession) {
    status = 'env_error';
    errClass.conclusion = '接不上原来的会话，马上重新开一个';
  } else if (errClass.retryable && transientFails < MAX_TRANSIENT_RETRIES) {
    // Network or AI service outage: give the task back and let the next check start it again.
    status = 'env_error';
    runner._transientFails.set(taskKey, transientFails + 1);
    runner._coolDown(adapter.name, errClass);
  } else if (errClass.retryable) {
    status = 'blocked';
    runner._transientFails.delete(taskKey);
    errClass.conclusion = `${errClass.conclusion}，试了 ${transientFails + 1} 次都没成`;
  } else if (result.code !== 0) {
    status = 'blocked';
    runner.accountManager.recordRunUsage(adapter.name, account.id, { ok: false, outputText: combined, stateAccountId });
  } else {
    runner.accountManager.recordRunUsage(adapter.name, account.id, { ok: true, outputText: combined, stateAccountId });
  }

  // Conflict markers left in place are not finished work: it goes round again, like a run that did nothing.
  const clashing = unresolvedConflicts(workspaceDir, restored.conflicts);
  if (clashing.length && status === 'done' && !question) {
    const again = transientFails < MAX_TRANSIENT_RETRIES;
    status = again ? 'env_error' : 'blocked';
    const why = `和别人刚合并的改动还没合好（${clashing.slice(0, 3).join('、')} 里留着冲突标记）`;
    errClass.conclusion = again ? `${why}，会重新做` : `${why}，做了 ${transientFails + 1} 次都这样`;
    errClass.action = again ? '不用管，它会接着做' : '换一个 AI 做';
    if (again) runner._transientFails.set(taskKey, transientFails + 1);
    else runner._transientFails.delete(taskKey);
  }

  let heldBack = false;
  if (['done', 'blocked'].includes(status)) {
    const held = dropWorkflowEdits(workspaceDir, baseSha);
    if (held.files.length) {
      heldBack = true;
      fs.writeFileSync(path.join(runDir, 'workflow-edits.patch'), held.patch);
      touchedFiles = touchedFiles.filter(f => !held.files.includes(f));
      status = 'blocked';
      errClass.conclusion = `它改了 GitHub 自动流程（${held.files.slice(0, 3).join('、')}），这部分没交上去`;
      errClass.action = '自动流程能动用仓库的权限，要改得你自己改；其他成果都留着';
    }
  }
  const stats = getDiffStats(workspaceDir, baseSha);
  const lfsCheck = verifyLfsTracked(workspaceDir, touchedFiles);
  if (!lfsCheck.ok && status !== 'aborted') status = 'blocked';

  if (question && ['done', 'blocked'].includes(status)) {
    status = 'blocked';
    if (questionsAsked(task.note) >= MAX_QUESTIONS) {
      errClass.conclusion = `问了 ${MAX_QUESTIONS} 次还有没定的：${question.text}`;
    } else {
      try {
        await retryOffline(() => askPlanTask({
          repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', id: task.id, sshKeyPath: project.sshKeyPath,
          question: question.text, options: question.options, role: role.id, pc: runner.config.pc, cli: adapter.name,
          level: isGmRole(role) ? 'user' : isLeadRole(role) ? 'gm' : 'lead',
        }));
        status = 'asked';
      } catch {
        errClass.conclusion = `有事要定，但没能写进任务表：${question.text}`;
      }
    }
  }

  let unsent = false;
  let localTestExitCode = null;
  const testCmd = role.testCommand;
  if (status === 'done' && Array.isArray(testCmd) && testCmd.length > 0) {
    // The tests are the project's own code, changed by the AI just now: same isolation as the AI.
    const test = wrapSandbox(testCmd[0], testCmd.slice(1), sandboxOpts);
    const tRes = await holdLease(() => during(() => spawnProcess(test.cmd, test.args, {
      cwd: workspaceDir,
      env: withoutAiKeys(env, extraEnv),
      timeoutMs: 15 * 60_000,
      onSpawn: (_pid, stopFn) => { runMeta.kill = stopFn; },
    })));
    localTestExitCode = tRes.code;
    if (runMeta.preempted) status = 'aborted';
    else if (tRes.code !== 0) status = 'blocked';
  }

  const said = withoutLocalPaths(scrubKeys(parsedOut.summary), [workspaceDir]).replaceAll(os.homedir(), '~');
  const envelope = buildEnvelope({
    runId,
    task: task.id,
    epoch: claimRes.epoch,
    status,
    role: role.id,
    pc: runner.config.pc,
    cli: adapter.name,
    model: model ?? 'default',
    effort: effortOf(model).effort ?? '',
    baseDevSha: baseSha,
    startedAt,
    filesChanged: stats.filesChanged || touchedFiles.length,
    insertions: stats.insertions,
    deletions: stats.deletions,
    localTestCmd: Array.isArray(testCmd) ? testCmd.join(' ') : '',
    localTestExitCode,
    headline: scrubKeys(((question || result.timedOut || runMeta.guardTripped) && errClass.conclusion)
      || (!lfsCheck.ok && `图片没按大文件存，先没合并（${lfsCheck.error ? 'Git LFS 用不了，点“补上基础工具”' : `${lfsCheck.untracked.length} 张不在 .gitattributes 的 lfs 规则里`}）`)
      || ((status === 'env_error' || heldBack || clashing.length) && errClass.conclusion)
      || pickHeadline(said, { preferTail: status === 'blocked' })
      || (errClass.conclusion ?? '')),
    summary: said || scrubKeys(errClass.conclusion),
    risks: [
      ...(!lfsCheck.ok ? [`Media files not tracked by Git LFS: ${lfsCheck.untracked.join(', ')}`] : []),
      ...(runMeta.guardTripped ? [scrubKeys(`Guard tripped (${runMeta.guardTripped.code}): ${runMeta.guardTripped.detail}`)] : []),
    ],
    title: activeTask.title,
    taskSource: source.name,
    // The raw output stays in output.log on this computer: this file becomes part of the repository's history.
    artifacts: touchedFiles.filter(f => /\.(png|mp4)$/i.test(f)),
    evidence: {
      touchedFiles,
      filesChanged: stats.filesChanged || touchedFiles.length,
      insertions: stats.insertions,
      deletions: stats.deletions,
      localTestCmd: Array.isArray(testCmd) ? testCmd.join(' ') : '',
      localTestExitCode,
      artifacts: touchedFiles.filter(f => /\.(png|mp4)$/i.test(f)),
      skillsApplied: matchedSkills.map(s => s.id),
    },
  });
  const hmacSecret = process.env.ENVELOPE_HMAC_SECRET || runner.config.envelopeHmacSecret || '';
  if (hmacSecret) {
    envelope.signature = signEnvelope(envelope, hmacSecret);
  }
  writeJsonAtomic(path.join(runDir, 'envelope.json'), envelope);

  const commitWork = () => {
    const envGit = sshEnv(project.sshKeyPath);
    // Once more: the project's own tests ran after the first look.
    dropWorkflowEdits(workspaceDir, baseSha);
    gitExec(workspaceDir, ['commit', '-q', '--allow-empty', '-m', `task(${task.id}): ${status} [run:${runId}]`], { env: envGit });
  };
  // Quota-saving routing: env_error / aborted / asked DO NOT push task/* (0 Actions minutes!)
  if (['env_error', 'aborted', 'asked'].includes(status)) {
    if (status !== 'aborted' && touchedFiles.length) {
      try { commitWork(); } catch { /* the conversation can still go on */ }
    }
    // A replacement may already own this ref, even with the same epoch.
    await giveBack(claimRes.sha);
    if (isQuotaResume && status === 'asked') {
      finishQuotaWait(runner.dataDir, quotaWait);
    }
    const answerable = (project.roles ?? []).some(r => isLeadRole(r) || isGmRole(r));
    if (status !== 'asked' || !answerable) {
      const alertPayload = {
        level: status === 'asked' ? 'warn' : 'bad',
        code: status,
        repo: project.repo,
        task: task.id,
        conclusion: status === 'asked' ? `任务 #${task.id} 有事要你定` : errClass.conclusion ?? status,
        action: status === 'asked' ? question.text : errClass.action ?? '检查本机运行环境',
      };
      await runHooks(runner.config.hooks, 'onAlert', alertPayload, { baseDir: runner.baseDir });
      runner.sendAlertWebhook?.(alertPayload);
    }
  } else {
    writeJsonAtomic(path.join(workspaceDir, ENVELOPE_FILENAME), envelope);
    commitWork();
    const handover = {
      workspaceDir, branch: branchName, sha: gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim(),
      sshKeyPath: project.sshKeyPath, lfs: lfsCheck.lfs, repo: project.repo, task: task.id, runId,
    };
    try {
      await holdLease(() => pushTaskBranch(handover));
      if (isQuotaResume) finishQuotaWait(runner.dataDir, quotaWait);
    } catch {
      unsent = true;
      enqueuePush(runner.queueFile, {
        ...handover,
        ...(isQuotaResume ? { finishQuotaWait: { repo: quotaWait.repo, task: quotaWait.task, runId: quotaWait.runId } } : {}),
      });
    }
  }

  const lastSession = lostSession ? null : result.sessionId ?? sessionId ?? parsedOut.sessionId ?? null;
  if (status !== 'aborted' && (lastSession || touchedFiles.length)) {
    const sha = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
    rememberSession(runner.dataDir, taskKey, {
      role: role.id, cli: adapter.name, accountId: account.id, model, sessionId: lastSession, runId, sha: sha === baseSha ? null : sha,
      ...(clashing.length ? { conflicts: clashing, from: earlier?.from ?? earlier?.sha } : {}),
    });
  } else if (status !== 'aborted') {
    forgetSession(runner.dataDir, taskKey);
  }

  if (['done', 'blocked'].includes(status)) runner._forgetRecovered?.(project.repo, task.id);
  await runHooks(runner.config.hooks, 'afterRun', { envelope }, { baseDir: runner.baseDir });
  runner._writeAudit({ event: 'run_end', repo: project.repo, task: task.id, role: role.id, cli: adapter.name, runId, status, title, finishedAt: envelope.finishedAt, ...(usage ? { usage } : {}), ...(status === 'env_error' ? { error: errClass.conclusion } : {}) });
  if (!['env_error', 'aborted', 'asked'].includes(status)) {
    // Handed over: GitHub is checking and merging it. The next read of plan.md replaces runner.
    runner.tasksCache = runner.tasksCache.map(t => (t.repo === project.repo && t.id === task.id
      ? { ...t, status: 'running', phase: unsent ? 'unsent' : 'merging', doer: `${role.id}@${runner.config.pc}` }
      : t));
    runner._watchMerge(project.repo, task.id);
  }
  runner._emit('run_end', { envelope });
  if (runner._started) runner.refreshQuotas(adapter.name).catch(() => {});
  return lostSession || (result.timedOut && status === 'env_error') ? 'retry' : status;
}
