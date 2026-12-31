// Pure, zero-I/O generic resource & task scheduler.
// Computes merged slot demands, capability matches, CLI concurrency limits,
// task eligibility, and cross-node ranking without hardcoding machine or vendor names.
import { resolveAccountScopeId } from './accounts.mjs';

export function normalizeTagList(input) {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : String(input).split(/[,，、;\s]+/);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item ?? '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeResourceMap(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = String(rawKey ?? '').trim().toLowerCase();
    if (!key) continue;
    const num = Number(rawVal);
    if (Number.isFinite(num) && num > 0) {
      out[key] = num;
    }
  }
  return out;
}

export function mergeResourceDemands(...demandMaps) {
  const merged = {};
  for (const map of demandMaps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [rawKey, rawVal] of Object.entries(map)) {
      const key = String(rawKey ?? '').trim().toLowerCase();
      if (!key) continue;
      const num = rawVal === true ? 1 : Number(rawVal);
      if (!Number.isFinite(num) || num <= 0) continue;
      merged[key] = Math.max(merged[key] ?? 0, num);
    }
  }
  return merged;
}

export function computeActiveUsage(activeRuns = []) {
  const used = { total: 0 };
  const list = activeRuns instanceof Map ? activeRuns.values() : activeRuns;
  for (const run of list ?? []) {
    used.total += 1;
    const slots = run?.slots ?? {};
    for (const [rawKey, rawVal] of Object.entries(slots)) {
      const key = String(rawKey ?? '').trim().toLowerCase();
      const num = Number(rawVal);
      if (!key || !Number.isFinite(num) || num <= 0) continue;
      used[key] = (used[key] ?? 0) + num;
    }
  }
  return used;
}

export function hasRequiredCapabilities(requiredCaps = [], availableCaps = ['code']) {
  const req = normalizeTagList(requiredCaps);
  const avail = new Set(normalizeTagList(availableCaps));
  const missing = req.filter(cap => !avail.has(cap));
  return { ok: missing.length === 0, missing };
}

export function canFitResources(demand = {}, {
  activeRuns = [],
  limits = { total: 2 },
  defaultOneKeys = ['heavy'],
} = {}) {
  const normalizedLimits = limits && typeof limits === 'object' ? limits : { total: 2 };
  const totalLimit = Number(normalizedLimits.total ?? 2);
  const used = computeActiveUsage(activeRuns);
  if (used.total + 1 > totalLimit) {
    return { ok: false, reason: 'slots_full', blockingKey: 'total', used, demand: normalizeResourceMap(demand) };
  }
  const defaultSet = new Set(normalizeTagList(defaultOneKeys));
  const normalizedDemand = normalizeResourceMap(demand);
  for (const [key, need] of Object.entries(normalizedDemand)) {
    const rawLimit = normalizedLimits[key];
    const limit = rawLimit !== undefined ? Number(rawLimit) : (defaultSet.has(key) ? 1 : 0);
    if ((used[key] ?? 0) + need > limit) {
      return { ok: false, reason: `slot_busy:${key}`, blockingKey: key, used, demand: normalizedDemand };
    }
  }
  return { ok: true, reason: 'ok', blockingKey: null, used, demand: normalizedDemand };
}

