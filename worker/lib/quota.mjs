// Remaining quota per AI tool, in the unit the platform itself uses (percent or credits).
// Only asks the tools' own usage queries; never sends a prompt, so reading costs nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBinary, sanitizeEnv, spawnProcess, wrapSandbox } from './platform.mjs';
import { readCodexLimitsWithIdentity } from './codex-probe.mjs';
import { resolveActiveGithubToken } from './github-auth.mjs';
import { toolOf } from './plugins.mjs';

const PROBE_TIMEOUT_MS = 25_000;
const clampPct = n => Math.max(0, Math.min(100, Math.round(n * 10) / 10));
const toIso = v => {
  const d = typeof v === 'number' ? new Date(v * 1000) : new Date(String(v ?? ''));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};
const spanLabel = mins => {
  if (!(mins > 0)) return '';
  if (mins % 1440 === 0) return mins === 10_080 ? '每周' : mins >= 40_320 && mins <= 44_640 ? '每月' : `每 ${mins / 1440} 天`;
  return `每 ${Math.round(mins / 6) / 10} 小时`;
};

export function parseCodexLimits(result) {
  const r = result?.rateLimits ?? {};
  const windows = [r.primary, r.secondary].filter(w => Number.isFinite(w?.usedPercent)).map(w => ({
    label: spanLabel(w.windowDurationMins),
    remainingPct: clampPct(100 - w.usedPercent),
    resetAt: w.resetsAt ? toIso(w.resetsAt) : undefined,
  }));
  const balance = Number(r.credits?.balance);
  if (r.credits?.hasCredits && Number.isFinite(balance)) windows.push({ label: '另购', remaining: balance, unit: '积分' });
  return windows.length ? { windows, ...(r.planType ? { plan: String(r.planType).slice(0, 24) } : {}) } : null;
}

export function parseCopilotUser(user) {
  const q = user?.quota_snapshots?.premium_interactions;
  if (!q) return null;
  const plan = user.copilot_plan ? { plan: String(user.copilot_plan).slice(0, 24) } : {};
  if (q.unlimited) return { windows: [{ label: '每月', unlimited: true }], ...plan };
  const remaining = Number(q.quota_remaining ?? q.remaining);
  const limit = Number(q.entitlement);
  if (!Number.isFinite(remaining) || !(limit > 0)) return null;
  return {
    windows: [{
      label: '每月',
      remaining,
      limit,
      unit: q.token_based_billing ? '积分' : '次',
      remainingPct: clampPct((remaining / limit) * 100),
      resetAt: user.quota_reset_date ? toIso(user.quota_reset_date) : undefined,
    }],
    ...plan,
  };
}

export function parseGrokUsage(out) {
  if (!out || out.status !== 'ok') return null;
  const usedPct = Number(out.usedPercent);
  if (!Number.isFinite(usedPct)) return null;
  const periodMap = {
    monthly: '每月',
    weekly: '每周',
    daily: '每天',
    '5h': '每 5 小时',
  };
  const label = periodMap[String(out.period ?? '').trim().toLowerCase()] ?? '';
  return {
    windows: [{
      label,
      remainingPct: clampPct(100 - usedPct),
      ...(out.resetsAt ? { resetAt: toIso(out.resetsAt) } : {}),
    }],
    ...(out.plan ? { plan: String(out.plan).slice(0, 24) } : {}),
  };
}

export function parseCursorCliUsage(out) {
  if (!out || out.status === 'error' || !Array.isArray(out.windows)) return null;
  const periodMap = {
    'billing cycle': '每月',
    monthly: '每月',
    weekly: '每周',
    daily: '每天',
    '5h': '每 5 小时',
  };
  const windows = [];
  for (const w of out.windows) {
    const usedPct = Number(w?.used_pct);
    if (!Number.isFinite(usedPct)) continue;
    const secs = Number(w?.seconds);
    const label = secs > 0
      ? spanLabel(Math.round(secs / 60))
      : (periodMap[String(w?.name ?? '').trim().toLowerCase()] ?? '');
    windows.push({
      label,
      remainingPct: clampPct(100 - usedPct),
      ...(w?.resets_at ? { resetAt: toIso(w.resets_at) } : {}),
    });
  }
  return windows.length ? { windows, ...(out.plan ? { plan: String(out.plan).slice(0, 24) } : {}) } : null;
}

