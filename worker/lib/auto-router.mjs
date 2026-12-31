// Pure, zero-I/O, deterministic Auto smart router (P0-A1).
// Never overrides explicit task/role/project/cli model selections, native locks, or resumed quota-wait tasks.
// Never sums quotas across machines, never bypasses quota limits, and never treats unknown cost as free.
import { createHash } from 'node:crypto';
import { inspectModelSelection, normalizeModelProfile, supportsModelSelection } from './model-policy.mjs';
import { pluginAllows, pluginOf } from './plugins.mjs';
import {
  canFitResources,
  computeCliQualityScores,
  hasRequiredCapabilities,
  mergeResourceDemands,
  normalizeTagList,
} from './scheduler.mjs';

export const DEFAULT_AUTO_MIN_JUDGED = 3;
const DEFAULT_MAX_QUOTA_AGE_MS = 15 * 60_000;
const WINDOW_CONFLICT_DELTA_PCT = 40;

export const MODEL_CAPABILITY_TIERS = Object.freeze({
  'gpt-5-codex': 'high',
  o3: 'high',
  'claude-sonnet-4': 'high',
  'gemini-2.5-pro': 'high',
  'deepseek-r1': 'high',
  'doubao-1.5-thinking-pro': 'high',
  'gpt-4.1': 'medium',
  'doubao-seed-code': 'medium',
  'doubao-1.5-pro-32k': 'medium',
  'deepseek-chat': 'medium',
  'grok-3': 'medium',
  'qwen3-coder-plus': 'medium',
  'qwen-max': 'medium',
  'kimi-k2': 'medium',
  'o4-mini': 'fast',
  'gemini-2.5-flash': 'fast',
  'grok-3-mini': 'fast',
  'moonshot-v1-128k': 'fast',
});

const TIER_RANK = { high: 3, medium: 2, unknown: 1, fast: 1 };
const BLOCKING_ACCOUNT_STATUSES = new Set(['auth_required', 'need_login', 'access_blocked', 'chat_only']);

const EXCLUDE_TEXT = {
  disabled: '该工具已被停用',
  reserved: '该工具已设为保留（不参与自动派活）',
  plugin_quota_denied: '插件权限不允许读取或调度该工具额度',
  cooling_down: '该工具正在冷却中',
  access_blocked: '该工具因账号受限已被停用',
  not_installed: '该工具未安装或不可用',
  not_ready: '该工具当前未就绪（未登录或检测未通过）',
  cli_busy: '该工具已达到最大并发数',
  missing_capability: '本机缺少任务或岗位所需能力',
  slots_full: '本机可用资源槽已满',
  budget_exceeded: '已超出每日运行预算',
  conflict: '存在文件范围或顺序冲突',
  account_blocked: '账号登录失效或受限，已排除',
  quota_exhausted: '额度窗口已耗尽或正在限流冷却',
  identity_unverified_peer_exhausted: '本机账号身份未校验，且其他电脑报告同一工具额度耗尽，保守等待',
  no_models: '没有可用于 Auto 路由的候选模型',
  unsupported_model_selection: '该工具不支持显式选择模型',
};

function tierForModel(model) {
  const key = String(model ?? '').trim().toLowerCase();
  return Object.hasOwn(MODEL_CAPABILITY_TIERS, key) ? MODEL_CAPABILITY_TIERS[key] : 'unknown';
}