export function computeCliQualityScores(cliSummaries = [], { minJudged = 3 } = {}) {
  const out = new Map();
  if (cliSummaries instanceof Map) {
    for (const [k, v] of cliSummaries.entries()) {
      if (v && typeof v === 'object') out.set(String(k), v);
    }
    return out;
  }
  const rows = Array.isArray(cliSummaries)
    ? cliSummaries
    : (cliSummaries && typeof cliSummaries === 'object'
        ? Object.entries(cliSummaries).map(([key, v]) => ({ key, ...(v ?? {}) }))
        : []);
  const threshold = Math.max(1, Number(minJudged ?? 3));
  for (const row of rows) {
    const cli = String(row?.key ?? row?.cli ?? '').trim();
    if (!cli) continue;
    const judged = Math.max(0, Number(row?.judged ?? 0));
    const firstPass = Math.max(0, Number(row?.firstPass ?? 0));
    const runs = Math.max(0, Number(row?.runs ?? 0));
    const blocked = Math.max(0, Number(row?.blocked ?? 0));
    const timedRuns = Math.max(0, Number(row?.timedRuns ?? 0));
    const minutes = Number(row?.minutes ?? 0);
    const avgMinutes = timedRuns > 0 && Number.isFinite(minutes) ? Math.round((minutes / timedRuns) * 10) / 10 : null;
    const passRate = judged > 0 ? Math.round((firstPass / judged) * 1000) / 1000 : null;
    const blockRate = runs > 0 ? Math.round((blocked / runs) * 1000) / 1000 : 0;
    const confident = judged >= threshold;
    if (!confident) {
      out.set(cli, { cli, judged, firstPass, runs, blocked, passRate, blockRate, avgMinutes, confident: false, score: 0 });
      continue;
    }
    const speedBonus = avgMinutes !== null ? Math.max(0, Math.min(0.1, (60 - avgMinutes) / 500)) : 0;
    const score = Number((((firstPass / judged) - 0.5) * 1.2 - blockRate * 0.6 + speedBonus).toFixed(3));
    out.set(cli, { cli, judged, firstPass, runs, blocked, passRate, blockRate, avgMinutes, confident: true, score });
  }
  return out;
}

// An optional preference between already-authorized tools on this computer.
// A reset gives the account a new allowance, so it must not be treated as expiry.
function quotaDeadline(policy, name, doc, now) {
  if (policy?.preferExpiring !== true) return Infinity;
  const stamp = policy.expiresAt?.[name] ?? doc?.accountSummary?.quota?.expiresAt;
  const when = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
  return when > now ? when : Infinity;
}

