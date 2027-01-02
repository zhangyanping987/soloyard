// Production orchestration for Codex quota-wait persistence, safe reconciliation,
// pre-resume verification, and sanitized UI projection.
// Never logs or exposes thread UUIDs, account fingerprints, prompts, or raw RPC payloads.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAccountScopeId } from './accounts.mjs';
import { loadCliEnv } from './cli-auth.mjs';
import { probeCodexRecovery } from './codex-probe.mjs';
import {
  gitExec,
  isValidGitWorktree,
  listActiveClaims,
  parkQuotaClaim,
  readClaim,
  resumeQuotaClaim,
  switchWorktreeBranchLossless,
} from './git-engine.mjs';
import { inspectModelSelection, normalizeModelProfile, resolveModelPolicy } from './model-policy.mjs';
import { sanitizeEnv, taskWantsGpu } from './platform.mjs';
import { pluginAllows, pluginOf } from './plugins.mjs';
import { quotaWaitFile, quotaWaitKey, reserveCodexResume } from './quota-wait.mjs';
import { formatUtcIso, readJsonSafe, writeJsonAtomic } from './state.mjs';

export const DEFAULT_RECHECK_INTERVAL_MS = 60_000;
export const MAX_BACKOFF_MS = 15 * 60_000;
export const MAX_QUOTA_RESUME_ATTEMPTS = 5;

const QUOTA_WAITS_DIR = 'quota-waits';
const MAX_SAMPLE_AGE_MS = 30_000;
const VALID_LIMIT_ID = /^[a-z][a-z0-9_-]{0,79}$/;

const STRICT_QUOTA_PATTERNS = [
  /quota.{0,40}(?:exceed|reach|exhaust|insufficient|used up)/i,
  /(?:exceed|reach|exhaust|insufficient|out of).{0,40}quota/i,
  /\binsufficient_quota\b/i,
  /rate.?limit(?:ed|[_ ]exceeded|[_ ]reached)/i,
  /too many requests/i,
  /\busage[_ ]limit[_ ](?:exceeded|reached|hit)\b/i,
  /(?:hit|reached).{0,24}(?:usage|spend).{0,12}limit/i,
  /usage limit.{0,20}(?:exceeded|reached|exhausted)/i,
  /insufficient.{0,30}(?:credit|balance)/i,
  /out of (?:usage|credits)/i,
  /(?:额度|积分|余额).{0,6}(?:不足|用完|耗尽|用尽|不够|受限|超限|已达)/,
  /(?:超出|用完|耗尽|达到).{0,6}(?:额度|积分|余额)/,
];