export function assessTaskProfile(task = {}, role = {}) {
  const text = `${task.title ?? ''} ${task.note ?? ''}`;
  const reasons = [];
  let risk = 'low';
  let difficulty = 'low';

  if (/(?:安全|权限|鉴权|架构|重构|并发|锁|支付|数据库|迁移|回滚|上线|发布|security|auth|migration|concurrency|lock|architecture|refactor|release)/i.test(text)
      || task.reviewMode === 'step' || task.reviewMode === 'manager') {
    risk = 'high';
    reasons.push('涉及高风险领域或严格验收要求');
  } else if ((Array.isArray(task.workPaths) && task.workPaths.length > 0) || (Array.isArray(task.waits) && task.waits.length > 0)) {
    risk = 'medium';
    reasons.push('涉及明确修改范围或前置依赖');
  }

  if (role.heavy || (task.needs ?? []).some(n => ['unity', 'gpu'].includes(String(n).toLowerCase()))
      || /(?:架构|重构|并发|跨机|联调|全量|复杂|architecture|multi-node|end-to-end|complex)/i.test(text)) {
    difficulty = 'high';
    reasons.push('任务复杂度或资源要求较高');
  } else if (/(?:测试|修复|接口|脚本|页面|组件|fix|test|api|ui|module)/i.test(text)) {
    difficulty = 'medium';
    reasons.push('属于中等开发或排查任务');
  }

  if (!reasons.length) reasons.push('常规低风险任务');
  return { risk, difficulty, reasons };
}

function normalizeWindowEntry(win, fallbackKey) {
  if (!win || typeof win !== 'object') return null;
  let remainingPct = null;
  if (Number.isFinite(Number(win.remainingPct))) remainingPct = Number(win.remainingPct);
  else if (Number.isFinite(Number(win.usedPercent))) remainingPct = 100 - Number(win.usedPercent);
  else if (Number.isFinite(Number(win.remaining)) && Number.isFinite(Number(win.limit)) && Number(win.limit) > 0) {
    remainingPct = (Number(win.remaining) / Number(win.limit)) * 100;
  }
  if (remainingPct === null || !Number.isFinite(remainingPct)) return null;
  remainingPct = Math.max(0, Math.min(100, Math.round(remainingPct * 100) / 100));
  const rawKey = win.id ?? win.name ?? win.label ?? (win.windowDurationMins ? `${win.windowDurationMins}m` : fallbackKey);
  const key = String(rawKey).trim().toLowerCase() || fallbackKey;
  return {
    key,
    remainingPct,
    reached: win.rateLimitReachedType != null,
    resetAt: win.resetsAt ?? win.resetAt ?? null,
  };
}

function extractWindows(snapshot) {
  const list = Array.isArray(snapshot?.quotaWindows) ? snapshot.quotaWindows : [];
  const normalized = list.map((w, i) => normalizeWindowEntry(w, `w${i}`)).filter(Boolean);
  if (normalized.length > 0) return normalized;
  if (snapshot?.quota && typeof snapshot.quota === 'object') {
    const single = normalizeWindowEntry(snapshot.quota, 'default');
    if (single) return [single];
  }
  return [];
}

function hashAccountKey(cli, fingerprint) {
  return createHash('sha256').update(`agent-fleet-route-pool-v1:${cli}:${fingerprint}`).digest('hex');
}

function resolvePoolKey(cli, snap) {
  if (typeof snap?.accountKey === 'string' && /^[a-f0-9]{64}$/i.test(snap.accountKey.trim())) {
    return snap.accountKey.trim().toLowerCase();
  }
  if (typeof snap?.accountFingerprint === 'string' && snap.accountFingerprint.trim()) {
    return hashAccountKey(cli, snap.accountFingerprint.trim().toLowerCase());
  }
  return '';
}