export function selectAvailableCli({
  role,
  adapters,
  doctorClis = [],
  disabledClis = [],
  cliCooldowns = null,
  cliCooldownReasons = null,
  accountSnapshots = null,
  quotaPolicy = null,
  activeRuns = [],
  cliStats = null,
  preferByStats = true,
  minJudged = 3,
  now = Date.now(),
} = {}) {
  if (!role || !adapters) return null;
  const candidates = [role.cli, ...(Array.isArray(role.fallbackClis) ? role.fallbackClis : [])]
    .map(s => String(s ?? '').trim())
    .filter(Boolean);
  const disabledSet = new Set(normalizeTagList(disabledClis instanceof Set ? [...disabledClis] : disabledClis));
  const reserved = new Set(normalizeTagList(quotaPolicy?.reservedClis));
  const runsList = activeRuns instanceof Map ? [...activeRuns.values()] : [...(activeRuns ?? [])];
  const scoreMap = cliStats ? computeCliQualityScores(cliStats, { minJudged }) : new Map();

  const eligible = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const name = candidates[idx];
    if (disabledSet.has(name.toLowerCase()) || reserved.has(name.toLowerCase())) continue;
    const primaryCli = !role.cli || String(role.cli).trim().toLowerCase() === name.toLowerCase();
    const doc = Array.isArray(doctorClis) ? doctorClis.find(c => c.name === name) : null;
    const account = doc?.accountSummary;
    const targetScopeId = resolveAccountScopeId({
      accountId: (primaryCli && role.accountId) || account?.activeAccountId || 'default',
      primaryCli,
      roleCliHome: role.cliHome,
    });
    const until = cliCooldowns instanceof Map ? (cliCooldowns.get(name) ?? 0) : Number(cliCooldowns?.[name] ?? 0);
    const cdReason = cliCooldownReasons instanceof Map ? cliCooldownReasons.get(name) : cliCooldownReasons?.[name];
    if (until > now) {
      const otherAccountQuotaCooldown = cdReason && !cdReason.blocked && cdReason.kind === 'quota_exceeded' && cdReason.accountId && cdReason.accountId !== targetScopeId;
      if (!otherAccountQuotaCooldown) continue;
    }
    const adapter = adapters instanceof Map ? adapters.get(name) : adapters[name];
    if (!adapter) continue;
    if (doc && (doc.disabled || !['ready', 'ready (lazy)'].includes(doc.status))) continue;
    const scopeSnap = Array.isArray(accountSnapshots)
      ? accountSnapshots.find(s => String(s?.cli ?? '').trim().toLowerCase() === name.toLowerCase() && String(s?.accountId ?? 'default') === targetScopeId)
      : null;
    if (scopeSnap) {
      const end = Date.parse(scopeSnap.cooldownUntil ?? '');
      if (end > now || ((!Number.isFinite(end)) && (scopeSnap.coolingDown || scopeSnap.status === 'rate_limited'))) continue;
      if (['auth_required', 'need_login', 'access_blocked', 'chat_only'].includes(scopeSnap.status)) continue;
    }
    const usesActiveAccount = role.cli !== name || (!role.cliHome && (!role.accountId || role.accountId === account?.activeAccountId));
    if (!scopeSnap && account && usesActiveAccount) {
      const end = Date.parse(account.cooldownUntil ?? '');
      if (end > now || ((!Number.isFinite(end)) && (account.coolingDown || account.status === 'rate_limited'))) continue;
      if (['auth_required', 'need_login', 'access_blocked', 'chat_only'].includes(account.status)) continue;
    }
    const maxConc = Number(adapter.maxConcurrent);
    if (Number.isInteger(maxConc) && maxConc > 0) {
      const cliInUse = runsList.filter(r => r?.cli === name).length;
      if (cliInUse >= maxConc) continue;
    }
    const bin = doc?.bin ?? adapter.detect?.()?.bin ?? null;
    if (!bin) continue;
    eligible.push({ adapter, bin, name, idx, quality: scoreMap.get(name) ?? null, expiry: quotaDeadline(quotaPolicy, name, usesActiveAccount ? doc : null, now) });
  }
  if (eligible.length === 0) return null;

  const earliest = Math.min(...eligible.map(e => e.expiry));
  const pool = Number.isFinite(earliest) ? eligible.filter(e => e.expiry === earliest) : eligible;
  let chosen = pool[0];
  if (preferByStats && pool.length > 1) {
    const primary = pool[0];
    const bestAlt = pool.slice(1)
      .filter(e => e.quality?.confident)
      .sort((a, b) => b.quality.score - a.quality.score)[0];
    if (bestAlt && primary.quality?.confident) {
      const underperforming = primary.quality.passRate < 0.45 && bestAlt.quality.score >= primary.quality.score + 0.2;
      const alwaysBetter = preferByStats === 'always' && bestAlt.quality.score >= primary.quality.score + 0.15;
      if (underperforming || alwaysBetter) {
        chosen = bestAlt;
      }
    }
  }
  return {
    adapter: chosen.adapter,
    bin: chosen.bin,
    ...(Number.isFinite(chosen.expiry) ? { expiresAt: new Date(chosen.expiry).toISOString() } : {}),
    ...(chosen.quality?.confident ? { scoreDetail: chosen.quality } : {}),
  };
}

export function evaluateTaskEligibility({
  role,
  task = null,
  capabilities = ['code'],
  activeRuns = [],
  limits = { total: 2 },
  defaultOneKeys = ['heavy'],
  adapters = null,
  doctorClis = [],
  disabledClis = [],
  cliCooldowns = null,
  cliCooldownReasons = null,
  accountSnapshots = null,
  quotaPolicy = null,
  cliStats = null,
  preferByStats = true,
  minJudged = 3,
  now = Date.now(),
} = {}) {
  const requiredCaps = normalizeTagList([...(role?.needs ?? []), ...(task?.needs ?? [])]);
  const capCheck = hasRequiredCapabilities(requiredCaps, capabilities);
  if (!capCheck.ok) {
    return { ok: false, reason: 'missing_capability', missing: capCheck.missing, demand: {}, selected: null };
  }
  const roleDemand = {
    ...(role?.slots && typeof role.slots === 'object' ? role.slots : {}),
    ...(role?.heavy ? { heavy: Math.max(1, Number(role?.slots?.heavy ?? 1)) } : {}),
  };
  const demand = mergeResourceDemands(roleDemand, task?.slots);
  const slotCheck = canFitResources(demand, { activeRuns, limits, defaultOneKeys });
  if (!slotCheck.ok) {
    return { ok: false, reason: slotCheck.reason === 'slots_full' ? 'slots_full' : 'slots_full', detail: slotCheck.reason, missing: [], demand, selected: null };
  }
  let selected = null;
  if (adapters) {
    selected = selectAvailableCli({ role, adapters, doctorClis, disabledClis, cliCooldowns, cliCooldownReasons, accountSnapshots, quotaPolicy, activeRuns, cliStats, preferByStats, minJudged, now });
    if (!selected) {
      return { ok: false, reason: 'no_ready_cli', missing: [], demand, selected: null };
    }
  }
  return { ok: true, reason: 'eligible', missing: [], demand, selected };
}