const REASON_MESSAGES = {
  parked: ['正在等待 Codex 额度恢复后自动续接', '恢复后将沿用原工作区和原会话继续'],
  park_pending: ['已暂停本地任务，但远端占用还没更新成功，其他电脑暂时未被阻止', '联网后会自动补写远端等待标记，或手动检查该任务'],
  offline: ['暂时连不上远端仓库，稍后会重试检查', '恢复联网后自动继续核对'],
  sample_unavailable: ['暂时读取不到 Codex 实时额度，不会提前续接', '确认 Codex 登录状态正常，稍后会自动重试'],
  identity_mismatch: ['当前 Codex 账号与原任务不一致，已停止自动续接', '请切回原账号，或由人工核对后放开任务'],
  stale_sample: ['额度读数不够新鲜，已推迟续接', '稍后会自动重新探测实时额度'],
  replayed_sample: ['额度读数未更新，已推迟续接', '稍后会自动重新探测实时额度'],
  missing_bucket: ['额度返回缺少必要窗口，不会提前续接', '等待下次自动探测，或手动核对'],
  invalid_window: ['额度窗口信息异常，不会提前续接', '等待下次自动探测，或手动核对'],
  limit_reached: ['Codex 额度仍未恢复', '等待额度窗口恢复后自动续接'],
  expired_window: ['额度窗口刚过边界，等待新读数确认', '稍后会自动重新探测'],
  exit_unconfirmed: ['未能确认原 Codex 进程已完全退出，已转人工保护', '确认旧进程已结束后，再在看板核对处理'],
  workspace_changed: ['原工作区目录已被替换或基准已变，已保护现场并转人工', '请核对原目录里的改动后再决定是否放开'],
  base_changed: ['远端分支基准已变化，无法安全直接续接，已转人工', '请人工核对改动并决定合并或重做'],
  task_changed: ['任务内容、依赖或状态已变化，已停止自动续接', '请核对任务表变化后再决定是否放开'],
  plan_paused: ['项目任务表已暂停领新任务，等待恢复', '解除暂停后自动继续检查'],
  claim_lost_or_changed: ['远端任务占用已失效或被其他操作替换，已转人工', '请先核对任务是否已在别处处理，再决定是否放开本地保护'],
  resume_cas_failed: ['续接前切换远端占用失败，已保留现场并转人工', '请核对远端占用状态后再处理'],
  post_cas_failed: ['续接前二次校验未通过，已保留现场并转人工', '请核对工作区、暂停状态和任务表后再处理'],
  already_reserved: ['本次续接已被预留或曾中断，为防重复执行已转人工', '请先确认旧进程状态和改动，再由人工决定'],
  checking: ['正在检查是否满足续接条件', '无需重复操作'],
  session_missing: ['未获取到原会话证据，无法自动续接，已保护现场', '请人工查看原工作区改动并决定后续步骤'],
  identity_missing: ['未能读取账号身份指纹，无法自动续接，已保护现场', '请确认 Codex 登录态正常后人工处理'],
  model_missing: ['未确定实际执行的模型，无法自动续接，已保护现场', '请配置明确的模型后人工处理'],
  max_attempts_reached: ['已达到自动续接次数上限，已保护现场并转人工', '请检查额度消耗与任务进度后手动处理'],
  switch_disabled: ['自动续接开关已关闭，已保留未完成改动', '重新开启开关或人工处理后才会继续'],
  config_changed: ['当前岗位模型或账号与原任务不一致，已停止自动续接', '请恢复原设置或人工处理'],
  park_network_error: ['断网未能把等待状态写到远端，其他电脑暂时未被阻止', '联网后会自动尝试补写远端等待标记'],
  park_cas_lost: ['未能将远端占用转为等待状态（占用已变化），已转人工', '请核对远端任务归属，再决定是否清理本地保护'],
  park_lease_expired: ['未能将远端占用转为等待状态（原占用已过期），已转人工', '请核对是否有其他电脑接手该任务'],
  park_quota_owner_changed: ['远端占用所有者已变化，已转人工保护现场', '请核对远端任务状态'],
  park_quota_claim_error: ['写入远端等待状态失败，已转人工保护现场', '请检查能不能连上存代码的地方、有没有权限，再人工核对'],
  corrupt_record: ['本地等待记录损坏，已阻止覆盖原工作区', '请先备份相关工作区目录，再人工清理损坏记录'],
  resume_timeout: ['续接执行超时，未能确认旧进程已彻底结束，已保护现场并转人工', '请先确认本机没有残留 Codex 进程，再核对原工作区改动后决定后续操作'],
  resume_exit_unconfirmed: ['续接进程退出状态不明，已保护现场并转人工', '请确认旧进程已退出并核对工作区改动后再处理'],
  resume_need_login: ['续接时登录已失效，已保护现场并转人工', '请重新登录 Codex 后核对工作区状态再决定继续或放开'],
  resume_network_error: ['续接时遇到网络或服务异常，已保护现场并转人工', '请确认网络恢复并核对工作区状态后再处理'],
  resume_env_error: ['续接时运行环境异常，已保护现场并转人工', '请检查本机环境并核对原工作区改动后再处理'],
};

export function describeQuotaWaitReason(reason = '', status = 'waiting') {
  const key = REASON_MESSAGES[reason] ? reason : (status === 'park_pending' ? 'park_pending' : 'parked');
  const [reasonText, manualAction] = REASON_MESSAGES[key];
  return { reasonText, manualAction };
}