export function parseClaudeUsage(out, { plan = '' } = {}) {
  if (!out || typeof out !== 'object') return null;
  const windows = [];
  const addWin = (entry, label, group = '') => {
    const usedPct = Number(entry?.utilization);
    if (!Number.isFinite(usedPct)) return;
    windows.push({
      ...(group ? { group } : {}),
      label,
      remainingPct: clampPct(100 - usedPct),
      ...(entry?.resets_at ? { resetAt: toIso(entry.resets_at) } : {}),
    });
  };
  addWin(out.five_hour, '每 5 小时');
  addWin(out.seven_day, '每周');
  addWin(out.seven_day_sonnet, '每周', 'Sonnet');
  addWin(out.seven_day_opus, '每周', 'Opus');
  if (out.extra_usage?.is_enabled) {
    const usedPct = Number(out.extra_usage.utilization);
    const limit = Number(out.extra_usage.monthly_limit);
    const used = Number(out.extra_usage.used_credits);
    if (Number.isFinite(usedPct)) {
      windows.push({
        label: '额外额度',
        remainingPct: clampPct(100 - usedPct),
        ...(Number.isFinite(used) && limit > 0 ? { remaining: Math.max(0, Math.round((limit - used) * 100) / 100), limit, unit: '积分' } : {}),
      });
    } else if (Number.isFinite(used) && limit > 0) {
      const remaining = Math.max(0, Math.round((limit - used) * 100) / 100);
      windows.push({
        label: '额外额度',
        remaining,
        limit,
        unit: '积分',
        remainingPct: clampPct((remaining / limit) * 100),
      });
    }
  }
  const cleanPlan = String(plan ?? '').trim().slice(0, 24);
  return windows.length ? { windows, ...(cleanPlan ? { plan: cleanPlan } : {}) } : null;
}

export function readClaudeOauthCredentials({ homeDir = os.homedir() } = {}) {
  const candidates = [
    path.join(homeDir, '.claude', '.credentials.json'),
    path.join(homeDir, '.config', 'claude', '.credentials.json'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const oauth = raw?.claudeAiOauth ?? raw;
      const accessToken = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim() : '';
      if (!accessToken) continue;
      return {
        accessToken,
        subscriptionType: typeof oauth?.subscriptionType === 'string' ? oauth.subscriptionType.trim() : '',
      };
    } catch { /* try next */ }
  }
  return null;
}

export function parseAgyUsage(out) {
  const windows = [];
  for (const g of out?.command?.data?.groups ?? []) {
    for (const b of g.buckets ?? []) {
      if (b.disabled || typeof b.remaining_fraction !== 'number') continue;
      windows.push({
        group: String(g.name ?? '').replace(/ models?$/i, '').replace(/ and /i, '、').slice(0, 40),
        label: b.window === 'weekly' ? '每周' : b.window === '5h' ? '每 5 小时' : String(b.name ?? '').slice(0, 24),
        remainingPct: clampPct(b.remaining_fraction * 100),
        resetAt: b.reset_time ? toIso(b.reset_time) : undefined,
      });
    }
  }
  return windows.length ? { windows } : null;
}

// A plugin says where in the answer the numbers are, like `data.groups.total`; a list on the way is added up.
function pick(obj, where) {
  let vals = [obj];
  for (const key of where.split('.')) vals = vals.flat().map(v => v?.[key]).filter(v => v !== undefined && v !== null);
  vals = vals.flat();
  return vals.length > 1 ? vals.reduce((n, v) => n + (Number(v) || 0), 0) : vals[0];
}