// Deduplicate multi-machine snapshots belonging to the same verified account.
// Quotas are NEVER summed across machines; the conservative minimum remainingPct wins.
export function deduplicateAccountSnapshots(snapshots = [], { now = Date.now(), maxQuotaAgeMs = DEFAULT_MAX_QUOTA_AGE_MS } = {}) {
  const groups = new Map();
  for (let idx = 0; idx < (snapshots ?? []).length; idx += 1) {
    const snap = snapshots[idx];
    if (!snap || typeof snap !== 'object') continue;
    const cli = String(snap.cli ?? '').trim().toLowerCase();
    if (!cli) continue;
    const poolKey = resolvePoolKey(cli, snap);
    const identityVerified = Boolean(poolKey);
    const groupKey = identityVerified
      ? `verified:${poolKey}`
      : `unverified:${cli}:${String(snap.pc ?? 'local')}:${String(snap.accountId ?? 'default')}:${idx}`;
    const accountTag = identityVerified
      ? poolKey.slice(0, 10)
      : `unv-${createHash('sha256').update(groupKey).digest('hex').slice(0, 6)}`;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, { cli, accountTag, identityVerified, snapshots: [], pcs: new Set() });
    }
    const grp = groups.get(groupKey);
    grp.snapshots.push(snap);
    if (snap.pc) grp.pcs.add(String(snap.pc));
  }

  const pools = [];
  for (const grp of groups.values()) {
    let blocked = false;
    let blockingReason = null;
    let exhausted = false;
    let windowConflict = false;
    const freshWindowsByKey = new Map();
    let freshCount = 0;

    for (const snap of grp.snapshots) {
      const status = String(snap.status ?? '').toLowerCase();
      if (BLOCKING_ACCOUNT_STATUSES.has(status)) {
        blocked = true;
        blockingReason = 'account_blocked';
      }
      const cooldownEnd = Date.parse(snap.cooldownUntil ?? '');
      const cooling = (Number.isFinite(cooldownEnd) && cooldownEnd > now) || Boolean(snap.coolingDown) || status === 'rate_limited';
      if (cooling) exhausted = true;

      const updatedMs = Number.isFinite(Number(snap.quotaUpdatedAtMs))
        ? Number(snap.quotaUpdatedAtMs)
        : Date.parse(snap.quotaUpdatedAt ?? '');
      const isFresh = Number.isFinite(updatedMs) && updatedMs <= now && (now - updatedMs) <= maxQuotaAgeMs;
      if (!isFresh) continue;
      freshCount += 1;

      for (const win of extractWindows(snap)) {
        if (win.reached || win.remainingPct <= 0) exhausted = true;
        if (!freshWindowsByKey.has(win.key)) freshWindowsByKey.set(win.key, []);
        freshWindowsByKey.get(win.key).push(win.remainingPct);
      }
    }

    const mergedWindows = {};
    for (const [k, vals] of freshWindowsByKey.entries()) {
      const minVal = Math.min(...vals);
      const maxVal = Math.max(...vals);
      if (vals.length > 1 && ((minVal <= 0 && maxVal > 0) || (maxVal - minVal) > WINDOW_CONFLICT_DELTA_PCT)) {
        windowConflict = true;
      }
      mergedWindows[k] = minVal;
    }

    const windowValues = Object.values(mergedWindows);
    let quotaState = 'unknown';
    let minRemainingPct = null;
    if (exhausted) {
      quotaState = 'exhausted';
      minRemainingPct = 0;
    } else if (freshCount > 0 && windowValues.length > 0 && !windowConflict) {
      quotaState = 'healthy';
      minRemainingPct = Math.min(...windowValues);
    } else if (freshCount > 0 && windowValues.length > 0 && windowConflict) {
      quotaState = 'unknown';
      minRemainingPct = Math.min(...windowValues);
    }

    pools.push({
      cli: grp.cli,
      accountTag: grp.accountTag,
      identityVerified: grp.identityVerified,
      pcs: [...grp.pcs].sort(),
      snapshotCount: grp.snapshots.length,
      deduplicated: grp.snapshots.length > 1,
      blocked,
      blockingReason,
      exhausted,
      windowConflict,
      quotaState,
      minRemainingPct,
      windows: mergedWindows,
    });
  }

  return pools.sort((a, b) => a.cli.localeCompare(b.cli) || a.accountTag.localeCompare(b.accountTag));
}

