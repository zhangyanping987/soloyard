// A single review or answer, using the same runner and lease bookkeeping.
import fs from 'node:fs';
import path from 'node:path';
import { buildBatchReviewPrompt, buildReviewPrompt, evaluateLowRiskAutoAccept, LEVEL_LABELS, parseNumstat, readRemember, resolveBatchReview, resolveReview, REVIEW_FILE, secondaryReviewer, secondaryStage } from './lib/ai-review.mjs';
import { resolveAccountScopeId } from './lib/accounts.mjs';
import { isCliDisabled } from './lib/config-store.mjs';
import { selectAvailableCli } from './lib/scheduler.mjs';
import { launchCli } from './lib/doctor.mjs';
import { reviewPlanTask, reviewPlanTasksBatch } from './lib/tasks-cli.mjs';
import { buildAnswerPrompt, resolveAnswer } from './lib/questions.mjs';
import { ENVELOPE_FILENAME, formatEvidenceForReview } from './lib/envelope.mjs';
import { formatSkillsPrompt, loadReusableSkills, matchSkillsForTask } from './lib/skills.mjs';
import { TESTS_LINE } from './lib/local-merge.mjs';
import { gitExec, prepareRoleWorkspace, pullPictures, releaseClaim, retryOffline, tryClaim } from './lib/git-engine.mjs';
import { runHooks } from './lib/hooks.mjs';
import { resolveEffort, resolveModelPolicy } from './lib/model-policy.mjs';
import { memoryPrompt, saveMemoryChange } from './lib/memory.mjs';
import { buildSessionTitle, withSessionTitle } from './lib/roles.mjs';
import { readJsonSafe } from './lib/state.mjs';

// Recheck after Git I/O, excluding only our own reserved slot. Never use another
// CLI's preferred account to bypass a cooldown, even when account IDs coincide.
function availableReviewer(runner, role, names, runId) {
  const activeRuns = [...runner.activeRuns.values()].filter(r => r.runId !== runId);
  for (const cli of names) {
    if (!cli || isCliDisabled(runner.config, cli)) continue;
    const selected = selectAvailableCli({
      role: { cli, accountId: cli === role.cli ? role.accountId : null },
      adapters: runner.adapters, doctorClis: runner.doctorReport?.clis ?? [],
      disabledClis: runner.config.disabledClis, cliCooldowns: runner.cliCooldowns,
      quotaPolicy: runner.config.quotaPolicy, activeRuns,
    });
    if (selected) return selected;
  }
  return null;
}

// Trying again later is all it takes, so this must not count as one of the AI's failed attempts.
function toolNotReady({ conclusion, cooldownMs = 0 }) {
  return Object.assign(new Error(cooldownMs > 0 ? `${conclusion}，恢复后会自动再验` : conclusion), { toolNotReady: true, retryMs: cooldownMs });
}

// The handover file is taken out again when the work is merged, so it is read from the task's own latest commit.
export function deliveredEnvelope(dir, commit) {
  if (commit) {
    try { return JSON.parse(gitExec(dir, ['show', `${commit}:${ENVELOPE_FILENAME}`])); } catch { /* an older kind of delivery */ }
  }
  return readJsonSafe(path.join(dir, ENVELOPE_FILENAME), null);
}

// What the merge computer wrote about its tests. Only the merge commits on the branch itself are believed: whatever an AI
// writes in its own commits comes in on the side. And only the merge that brought in the latest round counts.
export function mergeTests(dir, taskId, commit) {
  if (!commit) return null;
  try {
    const log = gitExec(dir, ['log', '--first-parent', '-F', `--grep=(task #${Number(taskId)}) [auto-merge]`, '-n', '5', '--format=%H%x00%B%x01']);
    const subject = new RegExp(`^Merge task/${Number(taskId)}-e\\d+ \\(task #${Number(taskId)}\\) \\[auto-merge\\]$`);
    const found = log.split('\x01').map(e => e.trim().split('\x00')).find(([, message]) => subject.test(String(message).split('\n')[0]));
    if (!found) return null;
    const [sha, message] = found;
    gitExec(dir, ['merge-base', '--is-ancestor', commit, `${sha}^2`]);
    const [, ...rest] = message.trim().split('\n');
    const text = rest.join('\n').trim();
    const tests = Object.keys(TESTS_LINE).find(k => text.startsWith(TESTS_LINE[k]));
    return tests ? { tests, text, sha } : null;
  } catch { return null; }
}