export function canUseCodexQuotaResume({ config, adapter, source, intervention = '' } = {}) {
  if (config?.quotaPolicy?.resumeCodex !== true) return false;
  if (adapter?.name !== 'codex' || adapter?.builtin !== true) return false;
  if (source?.name !== 'markdown-plan') return false;
  if (String(intervention ?? '').trim()) return false;
  const plugin = pluginOf('codex');
  if (plugin && !pluginAllows(config, plugin.id, 'quota')) return false;
  return true;
}

export function buildTaskExecutionEnv({ runner, project, role, task, adapter, workspaceDir }) {
  const primaryCli = !role.cli || role.cli === adapter.name;
  const account = runner.accountManager.resolveAccount(adapter.name, {
    preferredAccountId: (primaryCli && role.accountId) || null,
  });
  const effectiveCliHome = (primaryCli && role.cliHome) || account.cliHome || null;
  const stateAccountId = resolveAccountScopeId({ accountId: account.id, primaryCli, roleCliHome: role?.cliHome });
  const sharedCaches = runner.config.sharedCaches ?? null;
  const extraEnv = loadCliEnv(runner.dataDir, adapter.name, account.id);
  const env = sanitizeEnv(process.env, { cliHome: effectiveCliHome, extra: extraEnv, sharedCaches });
  const sandboxOpts = {
    workdir: workspaceDir,
    cliHome: effectiveCliHome,
    accountsRoot: account.accountsRoot,
    useBwrap: runner.config.useBwrap !== false,
    sandboxBackend: runner.config.sandboxBackend ?? 'auto',
    containerConfig: runner.config.containerSandbox ?? null,
    sharedCaches,
    extraConfigDirs: [...(runner.config.sandboxExtraConfigDirs ?? []), ...(adapter.configDirs ?? [])],
    extraShareDirs: [...(runner.config.sandboxExtraShareDirs ?? []), ...(adapter.shareDirs ?? [])],
    disabledClis: runner.config.disabledClis ?? [],
    hideDirs: runner.config.sandboxHideDirs ?? [],
    activeCli: adapter.name,
    gpu: taskWantsGpu(task, role),
  };
  return { primaryCli, account, effectiveCliHome, stateAccountId, sharedCaches, extraEnv, env, sandboxOpts };
}