export function parsePluginQuota(spec, out) {
  if (!out || (spec.ok && !pick(out, spec.ok))) return null;
  const remaining = Number(pick(out, spec.remaining) ?? NaN);
  if (!Number.isFinite(remaining)) return null;
  const limit = spec.limit.map(w => Number(pick(out, w))).find(n => n > 0) ?? 0;
  const plan = spec.plan && pick(out, spec.plan);
  return {
    windows: [{ label: '', remaining: Math.round(remaining * 100) / 100, unit: spec.unit, ...(limit > 0 ? { limit, remainingPct: clampPct((remaining / limit) * 100) } : {}) }],
    ...(plan ? { plan: String(plan).slice(0, 24) } : {}),
  };
}

const parseJson = text => { try { return JSON.parse(text); } catch { return null; } };

const PROBES = {
  codex: async ({ bin, env, cwd, sandboxOpts }) => {
    const probed = await readCodexLimitsWithIdentity({ bin, env, cwd, sandboxOpts });
    if (!probed?.result) return null;
    const parsed = parseCodexLimits(probed.result);
    if (!parsed) return null;
    return { ...parsed, accountFingerprint: probed.accountFingerprint ?? null };
  },
  // Read Anthropic OAuth usage directly outside bwrap so ~/.claude/.credentials.json is accessible.
  claude: async ({ sandboxOpts, fetchFn = fetch }) => {
    if (typeof fetchFn !== 'function') return null;
    const creds = readClaudeOauthCredentials({ homeDir: sandboxOpts?.cliHome || os.homedir() });
    if (!creds?.accessToken) return null;
    try {
      const res = await fetchFn('https://api.anthropic.com/api/oauth/usage', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/2.1',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res?.ok) return null;
      return parseClaudeUsage(await res.json(), { plan: creds.subscriptionType || '' });
    } catch {
      return null;
    }
  },
  agy: async ({ bin, env, cwd, sandboxOpts, spawnFn }) => {
    const wrapped = wrapSandbox(bin, ['usage', '--json'], sandboxOpts ? { ...sandboxOpts, workdir: cwd } : { workdir: cwd });
    return parseAgyUsage(parseJson((await spawnFn(wrapped.cmd, wrapped.args, { cwd, env, timeoutMs: PROBE_TIMEOUT_MS })).stdout));
  },
  grok: async ({ bin, env, cwd, sandboxOpts, spawnFn }) => {
    const wrapped = wrapSandbox(bin, ['usage', '--json'], sandboxOpts ? { ...sandboxOpts, workdir: cwd } : { workdir: cwd });
    return parseGrokUsage(parseJson((await spawnFn(wrapped.cmd, wrapped.args, { cwd, env, timeoutMs: PROBE_TIMEOUT_MS })).stdout));
  },
  cursor: async ({ env, cwd, sandboxOpts, spawnFn }) => {
    const opts = sandboxOpts ? { ...sandboxOpts, workdir: cwd } : { workdir: cwd };
    const grokBin = findBinary(['grok']);
    if (grokBin) {
      const wrapped = wrapSandbox(grokBin, ['usage', '--json'], opts);
      const parsed = parseGrokUsage(parseJson((await spawnFn(wrapped.cmd, wrapped.args, { cwd, env, timeoutMs: PROBE_TIMEOUT_MS })).stdout));
      if (parsed) return parsed;
    }
    const cuBin = findBinary(['cursor-cli-usage']);
    if (!cuBin) return null;
    const wrapped = wrapSandbox(cuBin, ['json'], opts);
    return parseCursorCliUsage(parseJson((await spawnFn(wrapped.cmd, wrapped.args, { cwd, env, timeoutMs: PROBE_TIMEOUT_MS })).stdout));
  },
  // Copilot's allowance belongs to the GitHub login; read directly (never inside bwrap, which blocks ~/.config/gh and keyrings)
  // and reuse Soloyard's saved GitHub token when available so nodes without standalone `gh` login still report live quota.
  copilot: async ({ env, cwd, spawnFn, dataDir = null, fetchFn = fetch, githubToken = null }) => {
    let token = typeof githubToken === 'string' && githubToken.trim() ? githubToken.trim() : '';
    if (!token && dataDir && typeof fetchFn === 'function') {
      try {
        const active = await resolveActiveGithubToken({ dataDir });
        token = typeof active?.token === 'string' ? active.token.trim() : '';
      } catch { /* fall through to gh cli */ }
    }
    if (token && typeof fetchFn === 'function') {
      try {
        const res = await fetchFn('https://api.github.com/copilot_internal/user', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'User-Agent': 'GitHubCopilotChat/0.26.0',
            'Editor-Version': 'vscode/1.99.0',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (res?.ok) {
          const parsed = parseCopilotUser(await res.json());
          if (parsed) return parsed;
        }
      } catch { /* fall through to gh cli */ }
    }
    const ghBin = findBinary(['gh']) || 'gh';
    const out = await spawnFn(ghBin, ['api', '/copilot_internal/user'], { cwd, env, timeoutMs: PROBE_TIMEOUT_MS });
    return parseCopilotUser(parseJson(out?.stdout));
  },
};

export const canProbeQuota = (cli, accountId = 'default') => Boolean(toolOf(cli)?.quota || PROBES[cli]) && (cli !== 'copilot' || accountId === 'default');

export async function probeQuota(cli, { bin, env = process.env, cwd = process.cwd(), sandboxOpts = null, spawnFn = spawnProcess, envSanitized = false, dataDir = null, fetchFn = fetch, githubToken = null } = {}) {
  const spec = toolOf(cli)?.quota;
  if (!bin || !(spec || PROBES[cli])) return null;
  const safeEnv = envSanitized ? env : sanitizeEnv(env ?? process.env);
  try {
    if (!spec) return await PROBES[cli]({ bin, env: safeEnv, cwd, sandboxOpts, spawnFn, dataDir, fetchFn, githubToken });
    const wrapped = wrapSandbox(bin, spec.args, sandboxOpts ? { ...sandboxOpts, workdir: cwd } : { workdir: cwd });
    return parsePluginQuota(spec, parseJson((await spawnFn(wrapped.cmd, wrapped.args, { cwd, env: safeEnv, timeoutMs: PROBE_TIMEOUT_MS })).stdout));
  } catch { return null; }
}

// What a person reads off the platform's own page: `66%`, `1886.72`, or `1886/5000`.
export function parseManualQuota(text) {
  const raw = String(text ?? '').trim().replace(/[,，\s]/g, '').replace(/^剩余?|积分$/g, '');
  const pct = /^(\d+(?:\.\d+)?)[%％]$/.exec(raw);
  if (pct && Number(pct[1]) <= 100) return { windows: [{ label: '', remainingPct: clampPct(Number(pct[1])) }] };
  const num = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(raw);
  if (!num) throw new Error('只能填百分比或数字，例如 66%、1886.72 或 1886/5000');
  const remaining = Number(num[1]);
  const limit = Number(num[2] ?? 0);
  return { windows: [{ label: '', remaining, unit: '积分', ...(limit > 0 ? { limit, remainingPct: clampPct((remaining / limit) * 100) } : {}) }] };
}

// One shape for the console, whatever the numbers came from.
export function quotaWindows({ quota = null, credits = null } = {}) {
  if (Array.isArray(quota?.windows)) return quota.windows;
  const remaining = quota?.remaining == null ? NaN : Number(quota.remaining);
  const limit = Number(quota?.limit);
  const total = credits == null || credits === '' ? NaN : Number(credits);
  const unit = quota?.unit || '积分';
  const out = [];
  if (Number.isFinite(remaining) && limit > 0) out.push({ label: '', remaining, limit, unit, remainingPct: clampPct((remaining / limit) * 100) });
  if (Number.isFinite(total) && total !== remaining) out.push({ label: out.length ? '合计' : '', remaining: total, unit });
  return out;
}

// A tool with several groups of models still works while one of them has quota left.
export function isQuotaLow(windows, { belowPct = 5, now = Date.now() } = {}) {
  const groups = new Map();
  for (const w of windows ?? []) {
    if (w.unlimited || !Number.isFinite(w.remainingPct)) continue;
    const pct = w.resetAt && Date.parse(w.resetAt) <= now ? 100 : w.remainingPct;
    groups.set(w.group ?? '', Math.min(groups.get(w.group ?? '') ?? 100, pct));
  }
  return groups.size > 0 && Math.max(...groups.values()) < belowPct;
}