export function rankNodesForTask({
  task = {},
  nodes = [],
  defaultOneKeys = ['heavy'],
  cliStats = null,
  minJudged = 3,
} = {}) {
  const targetPc = task?.targetPc ? String(task.targetPc).trim().toLowerCase() : null;
  const requiredCaps = normalizeTagList(task?.needs ?? []);
  const demand = mergeResourceDemands(task?.slots);
  const globalScoreMap = cliStats ? computeCliQualityScores(cliStats, { minJudged }) : new Map();

  return (Array.isArray(nodes) ? nodes : [])
    .map(node => {
      const nodeName = String(node?.name ?? node?.id ?? '').trim().toLowerCase();
      if (node?.online === false) {
        return { node, eligible: false, reason: 'offline', score: -1, missing: [], demand, quality: null };
      }
      if (node?.paused) {
        return { node, eligible: false, reason: 'paused', score: -1, missing: [], demand, quality: null };
      }
      if (targetPc && nodeName !== targetPc && String(node?.id ?? '').toLowerCase() !== targetPc) {
        return { node, eligible: false, reason: 'target_pc_mismatch', score: -1, missing: [], demand, quality: null };
      }
      const capCheck = hasRequiredCapabilities(requiredCaps, node?.capabilities ?? ['code']);
      if (!capCheck.ok) {
        return { node, eligible: false, reason: 'missing_capability', score: -1, missing: capCheck.missing, demand, quality: null };
      }
      const limits = node?.slots ?? { total: 2 };
      const activeRuns = Array.isArray(node?.activeRuns) ? node.activeRuns : [];
      const fit = canFitResources(demand, { activeRuns, limits, defaultOneKeys });
      if (!fit.ok) {
        return { node, eligible: false, reason: fit.reason, score: -1, missing: [], demand, quality: null };
      }
      const totalLimit = Math.max(1, Number(limits.total ?? 2));
      const freeRatio = (totalLimit - fit.used.total) / totalLimit;
      const capCount = normalizeTagList(node?.capabilities ?? []).length;
      const memBonus = Math.min(Number(node?.hardware?.memGb ?? 0) / 64, 1) * 0.25;
      const targetBonus = targetPc ? 10 : 0;
      const readyClis = Array.isArray(node?.clis)
        ? node.clis.filter(c => c?.installed && !c?.disabled && c?.lastSmoke?.kind === 'ready_code')
        : [];
      const readyCliCount = readyClis.length;
      const nodeScoreMap = node?.cliScores ? computeCliQualityScores(node.cliScores, { minJudged }) : globalScoreMap;
      const bestQuality = readyClis
        .map(c => nodeScoreMap.get(c.name) ?? globalScoreMap.get(c.name) ?? null)
        .filter(q => q?.confident)
        .sort((a, b) => b.score - a.score)[0] ?? null;
      const qualityBonus = bestQuality ? Math.max(-0.5, Math.min(0.6, bestQuality.score * 0.5)) : 0;
      const score = Number((targetBonus + freeRatio * 2 + Math.min(readyCliCount, 3) * 0.2 + memBonus + qualityBonus - capCount * 0.01).toFixed(3));
      return { node, eligible: true, reason: 'eligible', score, missing: [], demand, quality: bestQuality };
    })
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return b.score - a.score;
    });
}

// Task totals for the console. Runs whose task is not in the table yet still count as running.
export function countTasks(tasks = [], activeRuns = []) {
  const counts = { todo: 0, running: 0, review: 0, blocked: 0, done: 0 };
  for (const t of tasks) if (t.status in counts) counts[t.status] += 1;
  const known = new Set(tasks.map(t => `${t.repo}:${t.id}`));
  counts.running += activeRuns.filter(r => !known.has(`${r.repo}:${r.task}`)).length;
  return counts;
}
