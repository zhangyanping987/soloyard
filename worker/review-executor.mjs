// A single review or answer, using the same runner and lease bookkeeping.
import fs from 'node:fs';
import path from 'node:path';
import { buildReviewPrompt, LEVEL_LABELS, readRemember, resolveReview, REVIEW_FILE, secondaryReviewer, secondaryStage } from './lib/ai-review.mjs';
import { resolveAccountScopeId } from './lib/accounts.mjs';
import { isCliDisabled } from './lib/config-store.mjs';
import { selectAvailableCli } from './lib/scheduler.mjs';
import { launchCli } from './lib/doctor.mjs';
import { reviewPlanTask } from './lib/tasks-cli.mjs';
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
    return tests ? { tests, text } : null;
  } catch { return null; }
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
  try {
    const workspaceDir = role.workspaceDir ?? path.join(runner.workspacesDir, `${project.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${role.id}`);
    await prepareRoleWorkspace(mirrorPath, workspaceDir, `review/${level}-${task.id}`, {
      baseBranch: project.branch ?? 'dev', lfsSkipSmudge: project.lfsSkipSmudge !== false, ...git,
    });
    const has = f => fs.existsSync(path.join(workspaceDir, f));
    const answerFile = path.join(workspaceDir, REVIEW_FILE);
    const base = gitExec(workspaceDir, ['rev-parse', 'HEAD']).trim();
    const commits = gitExec(workspaceDir, ['log', '-F', `--grep=task(${task.id}):`, '--format=%h', '-n', '4']).trim().split('\n').filter(Boolean);
    const stat = commits.length ? gitExec(workspaceDir, ['show', '--stat=100', '--format=%h %s', ...commits, '--', '.', `:(exclude)${ENVELOPE_FILENAME}`]).slice(0, 2500) : '';
    const pictures = asked ? [] : await pullPictures(workspaceDir, commits, git).catch(() => []);
    const memory = runner._readMemory(workspaceDir);
    const specFile = source.specPath(task.id);
    const title = buildSessionTitle(project, { ...task, title: `${task.question ? '回答' : '验收'} ${task.title}` });
    const runDir = path.join(runner.runtimeDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const envObj = asked ? null : deliveredEnvelope(workspaceDir, commits[0]);
    const evidence = asked ? '' : formatEvidenceForReview(envObj?.evidence);
    const merged = asked ? null : mergeTests(workspaceDir, task.id, commits[0]);
    const matchedSkills = asked ? [] : matchSkillsForTask({
      skills: loadReusableSkills(runner.config, { baseDir: runner.baseDir }),
      role,
      task,
    });
    const skills = asked ? '' : formatSkillsPrompt(matchedSkills);
    const attempt = async ({ adapter: selected, bin }, fallback = false) => {
      const cli = selected.name;
      const sameCli = cli === role.cli;
      const useReviewModel = reviewPolicy.reviewerModel && cli === (reviewPolicy.reviewerCli || role.cli);
      const roleForModel = useReviewModel ? { ...role, cli, model: reviewPolicy.reviewerModel } : role;
      const { model, source: modelSource } = resolveModelPolicy({ config: runner.config, project, role: roleForModel, adapter: selected });
      const roleEffort = useReviewModel && reviewPolicy.reviewerEffort ? { ...roleForModel, effort: reviewPolicy.reviewerEffort } : roleForModel;
      const { effort } = resolveEffort({ config: runner.config, role: roleEffort, adapter: selected, info: runner.cliInfo?.(cli), model: model ?? '' });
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
            level, project, task, commits, stat, pictures,
            specPath: specFile && has(specFile) ? specFile : null,
            guideFiles: ['AGENTS.md', 'CLAUDE.md', 'docs/lead.md'].filter(has),
            cli, pc: runner.config.pc, memory: memoryPrompt(memory), canRemember: Boolean(memory?.enabled),
            ...(asked ? {} : { evidence, skills, merged }),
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
    if (!asked && secondaryStage(task.note) && decision.verdict === 'escalate') decision.verdict = 'user';
    if (decision.verdict === 'accept') {
      const next = secondaryReviewer(task, reviewPolicy, level);
      if (next) {
        decision = { verdict: next === 'user' ? 'user' : 'secondary', secondaryReviewer: next, note: `初验完成，请复核。${decision.note}` };
        remember = null;
      }
    }
  } finally {
    // Before the verdict is written: work sent back can then be picked up at once.
    const released = await releaseClaim(mirrorPath, task.id, { ...git, expectedSha: claim.sha });
    if (!released) throw new Error('任务已由其他人接手，本次验收结论不写入');
  }
  const reviewer = `${LEVEL_LABELS[level]} AI ${role.id}@${runner.config.pc}`;
  let out;
  try {
    out = await retryOffline(() => reviewPlanTask({
      repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', id: task.id, reviewer, onlyWaiting: true, expectedNote: task.note, ...decision, ...git,
    }));
  } catch (err) {
    if (err?.code !== 'ALREADY_REVIEWED') throw err;
    runner._writeAudit({ event: 'review_skipped', source: 'ai', repo: project.repo, task: task.id, title: task.title, verdict: decision.verdict, reviewer, runId, note: decision.note ?? '' });
    return 1_000;
  }
  runner._writeAudit({ event: 'task_review', source: 'ai', repo: project.repo, task: task.id, title: out.title, verdict: out.verdict, reviewer, runId });
  if (remember) {
    // Worth having, never worth failing a verdict over.
    await saveMemoryChange({
      repo: project.repo, url: project.url ?? null, branch: project.branch ?? 'dev', ...git, by: reviewer,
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