function resolveReviewerModelAndEffort(runner, project, role, level, reviewPolicy, selected) {
  const cli = selected.name;
  const tiered = reviewPolicy?.tieredReview;
  const useL1 = tiered?.enabled === true && level === 'lead' && tiered.l1Cli && cli === tiered.l1Cli;
  const useReviewModel = !useL1 && reviewPolicy.reviewerModel && cli === (reviewPolicy.reviewerCli || role.cli);
  const roleForModel = useL1
    ? {
      ...role,
      cli,
      // When switching to a different L1 CLI, never carry over the original role's model or effort.
      ...(cli !== role.cli ? { model: '', effort: '' } : {}),
      ...(tiered.l1Model ? { model: tiered.l1Model } : {}),
    }
    : useReviewModel ? { ...role, cli, model: reviewPolicy.reviewerModel } : role;
  const { model, source: modelSource } = resolveModelPolicy({ config: runner.config, project, role: roleForModel, adapter: selected });
  const roleEffort = useL1
    ? (tiered.l1Effort ? { ...roleForModel, effort: tiered.l1Effort } : roleForModel)
    : (useReviewModel && reviewPolicy.reviewerEffort ? { ...roleForModel, effort: reviewPolicy.reviewerEffort } : roleForModel);
  const { effort } = resolveEffort({ config: runner.config, role: roleEffort, adapter: selected, info: runner.cliInfo?.(cli), model: model ?? '' });
  return { model, effort, modelSource };
}

async function collectTaskReviewData(workspaceDir, project, role, task, source, git, runner) {
  const has = f => fs.existsSync(path.join(workspaceDir, f));
  const asked = Boolean(task.question);
  const commits = gitExec(workspaceDir, ['log', '-F', `--grep=task(${task.id}):`, '--format=%h', '-n', '4']).trim().split('\n').filter(Boolean);
  const stat = commits.length ? gitExec(workspaceDir, ['show', '--stat=100', '--format=%h %s', ...commits, '--', '.', `:(exclude)${ENVELOPE_FILENAME}`]).slice(0, 2500) : '';
  const numstatRaw = (!asked && commits.length)
    ? gitExec(workspaceDir, ['show', '--numstat', '-z', '--format=', ...commits, '--', '.', `:(exclude)${ENVELOPE_FILENAME}`])
    : '';
  const diffStats = parseNumstat(numstatRaw, { nul: true });
  const pictures = asked ? [] : await pullPictures(workspaceDir, commits, git).catch(() => []);
  const specFile = source.specPath(task.id);
  const envObj = asked ? null : deliveredEnvelope(workspaceDir, commits[0]);
  const evidence = asked ? '' : formatEvidenceForReview(envObj?.evidence);
  const merged = asked ? null : mergeTests(workspaceDir, task.id, commits[0]);
  // For L0 auto-accept, inspect the COMPLETE merge diff against first parent using NUL-delimited records so untagged/older commits or exotic filenames cannot escape.
  let l0DiffStats = null;
  if (!asked && merged?.sha) {
    try {
      const mergeNumstat = gitExec(workspaceDir, ['diff', '--numstat', '-z', `${merged.sha}^1...${merged.sha}`, '--', '.', `:(exclude)${ENVELOPE_FILENAME}`]);
      l0DiffStats = parseNumstat(mergeNumstat, { nul: true });
    } catch { l0DiffStats = null; }
  }
  const matchedSkills = asked ? [] : matchSkillsForTask({
    skills: loadReusableSkills(runner.config, { baseDir: runner.baseDir }),
    role,
    task,
  });
  return {
    task,
    commits,
    stat,
    diffStats,
    l0DiffStats,
    pictures,
    specPath: specFile && has(specFile) ? specFile : null,
    evidence,
    merged,
    matchedSkills,
    skills: asked ? '' : formatSkillsPrompt(matchedSkills),
  };
}