export function computeTaskDigest(task = {}, branch = 'dev') {
  const payload = {
    title: String(task.title ?? ''),
    source: String(task.source ?? ''),
    rawState: String(task.rawState ?? ''),
    note: String(task.note ?? ''),
    assignee: task.assignee ?? null,
    waits: [...new Set((task.waits ?? []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b),
    waitsAccepted: [...new Set((task.waitsAccepted ?? []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b),
    workPaths: Array.isArray(task.workPaths) ? task.workPaths.map(String) : [],
    branch: String(branch || 'dev'),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function collectCodexErrorEvents(stdout = '') {
  const events = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const event = JSON.parse(trimmed);
      if (event?.type === 'error' || event?.type === 'turn.failed') {
        events.push(event);
      }
    } catch { /* ignore non-JSON lines */ }
  }
  return events;
}

export function extractCodexLimitId(stdout = '', _stderr = '') {
  for (const event of collectCodexErrorEvents(stdout)) {
    const candidate = event.limit_id ?? event.limitId ?? event.error?.limit_id ?? event.error?.limitId ?? null;
    if (typeof candidate === 'string' && VALID_LIMIT_ID.test(candidate)) return candidate;
  }
  return null;
}

export function isConfirmedCodexQuotaFailure({
  stdout = '',
  stderr = '',
  code,
  timedOut = false,
  preempted = false,
  guardTripped = false,
  hasQuestion = false,
} = {}) {
  if (!Number.isInteger(code) || code <= 0 || timedOut || preempted || guardTripped || hasQuestion) {
    return false;
  }
  const events = collectCodexErrorEvents(stdout);
  for (const event of events) {
    const errCode = String(event.error?.code ?? event.error?.type ?? event.code ?? '').toLowerCase();
    if (/^(?:insufficient_quota|rate_limit_exceeded|usage_limit_reached|usage_limit_exceeded|quota_exceeded)$/.test(errCode)) {
      return true;
    }
    const msg = `${event.message ?? ''} ${event.error?.message ?? ''}`;
    if (STRICT_QUOTA_PATTERNS.some(re => re.test(msg))) return true;
  }
  const stderrTail = String(stderr ?? '').slice(-4000);
  if (STRICT_QUOTA_PATTERNS.some(re => re.test(stderrTail))) return true;
  return false;
}

export function nextBackoffMs(consecutiveFailures = 0, baseMs = DEFAULT_RECHECK_INTERVAL_MS) {
  const step = Math.min(Math.max(0, Number(consecutiveFailures) || 0), 4);
  return Math.min(MAX_BACKOFF_MS, baseMs * (2 ** step));
}

export function readWaitState(dataDir, wait) {
  if (!dataDir || !wait?.repo || !wait?.runId) return {};
  return readJsonSafe(quotaWaitFile(dataDir, wait, 'state.json'), {}) ?? {};
}

export function writeWaitState(dataDir, wait, patch = {}) {
  const file = quotaWaitFile(dataDir, wait, 'state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const prev = readJsonSafe(file, {}) ?? {};
  const next = { ...prev, ...patch, updatedAt: formatUtcIso() };
  writeJsonAtomic(file, next);
  return next;
}

function resolveRealWorkspace(wait) {
  let raw = wait?.context?.workspaceDir || '';
  if (!raw && typeof wait?.workspace === 'string') {
    try { raw = JSON.parse(wait.workspace)?.[0] ?? ''; } catch { raw = ''; }
  }
  if (!raw) return { raw: '', real: '', name: '' };
  let real = path.resolve(raw);
  try { real = fs.realpathSync.native(raw); } catch { /* directory may be missing */ }
  return { raw, real, name: path.basename(raw) };
}

export function computeWorkspaceIdentity(dir) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error('无法确认原工作目录');
  return JSON.stringify([fs.realpathSync.native(dir), String(stat.dev), String(stat.ino)]);
}

// Per-file safe scanner: a single corrupted record raises an alert and blocks reuse
// without crashing the scheduler or exposing unrelated files.
export function scanProtectedQuotaWaits(dataDir) {
  const waitsDir = path.join(dataDir, QUOTA_WAITS_DIR);
  const result = {
    waits: [],
    corrupted: [],
    protectedRoleKeys: new Set(),
    protectedRealDirs: new Set(),
    protectedWorkspaceNames: new Set(),
    protectedRunIds: new Set(),
  };
  if (!dataDir || !fs.existsSync(waitsDir)) return result;

  for (const name of fs.readdirSync(waitsDir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const hash = name.slice(0, -5);
    const donePath = path.join(waitsDir, `${hash}.done`);
    if (fs.existsSync(donePath)) continue;

    let wait;
    try {
      wait = JSON.parse(fs.readFileSync(path.join(waitsDir, name), 'utf8'));
      if (!wait || typeof wait !== 'object' || quotaWaitKey(wait) + '.json' !== name) {
        throw new Error('等待记录校验失败');
      }
    } catch (err) {
      result.corrupted.push({ file: name, error: err?.message ?? '等待记录损坏' });
      continue;
    }

    const reserved = fs.existsSync(path.join(waitsDir, `${hash}.reserved`));
    const checking = fs.existsSync(path.join(waitsDir, `${hash}.checking`));
    const state = readJsonSafe(path.join(waitsDir, `${hash}.state.json`), {}) ?? {};
    const enriched = { ...wait, ...(reserved ? { reserved: true } : {}), ...(checking ? { checking: true } : {}), state };
    result.waits.push(enriched);
    result.protectedRoleKeys.add(`${wait.repo}:${wait.role}`);
    if (wait.runId) result.protectedRunIds.add(wait.runId);
    const ws = resolveRealWorkspace(wait);
    if (ws.real) result.protectedRealDirs.add(ws.real);
    if (ws.name) result.protectedWorkspaceNames.add(ws.name);
  }
  return result;
}

export function sanitizeQuotaWaitForUi(wait, stateOverride = null) {
  const state = stateOverride ?? wait?.state ?? {};
  let status = 'waiting';
  if (wait?.manual || state.state === 'manual') status = 'manual';
  else if (wait?.reserved) status = 'reserved';
  else if (wait?.checking) status = 'checking';
  else if (state.state === 'park_pending') status = 'park_pending';

  const reason = state.reason || wait?.context?.reason || (status === 'park_pending' ? 'park_pending' : status === 'reserved' ? 'already_reserved' : status === 'checking' ? 'checking' : 'parked');
  const { reasonText, manualAction } = describeQuotaWaitReason(reason, status);
  const failedAtMs = wait?.failedAtMs ?? wait?.context?.failedAtMs ?? null;
  const nextCheckAtMs = Number.isSafeInteger(state.nextCheckAtMs) ? state.nextCheckAtMs : null;

  return {
    repo: String(wait?.repo ?? ''),
    task: Number(wait?.task ?? 0),
    pc: String(wait?.pc ?? ''),
    role: String(wait?.role ?? ''),
    cli: String(wait?.cli ?? 'codex'),
    model: String(wait?.model ?? ''),
    status,
    reason,
    reasonText,
    manualAction,
    remoteUnparked: Boolean(state.remoteUnparked),
    nextCheckAt: nextCheckAtMs ? new Date(nextCheckAtMs).toISOString() : null,
    failedAt: Number.isSafeInteger(failedAtMs) ? new Date(failedAtMs).toISOString() : null,
    claimSha: state.parkedSha || wait?.context?.claimSha || null,
  };
}

export async function reconcileParkedClaim({ dataDir, mirrorPath, wait, sshKeyPath = null, now = Date.now() }) {
  let snapshot;
  try {
    snapshot = await readClaim(mirrorPath, wait.task, { sshKeyPath });
  } catch {
    writeWaitState(dataDir, wait, { state: 'park_pending', reason: 'offline', remoteUnparked: true });
    return { ok: false, status: 'waiting', reason: 'offline' };
  }
  const claim = snapshot?.claim;
  if (snapshot?.exists && claim?.status === 'quota_wait'
      && claim.task === wait.task && claim.runId === wait.runId
      && claim.pc === wait.pc && claim.role === wait.role) {
    writeWaitState(dataDir, wait, { state: 'parked', parkedSha: snapshot.sha, remoteUnparked: false });
    return { ok: true, parkedSha: snapshot.sha, claim };
  }
  if (snapshot?.exists && claim?.status === 'running'
      && snapshot.sha === wait.context?.claimSha
      && claim.task === wait.task && claim.runId === wait.runId
      && claim.pc === wait.pc && claim.role === wait.role
      && Date.parse(claim.expiresAt) > now) {
    const parked = await parkQuotaClaim(mirrorPath, wait.task, {
      expectedSha: snapshot.sha,
      runId: wait.runId,
      pc: wait.pc,
      role: wait.role,
      sshKeyPath,
      now,
    });
    if (parked.acquired) {
      writeWaitState(dataDir, wait, { state: 'parked', parkedSha: parked.sha, remoteUnparked: false });
      return { ok: true, parkedSha: parked.sha, claim: parked.claim };
    }
    if (parked.reason === 'network_error') {
      writeWaitState(dataDir, wait, { state: 'park_pending', reason: 'park_network_error', remoteUnparked: true });
      return { ok: false, status: 'waiting', reason: 'offline' };
    }
    const reason = `park_${parked.reason}`;
    writeWaitState(dataDir, wait, { state: 'manual', reason, remoteUnparked: true });
    return { ok: false, status: 'manual', reason };
  }
  writeWaitState(dataDir, wait, { state: 'manual', reason: 'claim_lost_or_changed', remoteUnparked: true });
  return { ok: false, status: 'manual', reason: 'claim_lost_or_changed' };
}

function overlayOtherRuns(tasks, activeRuns, pc, excludeRunId) {
  const otherRuns = new Map(
    [...(activeRuns?.values?.() ?? [])]
      .filter(r => r.runId !== excludeRunId)
      .map(r => [`${r.repo}:${r.task}`, r])
  );
  if (otherRuns.size === 0) return tasks;
  return tasks.map(t => {
    const run = otherRuns.get(`${t.repo}:${t.id}`);
    if (!run || !['todo', 'running'].includes(t.status)) return t;
    return { ...t, status: 'running', doer: `${run.role}@${pc}`, startedAt: run.startedAt ?? t.startedAt, lastRunId: run.runId, isStaleRunning: false };
  });
}

export async function prepareQuotaResume({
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
  prompt,
  recheckWorkPathsFn,
  probeFn = probeCodexRecovery,
  reserveFn = reserveCodexResume,
  clock = Date.now,
}) {
  const now = clock();
  const markManual = (reason, extra = {}) => {
    writeWaitState(runner.dataDir, quotaWait, { state: 'manual', reason, lastCheckAtMs: now, nextCheckAtMs: null, ...extra });
    return { status: 'manual', reason };
  };
  const markWaiting = (reason, hintMs = null, extra = {}) => {
    const prev = readWaitState(runner.dataDir, quotaWait);
    const failures = reason === 'limit_reached' || reason === 'expired_window' ? 0 : Number(prev.consecutiveFailures ?? 0) + 1;
    const waitMs = reason === 'limit_reached' || reason === 'expired_window'
      ? DEFAULT_RECHECK_INTERVAL_MS
      : nextBackoffMs(failures);
    const nextCheckAtMs = Number.isSafeInteger(hintMs) && hintMs > now
      ? Math.min(hintMs, now + MAX_BACKOFF_MS)
      : now + waitMs;
    writeWaitState(runner.dataDir, quotaWait, {
      reason,
      consecutiveFailures: failures,
      lastCheckAtMs: now,
      nextCheckAtMs,
      ...extra,
    });
    return { status: 'waiting', reason, nextCheckAtMs };
  };

  if (runner.paused) return markWaiting('plan_paused');
  if (!canUseCodexQuotaResume({ config: runner.config, adapter, source })) {
    return markWaiting('switch_disabled');
  }
  if (quotaWait.repo !== project.repo || quotaWait.role !== role.id || quotaWait.pc !== runner.config.pc) {
    return markManual('config_changed');
  }

  const savedSource = quotaWait.context?.modelSource ?? '';
  const profile = normalizeModelProfile(runner.config.modelProfiles?.codex);
  if (profile.models.length > 0 && !profile.models.includes(quotaWait.model)) {
    return markManual('config_changed');
  }
  let selInfo;
  try {
    selInfo = inspectModelSelection({ config: runner.config, project, role, task, adapter });
  } catch {
    return markManual('config_changed');
  }
  let modelPolicy;
  if (savedSource === 'auto_routing') {
    const stillAuto = runner.config.autoRouting?.enabled === true
      && (selInfo.mode === 'auto' || (selInfo.mode === 'native' && (task?.autoRoute === true || role?.autoRoute === true)));
    const explicitlyPinnedSame = selInfo.mode === 'explicit' && selInfo.model === quotaWait.model;
    if (!stillAuto && !explicitlyPinnedSame) return markManual('config_changed');
    modelPolicy = { model: quotaWait.model, source: 'auto_routing' };
  } else if (savedSource === 'runtime_fallback') {
    const inFallbacks = profile.fallbackModels.includes(quotaWait.model);
    const requested = quotaWait.context?.requestedModel;
    const explicitlySwitched = selInfo.mode === 'explicit' && requested && selInfo.model !== requested && selInfo.model !== quotaWait.model;
    if ((!inFallbacks && !(selInfo.mode === 'explicit' && selInfo.model === quotaWait.model)) || explicitlySwitched) {
      return markManual('config_changed');
    }
    modelPolicy = { model: quotaWait.model, source: 'runtime_fallback', ...(requested ? { requested } : {}) };
  } else {
    try {
      modelPolicy = resolveModelPolicy({ config: runner.config, project, role, task, adapter });
    } catch {
      return markManual('config_changed');
    }
    const resolvedModel = modelPolicy.model ?? '';
    if (resolvedModel !== quotaWait.model) return markManual('config_changed');
  }

  const workspaceDir = quotaWait.context?.workspaceDir;
  const roleWorkspaceDir = role.workspaceDir ?? path.join(runner.workspacesDir, `${project.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${role.id}`);
  if (!workspaceDir || path.resolve(workspaceDir) !== path.resolve(roleWorkspaceDir)) {
    return markManual('workspace_changed');
  }
  const execEnv = buildTaskExecutionEnv({ runner, project, role, task, adapter, workspaceDir });
  if (execEnv.account.id !== quotaWait.accountId) return markManual('config_changed');
  if (quotaWait.context?.stateAccountId && execEnv.stateAccountId !== quotaWait.context.stateAccountId) return markManual('config_changed');
  if (quotaWait.context?.cliHome !== undefined && (execEnv.effectiveCliHome || null) !== (quotaWait.context.cliHome || null)) return markManual('config_changed');

  // Verify directory identity, Git worktree ownership, and HEAD before touching remote or spawning probe.
  try {
    const idNow = computeWorkspaceIdentity(workspaceDir);
    if (idNow !== quotaWait.workspace) return markManual('workspace_changed');
    if (!(await isValidGitWorktree(workspaceDir, mirrorPath))) return markManual('workspace_changed');
    const headNow = gitExec(workspaceDir, ['rev-parse', '--verify', 'HEAD']).trim();
    if (headNow !== quotaWait.head) return markManual('workspace_changed');
  } catch {
    return markManual('workspace_changed');
  }

  // Reconcile remote claim (handles offline park recovery safely).
  const reconciled = await reconcileParkedClaim({
    dataDir: runner.dataDir,
    mirrorPath,
    wait: quotaWait,
    sshKeyPath: project.sshKeyPath,
    now,
  });
  if (!reconciled.ok) {
    return reconciled.status === 'manual'
      ? { status: 'manual', reason: reconciled.reason }
      : markWaiting(reconciled.reason);
  }
  const parkedSha = reconciled.parkedSha;

  const branch = project.branch ?? 'dev';
  let claims;
  let remoteBaseSha;
  let rawPlanText;
  try {
    claims = await listActiveClaims(mirrorPath, {
      repo: project.repo,
      sshKeyPath: project.sshKeyPath,
      strict: true,
      planBranch: branch,
    });
    remoteBaseSha = gitExec(mirrorPath, ['rev-parse', `refs/remotes/origin/${branch}`]).trim();
    rawPlanText = gitExec(mirrorPath, ['show', `refs/remotes/origin/${branch}:plan.md`]);
  } catch {
    return markWaiting('offline');
  }

  if (remoteBaseSha !== quotaWait.baseSha) {
    return markManual('base_changed');
  }

  // Virtually remove ONLY this task's wait claim before re-checking task content & pickNext eligibility.
  const otherClaims = claims.filter(c => !(c.task === quotaWait.task && c.runId === quotaWait.runId && c.status === 'quota_wait'));
  const parsed = source.parse(rawPlanText, {
    activeClaims: otherClaims,
    repo: project.repo,
    reviewPolicy: { ...runner.config.reviewPolicy, ...project.reviewPolicy },
  });
  if (!parsed.ok) return markWaiting('offline');

  const rawTask = parsed.tasks.find(t => t.id === quotaWait.task);
  if (!rawTask || rawTask.optionError || ['已做', '阻塞', '放弃'].includes(rawTask.rawState)) {
    return markManual('task_changed');
  }
  if (computeTaskDigest(rawTask, branch) !== quotaWait.context?.taskDigest) {
    return markManual('task_changed');
  }
  if (parsed.paused) return markWaiting('plan_paused');

  const virtualPlan = {
    ...parsed,
    tasks: overlayOtherRuns(parsed.tasks, runner.activeRuns, runner.config.pc, runId),
  };
  const picked = source.pickNext(virtualPlan, role, {
    pc: runner.config.pc,
    scheduleMode: runner.config.schedulePolicy?.mode,
    filter: candidate => (candidate.id === quotaWait.task ? { ok: true } : { ok: false, reason: 'other_task' }),
  });
  if (picked.task?.id !== quotaWait.task) {
    return markWaiting(picked.reason || 'task_changed');
  }

  // Probe live Codex quota in the exact same sandbox and account context.
  const sample = await probeFn({
    bin,
    env: execEnv.env,
    cwd: workspaceDir,
    sandboxOpts: execEnv.sandboxOpts,
    accountId: quotaWait.accountId,
    accountFingerprint: quotaWait.context?.accountFingerprint,
    model: quotaWait.model,
    limitIds: quotaWait.limitIds,
  });
  const originalRun = {
    repo: quotaWait.repo,
    task: quotaWait.task,
    pc: quotaWait.pc,
    role: quotaWait.role,
    cli: 'codex',
    model: quotaWait.model,
    accountId: quotaWait.accountId,
    runId: quotaWait.runId,
    workspaceDir,
  };
  const reserveRes = await reserveFn({
    dataDir: runner.dataDir,
    run: originalRun,
    exit: quotaWait.context?.exit,
    current: {
      parked: true,
      eligible: true,
      repo: project.repo,
      task: quotaWait.task,
      baseSha: quotaWait.baseSha,
      runId,
      claimSha: parkedSha,
    },
    sample,
    prompt,
    mirrorPath,
    sshKeyPath: project.sshKeyPath,
    clock,
  });
  if (reserveRes.status !== 'reserved') {
    if (reserveRes.status === 'already_reserved') return markManual('already_reserved');
    if (['exit_unconfirmed', 'workspace_changed', 'task_changed', 'claim_changed'].includes(reserveRes.reason)) {
      return markManual(reserveRes.reason);
    }
    return markWaiting(reserveRes.reason || 'sample_unavailable', reserveRes.nextCheckAtMs);
  }

  // Only AFTER .reserved is durably published, atomically advance the remote claim epoch.
  const claimRes = await resumeQuotaClaim(mirrorPath, quotaWait.task, {
    expectedSha: parkedSha,
    previousRunId: quotaWait.runId,
    runId,
    pc: runner.config.pc,
    role: role.id,
    sshKeyPath: project.sshKeyPath,
    leaseMinutes: runner.config.leaseMinutes ?? 20,
    now: clock(),
  });
  if (!claimRes.acquired) {
    // Keep .reserved permanently to prevent duplicate launches; operator must reconcile.
    return markManual('resume_cas_failed', { detail: claimRes.reason });
  }

  // Post-CAS re-verification before launching the resumed CLI.
  try {
    if (runner.paused || !canUseCodexQuotaResume({ config: runner.config, adapter, source })) {
      return markManual('post_cas_failed', { detail: 'paused_or_disabled', claimSha: claimRes.sha });
    }
    if ((runner.config.disabledClis ?? []).includes('codex')) {
      return markManual('post_cas_failed', { detail: 'cli_disabled', claimSha: claimRes.sha });
    }
    if (!sample || clock() - sample.sampledAtMs > MAX_SAMPLE_AGE_MS) {
      return markManual('post_cas_failed', { detail: 'sample_expired', claimSha: claimRes.sha });
    }
    if (recheckWorkPathsFn) {
      const conflict = await recheckWorkPathsFn(mirrorPath, project, source, rawTask, runId, runner.config.schedulePolicy?.mode);
      if (conflict) return markManual('post_cas_failed', { detail: conflict.reason, claimSha: claimRes.sha });
    }
    if (computeWorkspaceIdentity(workspaceDir) !== quotaWait.workspace) {
      return markManual('post_cas_failed', { detail: 'workspace_changed', claimSha: claimRes.sha });
    }
    const headNow = gitExec(workspaceDir, ['rev-parse', '--verify', 'HEAD']).trim();
    if (headNow !== quotaWait.head) {
      return markManual('post_cas_failed', { detail: 'head_changed', claimSha: claimRes.sha });
    }
  } catch (err) {
    return markManual('post_cas_failed', { detail: err?.message ?? 'verify_error', claimSha: claimRes.sha });
  }

  const branchName = `task/${quotaWait.task}-e${claimRes.epoch}`;
  try {
    await switchWorktreeBranchLossless(mirrorPath, workspaceDir, branchName, quotaWait.head);
  } catch (err) {
    return markManual('post_cas_failed', { detail: err?.message ?? 'branch_switch_failed', claimSha: claimRes.sha });
  }

  return {
    status: 'ready',
    claimRes,
    args: reserveRes.args,
    execEnv,
    modelPolicy,
    sample,
    workspaceDir,
    baseSha: quotaWait.baseSha,
    branchName,
    currentTask: rawTask,
  };
}