export function resolveCandidateCost({ cli, model, modelStats = null, costCatalog = null } = {}) {
  const key = `${cli}:${model}`;
  const catalogEntry = costCatalog && typeof costCatalog === 'object' ? costCatalog[key] : null;
  if (catalogEntry && Number.isFinite(Number(catalogEntry.amount)) && typeof catalogEntry.currency === 'string') {
    return { known: true, amount: Number(catalogEntry.amount), currency: catalogEntry.currency, display: `${catalogEntry.currency} ${Number(catalogEntry.amount).toFixed(4)}` };
  }
  const statRow = lookupStatRow(modelStats, cli, model);
  const costs = statRow?.usage?.costs;
  if (costs && typeof costs === 'object') {
    const entries = Object.entries(costs).filter(([, v]) => Number.isFinite(Number(v)));
    if (entries.length === 1 && Number(statRow?.usage?.runs ?? 0) > 0) {
      const [currency, total] = entries[0];
      const avg = Number(total) / Number(statRow.usage.runs);
      return { known: true, amount: Number(avg.toFixed(6)), currency, display: `${currency} ${avg.toFixed(4)}/次` };
    }
  }
  return { known: false, amount: null, currency: null, display: '未知' };
}

function lookupStatRow(stats, cli, model) {
  if (!stats) return null;
  if (stats instanceof Map) {
    return stats.get(`${cli}:${model}`) ?? stats.get(model) ?? stats.get(cli) ?? null;
  }
  if (Array.isArray(stats)) {
    return stats.find(r => r?.key === `${cli}:${model}` || (r?.cli === cli && r?.model === model))
      ?? stats.find(r => r?.key === model)
      ?? stats.find(r => r?.key === cli)
      ?? null;
  }
  if (typeof stats === 'object') {
    return stats[`${cli}:${model}`] ?? stats[model] ?? stats[cli] ?? null;
  }
  return null;
}

function candidateModelsForCli(config, cli, info = null) {
  let profile = { models: [], defaultModel: '', fallbackModels: [] };
  try { profile = normalizeModelProfile(config?.modelProfiles?.[cli]); } catch { /* ignore */ }
  const source = profile.models.length ? profile.models : (info?.models ?? []).map(m => m.id);
  return [...new Set(source.map(m => String(m ?? '').trim()).filter(m => m && !['auto', 'default', 'native'].includes(m.toLowerCase())))];
}

function capabilityFitScore(tier, taskProfile) {
  const highNeed = taskProfile.risk === 'high' || taskProfile.difficulty === 'high';
  const lowNeed = taskProfile.risk === 'low' && taskProfile.difficulty === 'low';
  if (highNeed) return tier === 'high' ? 35 : tier === 'medium' ? 18 : tier === 'unknown' ? 10 : 5;
  if (lowNeed) return tier === 'fast' ? 28 : tier === 'medium' ? 26 : tier === 'high' ? 20 : 12;
  return tier === 'medium' ? 30 : tier === 'high' ? 28 : tier === 'fast' ? 20 : 12;
}

function expiringDeadline(policy, cli, now) {
  if (policy?.preferExpiring !== true) return Infinity;
  const iso = policy?.expiresAt?.[cli];
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) && ms > now ? ms : Infinity;
}

function buildFallbackAccountSnapshots(doctorClis = []) {
  return doctorClis
    .filter(c => c?.name && c?.accountSummary)
    .map(c => ({
      cli: c.name,
      pc: 'local',
      accountId: c.accountSummary.activeAccountId || 'default',
      accountFingerprint: c.accountSummary.accountFingerprint || '',
      status: c.accountSummary.status,
      coolingDown: Boolean(c.accountSummary.coolingDown),
      cooldownUntil: c.accountSummary.cooldownUntil ?? null,
      quotaWindows: c.accountSummary.quotaWindows ?? [],
      quota: c.accountSummary.quota ?? null,
      quotaUpdatedAt: c.accountSummary.quotaUpdatedAt ?? null,
    }));
}