function applySecondaryTransition(decision, task, reviewPolicy, level, { l0 = false } = {}) {
  if (!decision) return { decision: null, keepRemember: false };
  const next = { ...decision };
  if (!task.question && secondaryStage(task.note) && next.verdict === 'escalate') next.verdict = 'user';
  if (next.verdict === 'accept') {
    const sec = secondaryReviewer(task, reviewPolicy, level);
    if (sec) {
      return {
        decision: {
          verdict: sec === 'user' ? 'user' : 'secondary',
          secondaryReviewer: sec,
          note: `${l0 ? 'L0 低风险门禁初验通过' : '初验完成'}，请复核。${next.note}`,
        },
        keepRemember: false,
      };
    }
    return { decision: next, keepRemember: !l0 };
  }
  return { decision: next, keepRemember: false };
}

export async function runReview(runner, project, role, level, task, source, mirrorPath, { adapter }, runId) {
  const reviewPolicy = { ...(runner.config?.reviewPolicy ?? {}), ...(project?.reviewPolicy ?? {}) };
  const git = { sshKeyPath: project.sshKeyPath };
  const claim = await tryClaim(mirrorPath, task.id, { role: role.id, pc: runner.config.pc, runId, leaseMinutes: reviewPolicy.onFailure === 'fallback_ai' ? 50 : 30, ...git });
  // Right after a merge the worker's own lease can still be there for a moment.
  if (!claim.acquired) return 45_000;
  const asked = Boolean(task.question);
  let decision = null;
  let notReady = null; // the tool itself could not work (no quota, no login, no network): says nothing about the task
  let remember = null;
  let reviewerLabel = `${LEVEL_LABELS[level]} AI ${role.id}@${runner.config.pc}`;
  let auditSource = 'ai';
  try {
    const workspaceDir = role.workspaceDir ?? path.join(runner.workspacesDir, `${project.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${role.id}`);
    await prepareRoleWorkspace(mirrorPath, workspaceDir, `review/${level}-${task.id}`, {
      baseBranch: project.branch ?? 'dev', lfsSkipSmudge: project.lfsSkipSmudge !== false, ...git,
    });
    const has = f => fs.existsSync(path.join(workspaceDir, f));
    const answerFile = path.join(workspaceDir, REVIEW_FILE);
    const base = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
    const data = await collectTaskReviewData(workspaceDir, project, role, task, source, git, runner);
    const l0 = asked ? { eligible: false } : evaluateLowRiskAutoAccept({
      task, level, commits: data.commits, diffStats: data.l0DiffStats, pictures: data.pictures, merged: data.merged, policy: reviewPolicy,
    });
    if (l0.eligible) {
      const l0Note = `${l0.reason}。查了：${l0.checked.join('；')}`;
      ({ decision } = applySecondaryTransition({ verdict: 'accept', note: l0Note }, task, reviewPolicy, level, { l0: true }));
      reviewerLabel = '系统 L0 门禁';
      auditSource = 'l0';
      runner._writeAudit({
        event: 'review_l0_auto', repo: project.repo, task: task.id, title: task.title,
        role: role.id, files: l0.files, totalLines: l0.totalLines, runId,
      });
    } else {
      const memory = runner._readMemory(workspaceDir);
      const title = buildSessionTitle(project, { ...task, title: `${task.question ? '回答' : '验收'} ${task.title}` });
      const runDir = path.join(runner.runtimeDir, runId);
      fs.mkdirSync(runDir, { recursive: true });
      const attempt = async ({ adapter: selected, bin }, fallback = false) => {
        const cli = selected.name;
        const sameCli = cli === role.cli;
        const { model, effort, modelSource } = resolveReviewerModelAndEffort(runner, project, role, level, reviewPolicy, selected);
        const account = runner.accountManager.resolveAccount(cli, { preferredAccountId: sameCli ? role.accountId || null : null });
        const run = runner.activeRuns.get(runId);
        if (run) {
          run.pc = runner.config.pc;
          run.cli = cli;
          run.model = model ?? 'default';
          run.effort = effort ?? '';
        }
        runner._writeAudit({
          event: fallback ? 'review_fallback' : 'review_start', repo: project.repo, task: task.id, title: task.title,
          role: role.id, cli, model: model ?? '', ...(effort ? { effort } : {}), modelSource, runId, ...(asked ? { question: true } : {}),
          ...(fallback ? { fromCli: adapter.name, toCli: cli } : {}),
        });
        // clean -fd leaves ignored files and reset restores tracked files.
        // A previous answer (or one checked into the repository) is never a verdict.
        fs.rmSync(answerFile, { force: true });
        try {
          const left = { dir: workspaceDir, repo: project.repo, task: task.id, windows: [] };
          runner._leftovers?.set(runId, left);
          const from = Date.now();
          const { res } = await launchCli(selected, bin, {
            prompt: withSessionTitle(title, (asked ? buildAnswerPrompt : buildReviewPrompt)({
              level, project, task, commits: data.commits, stat: data.stat, pictures: data.pictures,
              specPath: data.specPath,
              guideFiles: ['AGENTS.md', 'CLAUDE.md', 'docs/lead.md'].filter(has),
              cli, pc: runner.config.pc, memory: memoryPrompt(memory), canRemember: Boolean(memory?.enabled),
              ...(asked ? {} : { evidence: data.evidence, skills: data.skills, merged: data.merged }),
            })),
            title, workdir: workspaceDir, timeoutMs: 20 * 60_000, config: runner.config, dataDir: runner.dataDir, model, effort,
            accountId: account.id, cliHome: (sameCli && role.cliHome) || account.cliHome || null, accountsRoot: account.accountsRoot,
            permissionMode: runner.config.permissionModes?.[cli], sshKeyPath: project.sshKeyPath,
            onSpawn: (_pid, stop) => { if (run) run.kill = stop; },
            onOutput: chunk => fs.appendFileSync(path.join(runDir, 'output.log'), chunk),
          }).finally(() => left.windows.push([from, Date.now()]));
          const answer = res.code === 0 && fs.lstatSync(answerFile, { throwIfNoEntry: false })?.isFile()
            ? readJsonSafe(answerFile) : null;
          decision = (asked ? resolveAnswer : resolveReview)(answer, {
            level, note: task.note, maxRework: reviewPolicy.maxRework, autoRework: reviewPolicy.autoRework,
          });
          if (!decision) {
            const cls = selected.classifyError(`${res.stdout}\n${res.stderr}`, res.code);
            if (cls.cooldownMs > 0 && !res.timedOut) notReady = cls;
            const stateAccountId = resolveAccountScopeId({ accountId: account.id, primaryCli: sameCli, roleCliHome: role.cliHome });
            if (cls.kind === 'quota_exceeded' && stateAccountId !== account.id) {
              runner.accountManager.recordRunUsage(cli, account.id, {
                ok: false,
                rateLimited: true,
                outputText: `${res.stdout}\n${res.stderr}`,
                cooldownMs: cls.cooldownMs || 60 * 60_000,
                stateAccountId,
              });
            } else if (cls.cooldownMs > 0) {
              runner._coolDown(cli, { ...cls, accountId: stateAccountId });
            }
            return !res.timedOut && res.code >= 0;
          }
          if (!asked && memory?.enabled && decision.verdict === 'accept') remember = readRemember(answer);
        } finally {
          if (run) run.kill = null;
          gitExec(workspaceDir, ['reset', '-q', '--hard', base]);
          gitExec(workspaceDir, ['clean', '-fdq']);
        }
      };
      const primary = availableReviewer(runner, role, [adapter.name], runId);
      if (!primary) throw toolNotReady({ conclusion: '验收工具目前不可用，请检查工具设置' });
      const mayFallback = await attempt(primary);
      const wantFallback = reviewPolicy.onFailure === 'fallback_ai'
        || (reviewPolicy.fallbackOnCooldown === true && Boolean(notReady));
      if (!decision && mayFallback && wantFallback) {
        const names = (role.fallbackClis ?? []).filter(n => n !== adapter.name);
        const alternate = availableReviewer(runner, role, names, runId);
        if (alternate) {
          notReady = null;
          await attempt(alternate, true);
        }
      }
      if (!decision) {
        if (['manual', 'fallback_ai'].includes(reviewPolicy.onFailure)) {
          decision = { verdict: 'user', note: `AI ${asked ? '回答' : '验收'}失败，请人工处理` };
        } else if (notReady) {
          throw toolNotReady(notReady);
        } else if (!runner._reviewFails.get(`${project.repo}:${task.id}`)) {
          throw new Error(`${asked ? '回答' : '验收'}的 AI 没交出结论，会再试一次`);
        } else {
          decision = { verdict: level === 'gm' ? 'user' : 'escalate', note: `AI 两次都没交出${asked ? '答案' : '验收结论'}` };
        }
      }
      const next = applySecondaryTransition(decision, task, reviewPolicy, level);
      decision = next.decision;
      if (!next.keepRemember) remember = null;
    }
  } finally {
    // Before the verdict is written: work sent back can then be picked up at once.
    const released = await releaseClaim(mirrorPath, task.id, { ...git, expectedSha: claim.sha });
    if (!released) throw new Error('任务已由其他人接手，本次验收结论不写入');
  }
  let out;
  try {
    out = await retryOffline(() => reviewPlanTask({
      repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', id: task.id, reviewer: reviewerLabel, onlyWaiting: true, expectedNote: task.note, ...decision, ...git,
    }));
  } catch (err) {
    if (err?.code !== 'ALREADY_REVIEWED') throw err;
    runner._writeAudit({ event: 'review_skipped', source: auditSource, repo: project.repo, task: task.id, title: task.title, verdict: decision.verdict, reviewer: reviewerLabel, runId, note: decision.note ?? '' });
    return 1_000;
  }
  runner._writeAudit({ event: 'task_review', source: auditSource, repo: project.repo, task: task.id, title: out.title, verdict: out.verdict, reviewer: reviewerLabel, runId });
  if (remember) {
    // Worth having, never worth failing a verdict over.
    await saveMemoryChange({
      repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', ...git, by: reviewerLabel,
      change: { action: 'propose', ...remember, source: `任务 #${task.id} ${task.title}` },
    }).catch(err => runner._writeAudit({ event: 'memory_skipped', repo: project.repo, task: task.id, error: err?.message ?? '' }));
  }
  if (decision.verdict === 'user') {
    const alertPayload = {
      level: 'warn', code: 'review_needs_user', repo: project.repo, task: task.id, conclusion: `任务 #${task.id} 要你定`, action: decision.note,
    };
    await runHooks(runner.config.hooks, 'onAlert', alertPayload, { baseDir: runner.baseDir });
    runner.sendAlertWebhook?.(alertPayload);
  }
  return 1_000;
}

export async function runReviewBatch(runner, project, role, level, tasks, source, mirrorPath, { adapter }, runId) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  if (tasks.length === 1) return runReview(runner, project, role, level, tasks[0], source, mirrorPath, { adapter }, runId);
  const reviewPolicy = { ...(runner.config?.reviewPolicy ?? {}), ...(project?.reviewPolicy ?? {}) };
  const git = { sshKeyPath: project.sshKeyPath };
  const wantFallbackPolicy = reviewPolicy.onFailure === 'fallback_ai' || reviewPolicy.fallbackOnCooldown === true;
  // Lease must outlive batch execution timeout (up to 35m), preparation, and optional fallback attempt.
  const leaseMinutes = wantFallbackPolicy ? 90 : 50;
  const claimed = [];
  const finalDecisions = new Map(); // taskId -> { task, decision, remember, reviewerLabel, auditSource }
  const ownedIds = new Set();
  const aiReviewerLabel = `${LEVEL_LABELS[level]} AI ${role.id}@${runner.config.pc}`;
  let notReady = null;
  let needAiItems = [];

  try {
    for (const task of tasks) {
      const claim = await tryClaim(mirrorPath, task.id, { role: role.id, pc: runner.config.pc, runId, leaseMinutes, ...git });
      if (claim.acquired) claimed.push({ task, claim });
    }
    if (claimed.length === 0) return 45_000;

    const workspaceDir = role.workspaceDir ?? path.join(runner.workspacesDir, `${project.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${role.id}`);
    await prepareRoleWorkspace(mirrorPath, workspaceDir, `review/${level}-batch-${claimed[0].task.id}`, {
      baseBranch: project.branch ?? 'dev', lfsSkipSmudge: project.lfsSkipSmudge !== false, ...git,
    });
    const has = f => fs.existsSync(path.join(workspaceDir, f));
    const answerFile = path.join(workspaceDir, REVIEW_FILE);
    const base = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
    const memory = runner._readMemory(workspaceDir);
    const guideFiles = ['AGENTS.md', 'CLAUDE.md', 'docs/lead.md'].filter(has);

    const collected = [];
    for (const { task } of claimed) {
      const data = await collectTaskReviewData(workspaceDir, project, role, task, source, git, runner);
      const l0 = evaluateLowRiskAutoAccept({
        task, level, commits: data.commits, diffStats: data.l0DiffStats, pictures: data.pictures, merged: data.merged, policy: reviewPolicy,
      });
      if (l0.eligible) {
        const l0Note = `${l0.reason}。查了：${l0.checked.join('；')}`;
        const { decision } = applySecondaryTransition({ verdict: 'accept', note: l0Note }, task, reviewPolicy, level, { l0: true });
        finalDecisions.set(Number(task.id), { task, decision, remember: null, reviewerLabel: '系统 L0 门禁', auditSource: 'l0' });
        runner._writeAudit({
          event: 'review_l0_auto', repo: project.repo, task: task.id, title: task.title,
          role: role.id, files: l0.files, totalLines: l0.totalLines, runId,
        });
      } else {
        collected.push(data);
      }
    }

    // Apply diff-line budget so one huge diff never crowds out a batch review.
    const maxDiffLines = Math.max(200, Math.min(5000, Math.floor(Number(reviewPolicy.batchMaxDiffLines) || 1500)));
    let accLines = 0;
    needAiItems = [];
    for (const item of collected) {
      const lines = Number(item.diffStats?.totalLines) || 0;
      if (needAiItems.length >= 1 && accLines + lines > maxDiffLines) break;
      needAiItems.push(item);
      accLines += lines;
    }

    if (needAiItems.length > 0) {
      const runDir = path.join(runner.runtimeDir, runId);
      fs.mkdirSync(runDir, { recursive: true });
      const resolvedMap = new Map();
      const attempt = async (itemsToJudge, { adapter: selected, bin }, fallback = false) => {
        const cli = selected.name;
        const sameCli = cli === role.cli;
        const isSingle = itemsToJudge.length === 1;
        const uniqueSkills = [...new Map(itemsToJudge.flatMap(i => i.matchedSkills ?? []).map(s => [s.id || s.name, s])).values()];
        const batchSkills = formatSkillsPrompt(uniqueSkills);
        const title = isSingle
          ? buildSessionTitle(project, { ...itemsToJudge[0].task, title: `验收 ${itemsToJudge[0].task.title}` })
          : `${project.repo.split('/').pop()} 批量验收 ${itemsToJudge.map(i => `#${i.task.id}`).join(',')}`.slice(0, 80);
        const { model, effort, modelSource } = resolveReviewerModelAndEffort(runner, project, role, level, reviewPolicy, selected);
        const account = runner.accountManager.resolveAccount(cli, { preferredAccountId: sameCli ? role.accountId || null : null });
        const run = runner.activeRuns.get(runId);
        if (run) {
          run.pc = runner.config.pc;
          run.cli = cli;
          run.model = model ?? 'default';
          run.effort = effort ?? '';
        }
        runner._writeAudit({
          event: fallback ? (isSingle ? 'review_fallback' : 'review_batch_fallback') : (isSingle ? 'review_start' : 'review_batch_start'),
          repo: project.repo,
          task: itemsToJudge[0].task.id,
          tasks: itemsToJudge.map(i => i.task.id),
          role: role.id, cli, model: model ?? '', ...(effort ? { effort } : {}), modelSource, runId,
          ...(fallback ? { fromCli: adapter.name, toCli: cli } : {}),
        });
        fs.rmSync(answerFile, { force: true });
        try {
          const left = { dir: workspaceDir, repo: project.repo, task: itemsToJudge[0].task.id, windows: [] };
          runner._leftovers?.set(runId, left);
          const from = Date.now();
          const prompt = withSessionTitle(title, isSingle
            ? buildReviewPrompt({
              level, project, task: itemsToJudge[0].task,
              commits: itemsToJudge[0].commits, stat: itemsToJudge[0].stat, pictures: itemsToJudge[0].pictures,
              specPath: itemsToJudge[0].specPath, guideFiles,
              cli, pc: runner.config.pc, memory: memoryPrompt(memory), canRemember: Boolean(memory?.enabled),
              evidence: itemsToJudge[0].evidence, skills: batchSkills, merged: itemsToJudge[0].merged,
            })
            : buildBatchReviewPrompt({
              level, project, items: itemsToJudge, guideFiles,
              cli, pc: runner.config.pc, memory: memoryPrompt(memory), canRemember: Boolean(memory?.enabled),
              skills: batchSkills,
            }));
          const timeoutMs = isSingle ? 20 * 60_000 : Math.min(35, 15 + itemsToJudge.length * 3) * 60_000;
          const { res } = await launchCli(selected, bin, {
            prompt, title, workdir: workspaceDir, timeoutMs,
            config: runner.config, dataDir: runner.dataDir, model, effort,
            accountId: account.id, cliHome: (sameCli && role.cliHome) || account.cliHome || null, accountsRoot: account.accountsRoot,
            permissionMode: runner.config.permissionModes?.[cli], sshKeyPath: project.sshKeyPath,
            onSpawn: (_pid, stop) => { if (run) run.kill = stop; },
            onOutput: chunk => fs.appendFileSync(path.join(runDir, 'output.log'), chunk),
          }).finally(() => left.windows.push([from, Date.now()]));
          const answer = res.code === 0 && fs.lstatSync(answerFile, { throwIfNoEntry: false })?.isFile()
            ? readJsonSafe(answerFile) : null;
          let addedThisAttempt = 0;
          if (isSingle) {
            const t = itemsToJudge[0].task;
            const d = resolveReview(answer, { level, note: t.note, maxRework: reviewPolicy.maxRework, autoRework: reviewPolicy.autoRework });
            if (d) {
              resolvedMap.set(Number(t.id), { decision: d, remember: memory?.enabled && d.verdict === 'accept' ? readRemember(answer) : null });
              addedThisAttempt = 1;
            }
          } else {
            const batchOut = resolveBatchReview(answer, {
              tasks: itemsToJudge.map(i => i.task), level, maxRework: reviewPolicy.maxRework, autoRework: reviewPolicy.autoRework,
            });
            for (const [id, entry] of batchOut.resolved.entries()) {
              if (!resolvedMap.has(id)) {
                resolvedMap.set(id, { decision: entry.decision, remember: memory?.enabled ? entry.remember : null });
                addedThisAttempt += 1;
              }
            }
          }
          if (addedThisAttempt === 0) {
            const cls = selected.classifyError(`${res.stdout}\n${res.stderr}`, res.code);
            if (cls.cooldownMs > 0 && !res.timedOut) notReady = cls;
            const stateAccountId = resolveAccountScopeId({ accountId: account.id, primaryCli: sameCli, roleCliHome: role.cliHome });
            if (cls.kind === 'quota_exceeded' && stateAccountId !== account.id) {
              runner.accountManager.recordRunUsage(cli, account.id, {
                ok: false, rateLimited: true, outputText: `${res.stdout}\n${res.stderr}`,
                cooldownMs: cls.cooldownMs || 60 * 60_000, stateAccountId,
              });
            } else if (cls.cooldownMs > 0) {
              runner._coolDown(cli, { ...cls, accountId: stateAccountId });
            }
            return !res.timedOut && res.code >= 0;
          }
          return true;
        } finally {
          if (run) run.kill = null;
          gitExec(workspaceDir, ['reset', '-q', '--hard', base]);
          gitExec(workspaceDir, ['clean', '-fdq']);
        }
      };

      const primary = availableReviewer(runner, role, [adapter.name], runId);
      if (!primary) throw toolNotReady({ conclusion: '验收工具目前不可用，请检查工具设置' });
      const mayFallback = await attempt(needAiItems, primary);
      const unresolved = needAiItems.filter(i => !resolvedMap.has(Number(i.task.id)));
      const wantFallback = reviewPolicy.onFailure === 'fallback_ai'
        || (reviewPolicy.fallbackOnCooldown === true && Boolean(notReady));
      if (unresolved.length > 0 && mayFallback && wantFallback) {
        const names = (role.fallbackClis ?? []).filter(n => n !== adapter.name);
        const alternate = availableReviewer(runner, role, names, runId);
        if (alternate) {
          notReady = null;
          await attempt(unresolved, alternate, true);
        }
      }

      for (const { task } of needAiItems) {
        const id = Number(task.id);
        const failKey = `${project.repo}:${id}`;
        const hit = resolvedMap.get(id);
        if (hit) {
          runner._reviewFails?.delete?.(failKey);
          const next = applySecondaryTransition(hit.decision, task, reviewPolicy, level);
          finalDecisions.set(id, {
            task, decision: next.decision, remember: next.keepRemember ? hit.remember : null,
            reviewerLabel: aiReviewerLabel, auditSource: 'ai',
          });
        } else if (['manual', 'fallback_ai'].includes(reviewPolicy.onFailure)) {
          finalDecisions.set(id, {
            task, decision: { verdict: 'user', note: 'AI 批量验收失败，请人工处理' },
            remember: null, reviewerLabel: aiReviewerLabel, auditSource: 'ai',
          });
        } else if (resolvedMap.size === 0 && notReady) {
          // Keep L0 decisions already computed; bubble toolNotReady only when nothing else will be committed.
          if (finalDecisions.size === 0) throw toolNotReady(notReady);
        } else if (!runner._reviewFails?.get?.(failKey)) {
          runner._reviewFails?.set?.(failKey, 1);
        } else {
          runner._reviewFails?.delete?.(failKey);
          const next = applySecondaryTransition(
            { verdict: level === 'gm' ? 'user' : 'escalate', note: 'AI 两次都没交出验收结论' },
            task, reviewPolicy, level,
          );
          finalDecisions.set(id, {
            task, decision: next.decision,
            remember: null, reviewerLabel: aiReviewerLabel, auditSource: 'ai',
          });
        }
      }
    }
  } finally {
    // Release every claim independently so one failure never leaves other tasks locked.
    for (const { task, claim } of claimed) {
      try {
        const released = await releaseClaim(mirrorPath, task.id, { ...git, expectedSha: claim.sha });
        if (released) ownedIds.add(Number(task.id));
        else runner._writeAudit({ event: 'review_skipped', source: 'ai', repo: project.repo, task: task.id, title: task.title, runId, note: '任务已由其他人接手，本次验收结论不写入' });
      } catch (err) {
        runner._writeAudit({ event: 'review_error', repo: project.repo, task: task.id, role: role.id, runId, error: `释放验收锁失败：${err?.message ?? err}` });
      }
    }
  }

  const byReviewer = new Map();
  for (const [id, entry] of finalDecisions.entries()) {
    if (!ownedIds.has(id)) continue;
    const group = byReviewer.get(entry.reviewerLabel) ?? [];
    group.push(entry);
    byReviewer.set(entry.reviewerLabel, group);
  }

  for (const [reviewerLabel, entries] of byReviewer.entries()) {
    const out = await retryOffline(() => reviewPlanTasksBatch({
      repo: project.repo,
      url: project.url ?? null,
      branch: project.branch ?? 'dev',
      reviewer: reviewerLabel,
      onlyWaiting: true,
      reviews: entries.map(e => ({
        id: e.task.id,
        expectedNote: e.task.note,
        ...e.decision,
      })),
      ...git,
    }));
    const entryById = new Map(entries.map(e => [Number(e.task.id), e]));
    for (const r of out.results ?? []) {
      const e = entryById.get(Number(r.id));
      if (!e) continue;
      if (r.skipped) {
        runner._writeAudit({ event: 'review_skipped', source: e.auditSource, repo: project.repo, task: e.task.id, title: e.task.title, verdict: e.decision.verdict, reviewer: reviewerLabel, runId, note: e.decision.note ?? '' });
        continue;
      }
      runner._writeAudit({ event: 'task_review', source: e.auditSource, repo: project.repo, task: e.task.id, title: r.title, verdict: r.verdict, reviewer: reviewerLabel, runId });
      if (e.remember) {
        await saveMemoryChange({
          repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', ...git, by: reviewerLabel,
          change: { action: 'propose', ...e.remember, source: `任务 #${e.task.id} ${e.task.title}` },
        }).catch(err => runner._writeAudit({ event: 'memory_skipped', repo: project.repo, task: e.task.id, error: err?.message ?? '' }));
      }
      if (e.decision.verdict === 'user') {
        const alertPayload = {
          level: 'warn', code: 'review_needs_user', repo: project.repo, task: e.task.id, conclusion: `任务 #${e.task.id} 要你定`, action: e.decision.note,
        };
        await runHooks(runner.config.hooks, 'onAlert', alertPayload, { baseDir: runner.baseDir });
        runner.sendAlertWebhook?.(alertPayload);
      }
    }
  }
  return 1_000;
}