export function evaluateAutoRouting({
  config = {},
  project = {},
  role = {},
  task = {},
  adapters = null,
  doctorClis = [],
  disabledClis = [],
  cliCooldowns = null,
  cliCooldownReasons = null,
  activeRuns = [],
  capabilities = ['code'],
  limits = { total: 2 },
  defaultOneKeys = ['heavy'],
  accountSnapshots = null,
  resolvedAccounts = null,
  localPc = null,
  cliStats = null,
  modelStats = null,
  costCatalog = null,
  budgetCheck = null,
  conflictCheck = null,
  isQuotaResume = false,
  preview = false,
  now = Date.now(),
} = {}) {
  const enabled = config?.autoRouting?.enabled === true;
  const minJudged = Math.max(1, Number(config?.autoRouting?.minJudged ?? DEFAULT_AUTO_MIN_JUDGED));

  // Hard lock 1: quota-wait resumed tasks are always pinned to their original model/account/thread.
  if (isQuotaResume) {
    return {
      active: false,
      enabled,
      wouldApply: false,
      lockedBy: 'quota_resume',
      action: 'locked',
      reason: 'quota_resume_locked',
      selected: null,
      candidates: [],
      excluded: [],
      insufficientSample: [],
      accountPools: [],
    };
  }

  // Hard lock 2: explicit task/role/project/cli model or native default is NEVER overridden.
  const primaryAdapter = adapters instanceof Map ? adapters.get(role.cli) : adapters?.[role.cli];
  let selection = { mode: 'native', lockedBy: 'native', source: 'native', model: undefined };
  try {
    selection = inspectModelSelection({
      config,
      project,
      role,
      task,
      adapter: primaryAdapter ?? { name: role.cli, builtin: true },
    });
  } catch {
    selection = { mode: 'explicit', lockedBy: 'invalid', source: 'invalid', model: undefined };
  }
  const explicitAutoFlag = task?.autoRoute === true || role?.autoRoute === true;
  if (selection.mode !== 'auto' && !(selection.mode === 'native' && explicitAutoFlag)) {
    return {
      active: false,
      enabled,
      wouldApply: false,
      lockedBy: selection.lockedBy || 'native',
      action: 'locked',
      reason: 'explicit_or_native_lock',
      selected: null,
      candidates: [],
      excluded: [],
      insufficientSample: [],
      accountPools: [],
    };
  }

  const taskProfile = assessTaskProfile(task, role);
  const disabledSet = new Set(normalizeTagList(disabledClis instanceof Set ? [...disabledClis] : disabledClis));
  const reservedSet = new Set(normalizeTagList(config?.quotaPolicy?.reservedClis));
  const runsList = activeRuns instanceof Map ? [...activeRuns.values()] : [...(activeRuns ?? [])];
  const scoreMap = cliStats ? computeCliQualityScores(cliStats, { minJudged }) : new Map();

  const rawSnapshots = Array.isArray(accountSnapshots) ? accountSnapshots : buildFallbackAccountSnapshots(doctorClis);
  const accountPools = deduplicateAccountSnapshots(rawSnapshots, { now });
  const poolsByCli = new Map();
  for (const pool of accountPools) {
    if (!poolsByCli.has(pool.cli)) poolsByCli.set(pool.cli, []);
    poolsByCli.get(pool.cli).push(pool);
  }

  const requiredCaps = normalizeTagList([...(role?.needs ?? []), ...(task?.needs ?? [])]);
  const capCheck = hasRequiredCapabilities(requiredCaps, capabilities);
  const demand = mergeResourceDemands(
    role?.slots,
    role?.heavy ? { heavy: Math.max(1, Number(role?.slots?.heavy ?? 1)) } : null,
    task?.slots
  );
  const slotCheck = canFitResources(demand, { activeRuns: runsList, limits, defaultOneKeys });

  const candidateClis = [...new Set([role.cli, ...(Array.isArray(role.fallbackClis) ? role.fallbackClis : [])].map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
  const excluded = [];
  const candidates = [];
  const insufficientSample = [];

  for (const cli of candidateClis) {
    const exclude = (reason, extra = {}) => excluded.push({
      cli,
      reason,
      reasonText: EXCLUDE_TEXT[reason] || reason,
      ...extra,
    });

    if (budgetCheck && budgetCheck.ok === false) { exclude('budget_exceeded'); continue; }
    if (conflictCheck && conflictCheck.ok === false) { exclude('conflict', { detail: conflictCheck.reason || '' }); continue; }
    if (!capCheck.ok) { exclude('missing_capability', { missing: capCheck.missing }); continue; }
    if (!slotCheck.ok) { exclude('slots_full', { detail: slotCheck.reason }); continue; }
    if (disabledSet.has(cli)) { exclude('disabled'); continue; }
    if (reservedSet.has(cli)) { exclude('reserved'); continue; }

    const plugin = pluginOf(cli);
    if (plugin && !pluginAllows(config, plugin.id, 'quota')) { exclude('plugin_quota_denied'); continue; }

  const bound = resolvedAccounts?.[cli] ?? null;
    const primary = !role.cli || String(role.cli).trim().toLowerCase() === cli;
    const targetAccountId = bound?.id ?? (primary && role.accountId ? String(role.accountId).trim() : null);
    const boundPoolKey = bound?.accountKey ? String(bound.accountKey).trim().toLowerCase() : '';

    const cooldownUntil = cliCooldowns instanceof Map ? (cliCooldowns.get(cli) ?? 0) : Number(cliCooldowns?.[cli] ?? 0);
    const cdReason = cliCooldownReasons instanceof Map ? cliCooldownReasons.get(cli) : cliCooldownReasons?.[cli];
    if (cdReason?.blocked) { exclude('access_blocked'); continue; }
    if (cooldownUntil > now) {
      const otherAccountQuotaCooldown = cdReason?.kind === 'quota_exceeded' && cdReason?.accountId && targetAccountId && cdReason.accountId !== targetAccountId;
      if (!otherAccountQuotaCooldown) { exclude('cooling_down'); continue; }
    }

    const adapter = adapters instanceof Map ? adapters.get(cli) : adapters?.[cli];
    if (!adapter) { exclude('not_installed'); continue; }
    if (!supportsModelSelection(adapter)) { exclude('unsupported_model_selection'); continue; }

    const doc = Array.isArray(doctorClis) ? doctorClis.find(c => String(c?.name ?? '').toLowerCase() === cli) : null;
    if (doc && doc.disabled) { exclude('disabled'); continue; }
    if (doc && !['ready', 'ready (lazy)'].includes(doc.status)) { exclude('not_ready'); continue; }
    const bin = doc?.bin ?? adapter.detect?.()?.bin ?? null;
    if (!bin) { exclude('not_installed'); continue; }

    const maxConc = Number(adapter.maxConcurrent);
    if (Number.isInteger(maxConc) && maxConc > 0 && runsList.filter(r => r?.cli === cli).length >= maxConc) {
      exclude('cli_busy', { maxConcurrent: maxConc });
      continue;
    }

    // Strictly bind snapshots to the exact account this role is permitted to run with.
    // Never borrow quota readings from a different local account or unverified peer snapshot.
    const cliRawSnaps = rawSnapshots.filter(s => String(s?.cli ?? '').trim().toLowerCase() === cli);
    const isRemoteSnap = s => Boolean(localPc && s?.pc && String(s.pc) !== String(localPc));
    const localSnaps = cliRawSnaps.filter(s => !isRemoteSnap(s));
    const matchingLocal = targetAccountId
      ? localSnaps.filter(s => String(s.accountId ?? 'default') === targetAccountId)
      : localSnaps.filter(s => s.isActive !== false);
    const verifiedKeys = new Set();
    if (/^[a-f0-9]{64}$/.test(boundPoolKey)) verifiedKeys.add(boundPoolKey);
    for (const s of matchingLocal) {
      const k = resolvePoolKey(cli, s);
      if (k) verifiedKeys.add(k);
    }
    const matchingSameKey = verifiedKeys.size > 0
      ? cliRawSnaps.filter(s => !matchingLocal.includes(s) && verifiedKeys.has(resolvePoolKey(cli, s)))
      : [];
    // If local identity could not be verified and any peer reports a fresh exhausted/cooling state
    // for this CLI, fail closed conservatively rather than risking dispatch on a shared exhausted account.
    if (verifiedKeys.size === 0) {
      const peerSnaps = cliRawSnaps.filter(isRemoteSnap);
      if (peerSnaps.length > 0) {
        const peerPools = deduplicateAccountSnapshots(peerSnaps, { now });
        if (peerPools.some(p => p.exhausted)) {
          exclude('identity_unverified_peer_exhausted');
          continue;
        }
      }
    }
    const cliPools = deduplicateAccountSnapshots([...matchingLocal, ...matchingSameKey], { now });
    if (cliPools.length > 0 && cliPools.every(p => p.blocked)) {
      exclude('account_blocked');
      continue;
    }
    const nonBlockedPools = cliPools.filter(p => !p.blocked);
    const eligiblePools = nonBlockedPools.filter(p => !p.exhausted);
    if (nonBlockedPools.length > 0 && eligiblePools.length === 0) {
      exclude('quota_exhausted');
      continue;
    }

    // Pick the single safest pool for this CLI's bound account.
    const activePool = eligiblePools.sort((a, b) => {
      const rank = p => (p.quotaState === 'healthy' && p.identityVerified && !p.windowConflict ? 2 : p.quotaState === 'healthy' ? 1 : 0);
      const rDiff = rank(b) - rank(a);
      if (rDiff !== 0) return rDiff;
      return (b.minRemainingPct ?? -1) - (a.minRemainingPct ?? -1);
    })[0] ?? {
      cli, accountTag: 'unknown', identityVerified: false, pcs: [], snapshotCount: 0,
      deduplicated: false, windowConflict: false, quotaState: 'unknown', minRemainingPct: null, windows: {},
    };

    const models = candidateModelsForCli(config, cli, doc?.info);
    if (!models.length) { exclude('no_models'); continue; }

    const deadline = expiringDeadline(config?.quotaPolicy, cli, now);
    const expiringBonus = Number.isFinite(deadline) ? Math.max(1, Math.min(8, Math.round(8 - Math.min(7, (deadline - now) / 86_400_000)))) : 0;

    for (const model of models) {
      const tier = tierForModel(model);
      const capabilityScore = capabilityFitScore(tier, taskProfile);
      let quotaScore = 0;
      const reasons = [];
      reasons.push(`能力档位：${tier}（任务风险 ${taskProfile.risk} / 难度 ${taskProfile.difficulty}）`);

      if (activePool.quotaState === 'healthy' && activePool.minRemainingPct !== null) {
        quotaScore = Math.round((activePool.minRemainingPct / 100) * 30);
        if (!activePool.identityVerified) {
          quotaScore = Math.max(0, quotaScore - 10);
          reasons.push('账号身份未校验，额度分数保守下调');
        } else {
          reasons.push(`可用窗口最小余量 ${activePool.minRemainingPct}%`);
        }
        if (activePool.deduplicated) reasons.push(`已按同账号跨机去重（${activePool.pcs.length} 台取保守值，不相加）`);
      } else {
        quotaScore = activePool.windowConflict ? -8 : -4;
        reasons.push(activePool.windowConflict ? '多机额度快照存在冲突，保守降权' : '额度未知或已过期，保守降权');
      }

      const rawModelStat = lookupStatRow(modelStats, cli, model);
      const cliQuality = scoreMap.get(cli) ?? null;
      const judged = Number(rawModelStat?.judged ?? cliQuality?.judged ?? 0);
      const hasEnoughSamples = judged >= minJudged;
      let qualityStatus = 'insufficient_sample';
      let qualityBonus = 0;
      if (hasEnoughSamples) {
        qualityStatus = 'confident';
        const computed = rawModelStat
          ? computeCliQualityScores([{ key: `${cli}:${model}`, ...rawModelStat }], { minJudged }).get(`${cli}:${model}`)
          : cliQuality;
        qualityBonus = Math.round(Math.max(-15, Math.min(15, Number(computed?.score ?? 0) * 20)));
        reasons.push(`历史验收样本 ${judged} 次（质量加成 ${qualityBonus >= 0 ? '+' : ''}${qualityBonus}）`);
      } else {
        insufficientSample.push({ cli, model, judged, minJudged, note: `历史验收仅 ${judged} 次（不足 ${minJudged} 次）` });
        reasons.push(`历史样本不足（${judged}/${minJudged}），不加质量分`);
      }

      const cost = resolveCandidateCost({ cli, model, modelStats, costCatalog });
      if (!cost.known) reasons.push('成本未知（未按免费处理）');
      else reasons.push(`历史平均成本：${cost.display}`);
      if (expiringBonus > 0) reasons.push(`额度即将到期优先（+${expiringBonus}）`);

      const totalScore = capabilityScore + quotaScore + qualityBonus + expiringBonus;
      candidates.push({
        cli,
        model,
        bin,
        adapter,
        accountId: targetAccountId || 'default',
        score: totalScore,
        capabilityTier: tier,
        capabilityScore,
        quotaState: activePool.quotaState,
        quotaScore,
        minRemainingPct: activePool.minRemainingPct,
        identityVerified: activePool.identityVerified,
        windowConflict: activePool.windowConflict,
        accountTag: activePool.accountTag,
        deduplicated: activePool.deduplicated,
        accountPcs: activePool.pcs,
        qualityStatus,
        qualityBonus,
        judged,
        cost,
        expiringBonus,
        reasons,
      });
    }
  }

  candidates.sort((a, b) =>
    (b.score - a.score)
    || ((TIER_RANK[b.capabilityTier] ?? 0) - (TIER_RANK[a.capabilityTier] ?? 0))
    || ((b.minRemainingPct ?? -1) - (a.minRemainingPct ?? -1))
    || a.cli.localeCompare(b.cli)
    || a.model.localeCompare(b.model)
  );

  if (candidates.length === 0) {
    return {
      active: true,
      enabled,
      wouldApply: false,
      lockedBy: null,
      action: 'wait',
      reason: 'no_eligible_candidate',
      selected: null,
      taskProfile,
      candidates: [],
      excluded,
      insufficientSample,
      accountPools,
    };
  }

  const best = candidates[0];
  return {
    active: true,
    enabled,
    wouldApply: enabled && !preview,
    lockedBy: null,
    action: 'select',
    reason: 'best_scored_candidate',
    selected: best,
    taskProfile,
    candidates,
    excluded,
    insufficientSample,
    accountPools,
  };
}

export function sanitizeAutoDecision(decision) {
  if (!decision || typeof decision !== 'object') return null;
  const cleanCandidate = c => {
    if (!c) return null;
    const { adapter: _a, bin: _b, accountId: _id, accountKey: _k, accountFingerprint: _f, cliHome: _h, ...rest } = c;
    return rest;
  };
  const cleanPool = p => {
    if (!p) return null;
    const { accountId: _id, accountKey: _k, accountFingerprint: _f, cliHome: _h, ...rest } = p;
    return rest;
  };
  return {
    active: Boolean(decision.active),
    enabled: Boolean(decision.enabled),
    wouldApply: Boolean(decision.wouldApply),
    lockedBy: decision.lockedBy ?? null,
    action: String(decision.action ?? 'locked'),
    reason: String(decision.reason ?? ''),
    selected: cleanCandidate(decision.selected),
    taskProfile: decision.taskProfile ?? null,
    candidates: Array.isArray(decision.candidates) ? decision.candidates.map(cleanCandidate) : [],
    excluded: Array.isArray(decision.excluded) ? decision.excluded : [],
    insufficientSample: Array.isArray(decision.insufficientSample) ? decision.insufficientSample : [],
    accountPools: Array.isArray(decision.accountPools) ? decision.accountPools.map(cleanPool) : [],
  };
}
