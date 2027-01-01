// Per-device multi-account pool, quota/credits telemetry, manual 1-click switching,
// and automatic failover on rate-limit/quota exhaustion.
// Security boundaries:
//   - Per-account API keys live solely in <dataDir>/.cli-env.json (0600) under <cli> or <cli>@<accountId>.
//   - Isolated account profile directories live under <dataDir>/accounts/<cli>/<accountId>.
//   - Never returns secret values from list/status APIs or writes secrets to audit logs.
//   - Optional quotaCommand (non-shell string array) is only accepted from local worker.json config, never from HTTP bodies.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listCliEnvKeyNames, deleteCliEnvEntry } from './cli-auth.mjs';
import { sanitizeEnv, spawnProcess, wrapSandbox } from './platform.mjs';
import { canProbeQuota, parseManualQuota, probeQuota, quotaWindows } from './quota.mjs';
import { formatUtcIso, getLocalDateKey, readJsonSafe, writeJsonAtomic } from './state.mjs';

export const DEFAULT_ACCOUNT_ID = 'default';
export const ISOLATED_HOME_SCOPE_RE = /^home:[a-f0-9]{16}$/;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;

export function resolveAccountScopeId({ accountId = DEFAULT_ACCOUNT_ID, primaryCli = true, roleCliHome = null } = {}) {
  const cleanId = String(accountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID;
  const trimmedHome = typeof roleCliHome === 'string' ? roleCliHome.trim() : '';
  if (primaryCli && trimmedHome) {
    return `home:${createHash('sha256').update(path.resolve(trimmedHome)).digest('hex').slice(0, 16)}`;
  }
  return cleanId;
}

export function accountStateKey(cli, accountId = DEFAULT_ACCOUNT_ID) {
  return `${String(cli ?? '').trim().toLowerCase()}:${String(accountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID}`;
}

export function getAccountsRoot(dataDir) {
  return path.join(dataDir, 'accounts');
}

export function accountStatePath(dataDir) {
  return path.join(dataDir, 'account-state.json');
}

export function getAccountHomeDir(dataDir, cli, accountId = DEFAULT_ACCOUNT_ID, mode = 'isolated') {
  const cleanCli = String(cli ?? '').trim().toLowerCase();
  const cleanId = String(accountId ?? DEFAULT_ACCOUNT_ID).trim();
  if (!dataDir || !cleanCli || !cleanId || cleanId === DEFAULT_ACCOUNT_ID || mode === 'system' || mode === 'apikey') {
    return null;
  }
  return path.join(getAccountsRoot(dataDir), cleanCli, cleanId);
}

export function ensureAccountHomeDir(cliHome) {
  if (!cliHome) return null;
  const dirs = [
    cliHome,
    path.join(cliHome, '.config'),
    path.join(cliHome, '.local', 'share'),
    path.join(cliHome, '.cache'),
  ];
  if (process.platform === 'win32') {
    dirs.push(path.join(cliHome, 'AppData', 'Roaming'), path.join(cliHome, 'AppData', 'Local'));
  }
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  return cliHome;
}

function isStrictlyInside(targetPath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function extractQuotaHintFromText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const hint = {};

  // 1. Reset phrases / cooldown duration
  const resetPhrase = raw.match(/(resets?\s+(?:at\s+)?[0-9]{1,2}(?::[0-9]{2})?\s*(?:am|pm)?(?:\s*\([^)]+\))?|额度将于[^\n。;；]{2,40}重置)/i);
  if (resetPhrase) hint.resetText = resetPhrase[1].trim();

  const retrySec = raw.match(/retry[- ]after[:：\s]+(\d+)\s*s?/i);
  if (retrySec) {
    hint.cooldownMs = Math.max(10_000, Math.min(24 * 3600_000, Number(retrySec[1]) * 1000));
  } else {
    const resetIn = raw.match(/resets?\s+in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i);
    if (resetIn && (resetIn[1] || resetIn[2] || resetIn[3])) {
      const ms = (Number(resetIn[1] || 0) * 3600 + Number(resetIn[2] || 0) * 60 + Number(resetIn[3] || 0)) * 1000;
      if (ms > 0) hint.cooldownMs = Math.max(10_000, Math.min(24 * 3600_000, ms));
    }
  }

  // 2. Remaining / limit ratio
  const remMatch = raw.match(/(?:剩余额度|remaining(?:\s+quota)?)[:：\s]*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/i);
  if (remMatch) {
    const remaining = Number(remMatch[1]);
    const limit = Number(remMatch[2]);
    if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0) {
      hint.remaining = remaining;
      hint.limit = limit;
      hint.usedPct = Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)));
    }
  }

  // 3. Credits / balance
  const credMatch = raw.match(/(?:credits?|积分|余额|balance)[:：\s]*\$?(\d+(?:\.\d+)?)/i);
  if (credMatch) {
    const val = Number(credMatch[1]);
    if (Number.isFinite(val)) hint.credits = val;
  }

  return Object.keys(hint).length > 0 ? hint : null;
}

export function parseQuotaCommandOutput(stdout = '', stderr = '', exitCode = 1) {
  const out = String(stdout ?? '').trim();
  const lines = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const text = lines[i];
    if (!text.startsWith('{')) continue;
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const quota = {};
      if (obj.remaining !== undefined && obj.remaining !== null) quota.remaining = Number(obj.remaining);
      if (obj.limit !== undefined && obj.limit !== null) quota.limit = Number(obj.limit);
      if (obj.usedPct !== undefined && obj.usedPct !== null) quota.usedPct = Number(obj.usedPct);
      else if (Number.isFinite(quota.remaining) && Number.isFinite(quota.limit) && quota.limit > 0) {
        quota.usedPct = Math.max(0, Math.min(100, Math.round(((quota.limit - quota.remaining) / quota.limit) * 100)));
      }
      if (obj.unit) quota.unit = String(obj.unit);
      if (obj.plan) quota.plan = String(obj.plan);
      if (obj.resetAt) quota.resetAt = String(obj.resetAt);
      if (obj.text) quota.text = String(obj.text);
      const credits = obj.credits !== undefined && obj.credits !== null && obj.credits !== '' ? Number(obj.credits) : null;
      return { ok: exitCode === 0, quota, credits: Number.isFinite(credits) ? credits : null };
    } catch { /* continue */ }
  }
  const hint = extractQuotaHintFromText(`${out}\n${stderr ?? ''}`);
  return {
    ok: exitCode === 0,
    quota: hint ? { ...hint } : null,
    credits: hint?.credits ?? null,
  };
}

// What an AI writes about its own work is not a meter reading: from output only the reset time is kept.
function withResetText(prev, hint) {
  const { resetText: _old, ...quota } = prev.quota ?? {};
  return { quota: { ...quota, ...(hint?.resetText ? { resetText: hint.resetText } : {}) } };
}

function normalizeCliKey(cli) {
  return String(cli ?? '').trim().toLowerCase();
}

function ensureGroup(config, cli) {
  if (!config.cliAccounts || typeof config.cliAccounts !== 'object' || Array.isArray(config.cliAccounts)) {
    config.cliAccounts = {};
  }
  const key = normalizeCliKey(cli);
  if (!config.cliAccounts[key] || typeof config.cliAccounts[key] !== 'object') {
    config.cliAccounts[key] = {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      autoFailover: false,
      accounts: [],
    };
  }
  const grp = config.cliAccounts[key];
  if (!Array.isArray(grp.accounts)) grp.accounts = [];
  if (typeof grp.autoFailover !== 'boolean') grp.autoFailover = false;
  if (!grp.activeAccountId) grp.activeAccountId = DEFAULT_ACCOUNT_ID;
  return grp;
}

function getEffectiveAccountsList(grp) {
  const explicit = Array.isArray(grp?.accounts) ? grp.accounts : [];
  const hasDefault = explicit.some(a => a && a.id === DEFAULT_ACCOUNT_ID);
  const implicitDefault = {
    id: DEFAULT_ACCOUNT_ID,
    label: '默认账号（系统）',
    mode: 'system',
    enabled: true,
    priority: 1,
    note: '',
    isDefault: true,
  };
  const merged = hasDefault
    ? explicit.map(a => (a.id === DEFAULT_ACCOUNT_ID ? { ...implicitDefault, ...a, mode: a.mode || 'system', isDefault: true } : { ...a, isDefault: false }))
    : [implicitDefault, ...explicit.map(a => ({ ...a, isDefault: false }))];
  return merged.sort((a, b) => (Number(a.priority ?? 10) - Number(b.priority ?? 10)) || a.id.localeCompare(b.id));
}

export function createAccountManager({
  config,
  dataDir,
  baseDir = process.cwd(),
  onSaveConfig = null,
  onAudit = null,
  onChange = null,
  nowFn = () => new Date(),
  spawnFn = spawnProcess,
} = {}) {
  const readState = () => {
    const raw = readJsonSafe(accountStatePath(dataDir), null);
    if (!raw || typeof raw !== 'object' || !raw.accounts || typeof raw.accounts !== 'object') {
      return { accounts: {} };
    }
    return raw;
  };
  const writeState = st => {
    if (!dataDir) return;
    writeJsonAtomic(accountStatePath(dataDir), st);
  };

  // Several accounts for one tool is an option that starts off. Computers that already had extra accounts keep them.
  const isMultiAccount = () => (typeof config?.multiAccount === 'boolean' ? config.multiAccount
    : Object.values(config?.cliAccounts ?? {}).some(g => g?.accounts?.some?.(a => a && a.id !== DEFAULT_ACCOUNT_ID)));
  const usableAccounts = grp => getEffectiveAccountsList(grp).filter(a => a.isDefault || isMultiAccount());
  const needMultiAccount = () => {
    if (!isMultiAccount()) throw new Error('这台电脑没开“多账号”，先到“⋯ → 设置中心”里打开');
  };

  function setMultiAccount(enabled) {
    config.multiAccount = Boolean(enabled);
    if (!config.multiAccount) {
      for (const grp of Object.values(config.cliAccounts ?? {})) {
        if (grp && typeof grp === 'object') Object.assign(grp, { activeAccountId: DEFAULT_ACCOUNT_ID, autoFailover: false });
      }
    }
    onSaveConfig?.();
    onAudit?.({ event: 'multi_account', enabled: config.multiAccount });
    const view = listAccounts();
    onChange?.(view);
    return { ok: true, multiAccount: config.multiAccount, accounts: view };
  }

  function mapSmokeKindToStatus(kind) {
    if (kind === 'ready_code' || kind === 'reached') return 'ready_code';
    if (kind === 'chat_only') return 'chat_only';
    if (kind === 'quota_exceeded' || kind === 'rate_limited') return 'rate_limited';
    if (kind === 'need_login' || kind === 'auth_required') return 'auth_required';
    return 'error';
  }

  function getGroupView(cli, displayName = cli, state = null, nowMs = Date.now(), today = getLocalDateKey(nowFn()), doctorCli = null) {
    const key = normalizeCliKey(cli);
    const grp = config?.cliAccounts?.[key] ?? { activeAccountId: DEFAULT_ACCOUNT_ID, autoFailover: false, accounts: [] };
    const st = state ?? readState();
    const rawList = usableAccounts(grp);
    const activeId = rawList.some(a => a.id === grp.activeAccountId && a.enabled !== false)
      ? grp.activeAccountId
      : (rawList.find(a => a.enabled !== false)?.id ?? DEFAULT_ACCOUNT_ID);

    const accounts = rawList.map(a => {
      const rec = st.accounts[accountStateKey(key, a.id)] ?? {};
      const cooldownUntil = rec.cooldownUntil ? String(rec.cooldownUntil) : null;
      const cooldownMs = cooldownUntil ? Date.parse(cooldownUntil) : 0;
      const coolingDown = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
      const configuredKeys = dataDir ? listCliEnvKeyNames(dataDir, key, a.id) : [];
      const runsToday = rec.runsDate === today ? Number(rec.runsToday ?? 0) : 0;
      const fallbackSmoke = a.isDefault && !rec.status && doctorCli?.lastSmoke ? doctorCli.lastSmoke : null;
      const localAuth = a.isDefault && doctorCli?.localAuth?.detected ? doctorCli.localAuth : null;
      let status = rec.status
        || (fallbackSmoke ? mapSmokeKindToStatus(fallbackSmoke.kind) : null)
        || (localAuth ? 'local_auth' : null)
        || (configuredKeys.length > 0 || a.isDefault ? 'unknown' : 'auth_required');
      let statusLabel = rec.statusLabel
        || (fallbackSmoke ? (fallbackSmoke.label || status) : null)
        || (localAuth ? '本机已登录' : null)
        || (status === 'unknown' ? '待检测' : status);
      let lastError = rec.lastError ?? (fallbackSmoke && !fallbackSmoke.ok ? String(fallbackSmoke.conclusion ?? '') : '');
      // If a local CLI session was refreshed AFTER a stale need_login/auth_required record, surface local_auth cleanly.
      if (localAuth && (status === 'need_login' || status === 'auth_required') && Number.isFinite(localAuth.mtimeMs)) {
        const checkedMs = Date.parse(rec.lastCheckedAt || fallbackSmoke?.testedAt || '');
        if (!Number.isFinite(checkedMs) || localAuth.mtimeMs > checkedMs) {
          status = 'local_auth';
          statusLabel = '本机已登录';
          lastError = '';
        }
      }
      if (coolingDown) {
        status = 'rate_limited';
        statusLabel = '冷却/受限';
      } else if (rec.status === 'rate_limited' && cooldownMs > 0) {
        // The pause is over, so the tool may be used again.
        status = localAuth ? 'local_auth' : 'unknown';
        statusLabel = localAuth ? '本机已登录' : '待检测';
        lastError = '';
      }
      return {
        id: a.id,
        cli: key,
        label: String(a.label || a.id),
        mode: a.mode || (a.isDefault ? 'system' : 'isolated'),
        enabled: a.enabled !== false,
        priority: Number(a.priority ?? (a.isDefault ? 1 : 10)),
        note: String(a.note ?? ''),
        hasQuotaCommand: Array.isArray(a.quotaCommand) && a.quotaCommand.length > 0,
        isDefault: Boolean(a.isDefault),
        isActive: a.id === activeId,
        hasSecrets: configuredKeys.length > 0,
        configuredKeys,
        status,
        statusLabel,
        localAuthLabel: localAuth?.label || '',
        credits: rec.credits !== undefined ? rec.credits : null,
        quota: rec.quota && typeof rec.quota === 'object' ? rec.quota : null,
        quotaWindows: quotaWindows(rec),
        quotaSource: rec.quota?.source === 'manual' ? 'manual' : 'auto',
        quotaUpdatedAt: rec.quota?.updatedAt ?? null,
        canReadQuota: (Array.isArray(a.quotaCommand) && a.quotaCommand.length > 0) || (a.mode !== 'apikey' && canProbeQuota(key, a.id)),
        accountLabel: rec.accountLabel ?? localAuth?.accountLabel ?? '',
        cooldownUntil: coolingDown ? cooldownUntil : null,
        coolingDown,
        runsToday,
        runsTotal: Number(rec.runsTotal ?? 0),
        lastCheckedAt: rec.lastCheckedAt ?? fallbackSmoke?.testedAt ?? null,
        lastUsedAt: rec.lastUsedAt ?? null,
        lastError,
      };
    });

    return {
      cli: key,
      displayName: displayName || key,
      activeAccountId: activeId,
      autoFailover: grp.autoFailover === true,
      accounts,
    };
  }

  function listAccounts({ clis = [] } = {}) {
    const st = readState();
    const nowMs = nowFn().getTime();
    const today = getLocalDateKey(nowFn());
    const seen = new Set();
    const groups = [];

    for (const c of clis) {
      if (!c?.name) continue;
      const key = normalizeCliKey(c.name);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!c.installed && !config?.cliAccounts?.[key]) continue;
      groups.push(getGroupView(key, c.displayName || c.name, st, nowMs, today, c));
    }
    for (const key of Object.keys(config?.cliAccounts ?? {})) {
      const clean = normalizeCliKey(key);
      if (seen.has(clean)) continue;
      seen.add(clean);
      groups.push(getGroupView(clean, clean, st, nowMs, today));
    }

    let totalAccounts = 0;
    let multiCliCount = 0;
    let healthyCount = 0;
    let rateLimitedCount = 0;
    let authRequiredCount = 0;
    for (const g of groups) {
      totalAccounts += g.accounts.length;
      if (g.accounts.length > 1) multiCliCount += 1;
      for (const a of g.accounts) {
        if (!a.enabled) continue;
        if (a.coolingDown || a.status === 'rate_limited') rateLimitedCount += 1;
        else if (a.status === 'auth_required') authRequiredCount += 1;
        else if (a.status === 'ready_code' || a.status === 'chat_only') healthyCount += 1;
      }
    }

    return {
      clis: groups,
      multiAccount: isMultiAccount(),
      summary: { totalAccounts, multiCliCount, healthyCount, rateLimitedCount, authRequiredCount },
    };
  }

  function getSummary({ clis = [] } = {}) {
    return listAccounts({ clis }).summary;
  }

  function resolveAccount(cli, { preferredAccountId = null } = {}) {
    const key = normalizeCliKey(cli);
    const grp = config?.cliAccounts?.[key] ?? { activeAccountId: DEFAULT_ACCOUNT_ID, autoFailover: false, accounts: [] };
    const list = usableAccounts(grp);
    const pref = preferredAccountId ? list.find(a => a.id === preferredAccountId && a.enabled !== false) : null;
    const active = list.find(a => a.id === grp.activeAccountId && a.enabled !== false);
    const chosen = pref ?? active ?? list.find(a => a.enabled !== false) ?? list[0];
    const mode = chosen.mode || (chosen.id === DEFAULT_ACCOUNT_ID ? 'system' : 'isolated');
    const cliHome = getAccountHomeDir(dataDir, key, chosen.id, mode);
    if (cliHome) ensureAccountHomeDir(cliHome);
    return {
      id: chosen.id,
      cli: key,
      label: String(chosen.label || chosen.id),
      mode,
      isDefault: chosen.id === DEFAULT_ACCOUNT_ID,
      cliHome,
      accountsRoot: getAccountsRoot(dataDir),
      quotaCommand: Array.isArray(chosen.quotaCommand) && chosen.quotaCommand.length > 0 ? chosen.quotaCommand : null,
    };
  }

  function upsertAccount(input = {}, { allowQuotaCommand = false, quotaCommand = null } = {}) {
    const cli = normalizeCliKey(input.cli);
    const id = String(input.id ?? '').trim();
    if (!cli || !VALID_SLUG_RE.test(cli)) throw new Error('非法的 CLI 标识名');
    if (!id || !VALID_SLUG_RE.test(id)) throw new Error('非法的账号 ID（仅允许字母/数字/._-）');
    if (id !== DEFAULT_ACCOUNT_ID) needMultiAccount();
    const grp = ensureGroup(config, cli);
    const mode = id === DEFAULT_ACCOUNT_ID
      ? (input.mode === 'apikey' ? 'apikey' : 'system')
      : (['isolated', 'apikey', 'system'].includes(input.mode) ? input.mode : 'isolated');
    const priorityRaw = Number(input.priority ?? (id === DEFAULT_ACCOUNT_ID ? 1 : 10));
    const priority = Number.isFinite(priorityRaw) ? Math.max(0, Math.min(999, Math.floor(priorityRaw))) : 10;

    const idx = grp.accounts.findIndex(a => a && a.id === id);
    const existing = idx >= 0 ? grp.accounts[idx] : {};
    const entry = {
      id,
      label: String(input.label ?? existing.label ?? id).trim() || id,
      mode,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing.enabled !== false),
      priority,
      note: String(input.note ?? existing.note ?? '').trim(),
    };
    if (allowQuotaCommand && Array.isArray(quotaCommand) && quotaCommand.length > 0) {
      entry.quotaCommand = quotaCommand.map(s => String(s)).filter(Boolean);
    } else if (Array.isArray(existing.quotaCommand) && existing.quotaCommand.length > 0) {
      entry.quotaCommand = existing.quotaCommand;
    }

    if (idx >= 0) grp.accounts[idx] = entry;
    else grp.accounts.push(entry);

    const cliHome = getAccountHomeDir(dataDir, cli, id, mode);
    if (cliHome) ensureAccountHomeDir(cliHome);

    onSaveConfig?.();
    const view = listAccounts();
    onChange?.(view);
    return { account: { ...entry, cli, isDefault: id === DEFAULT_ACCOUNT_ID, hasQuotaCommand: Boolean(entry.quotaCommand?.length) }, accounts: view };
  }

  function removeAccount(cli, id, { wipeHome = false } = {}) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(id ?? '').trim();
    if (!cleanCli || !cleanId) throw new Error('缺少 CLI 或账号 ID');
    if (cleanId === DEFAULT_ACCOUNT_ID) throw new Error('不能删除系统默认账号');
    const grp = config?.cliAccounts?.[cleanCli];
    if (!grp || !Array.isArray(grp.accounts)) throw new Error(`未找到账号：${cleanCli}/${cleanId}`);
    const before = grp.accounts.length;
    grp.accounts = grp.accounts.filter(a => a && a.id !== cleanId);
    if (grp.accounts.length === before) throw new Error(`未找到账号：${cleanCli}/${cleanId}`);
    if (grp.activeAccountId === cleanId) grp.activeAccountId = DEFAULT_ACCOUNT_ID;

    if (dataDir) {
      try { deleteCliEnvEntry(dataDir, cleanCli, cleanId); } catch { /* ignore */ }
      if (wipeHome) {
        const cliHome = path.join(getAccountsRoot(dataDir), cleanCli, cleanId);
        const cliRoot = path.join(getAccountsRoot(dataDir), cleanCli);
        if (isStrictlyInside(cliHome, cliRoot) && fs.existsSync(cliHome)) {
          fs.rmSync(cliHome, { recursive: true, force: true });
        }
      }
      const st = readState();
      delete st.accounts[accountStateKey(cleanCli, cleanId)];
      writeState(st);
    }

    onSaveConfig?.();
    const view = listAccounts();
    onChange?.(view);
    return { ok: true, removed: `${cleanCli}:${cleanId}`, accounts: view };
  }

  function switchAccount(cli, accountId, { source = 'ui' } = {}) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(accountId ?? '').trim();
    if (!cleanCli || !cleanId) throw new Error('缺少 CLI 或账号 ID');
    if (cleanId !== DEFAULT_ACCOUNT_ID) needMultiAccount();
    const grp = ensureGroup(config, cleanCli);
    const list = getEffectiveAccountsList(grp);
    const target = list.find(a => a.id === cleanId);
    if (!target) throw new Error(`未找到账号：${cleanCli}/${cleanId}`);
    if (target.enabled === false) throw new Error(`账号 ${cleanId} 已停用，请先启用`);
    const prev = grp.activeAccountId;
    grp.activeAccountId = cleanId;
    onSaveConfig?.();
    onAudit?.({ event: 'account_switch', cli: cleanCli, from: prev, to: cleanId, source });
    const view = listAccounts();
    onChange?.(view);
    return { ok: true, cli: cleanCli, activeAccountId: cleanId, previousAccountId: prev, accounts: view };
  }

  function setAutoFailover(cli, enabled) {
    const cleanCli = normalizeCliKey(cli);
    if (!cleanCli || !VALID_SLUG_RE.test(cleanCli)) throw new Error('非法的 CLI 标识名');
    if (enabled) needMultiAccount();
    const grp = ensureGroup(config, cleanCli);
    grp.autoFailover = Boolean(enabled);
    onSaveConfig?.();
    const view = listAccounts();
    onChange?.(view);
    return { ok: true, cli: cleanCli, autoFailover: grp.autoFailover, accounts: view };
  }

  function recordSmokeResult(cli, accountId = DEFAULT_ACCOUNT_ID, smokeResult = {}) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(accountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID;
    const st = readState();
    const key = accountStateKey(cleanCli, cleanId);
    const prev = st.accounts[key] ?? {};
    const hint = extractQuotaHintFromText(`${smokeResult.output ?? ''}\n${smokeResult.conclusion ?? ''}`);
    const nowIso = formatUtcIso(nowFn());
    let status = (smokeResult.kind === 'reached' ? 'ready_code' : smokeResult.kind) || (smokeResult.ok ? 'ready_code' : 'error');
    if (status === 'rate_limited') status = 'rate_limited';
    const cooldownUntil = status === 'rate_limited'
      ? formatUtcIso(new Date(nowFn().getTime() + (hint?.cooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS)))
      : (status === 'ready_code' || status === 'chat_only' ? null : prev.cooldownUntil ?? null);

    st.accounts[key] = {
      ...prev,
      status,
      statusLabel: smokeResult.label || status,
      lastCheckedAt: nowIso,
      lastError: smokeResult.ok ? '' : String(smokeResult.conclusion ?? smokeResult.action ?? '').slice(0, 240),
      cooldownUntil,
      ...withResetText(prev, smokeResult.ok ? null : hint),
    };
    writeState(st);
    const view = listAccounts();
    onChange?.(view);
    return st.accounts[key];
  }

  function recordCredits(cli, accountId = DEFAULT_ACCOUNT_ID, credits, message = '', extra = {}) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(accountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID;
    const st = readState();
    const key = accountStateKey(cleanCli, cleanId);
    const prev = st.accounts[key] ?? {};
    const prevQuota = prev.quota && typeof prev.quota === 'object' ? prev.quota : {};
    const hasNumbers = (credits !== undefined && credits !== null) || Number(extra?.limit) > 0;
    const nextQuota = {
      // A number read by the sign-in replaces one typed in by hand.
      ...(hasNumbers ? Object.fromEntries(Object.entries(prevQuota).filter(([k]) => !['windows', 'source'].includes(k))) : prevQuota),
      ...(message ? { text: String(message).slice(0, 200) } : {}),
      ...(extra?.text ? { text: String(extra.text).slice(0, 200) } : {}),
      ...(extra?.unit ? { unit: String(extra.unit).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(extra?.remaining)) ? { remaining: Number(extra.remaining) } : {}),
      ...(Number.isFinite(Number(extra?.limit)) && Number(extra.limit) > 0 ? { limit: Number(extra.limit) } : {}),
      ...(hasNumbers ? { updatedAt: formatUtcIso(nowFn()) } : {}),
    };
    if (Number.isFinite(nextQuota.remaining) && Number.isFinite(nextQuota.limit) && nextQuota.limit > 0) {
      nextQuota.usedPct = Math.max(0, Math.min(100, Math.round(((nextQuota.limit - nextQuota.remaining) / nextQuota.limit) * 100)));
    }
    const nextRec = {
      ...prev,
      ...(credits !== undefined && credits !== null ? { credits } : {}),
      quota: nextQuota,
      ...(extra?.accountLabel ? { accountLabel: String(extra.accountLabel).slice(0, 64) } : {}),
    };
    if (extra?.cliLoggedIn === true && prev.status === 'auth_required') {
      nextRec.status = 'unknown';
      nextRec.statusLabel = '本机已登录';
      nextRec.lastError = '';
    }
    st.accounts[key] = nextRec;
    writeState(st);
    const view = listAccounts();
    onChange?.(view);
    return st.accounts[key];
  }

  function recordRunUsage(cli, accountId = DEFAULT_ACCOUNT_ID, {
    ok = true,
    rateLimited = false,
    authRequired = false,
    outputText = '',
    cooldownMs = 0,
    stateAccountId = null,
  } = {}) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(accountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID;
    const storageId = String(stateAccountId ?? cleanId).trim() || cleanId;
    const isIsolatedScope = storageId !== cleanId || ISOLATED_HOME_SCOPE_RE.test(storageId);
    const now = nowFn();
    const nowMs = now.getTime();
    const today = getLocalDateKey(now);
    const st = readState();
    const key = accountStateKey(cleanCli, storageId);
    const prev = st.accounts[key] ?? {};
    const hint = extractQuotaHintFromText(outputText);
    const runsToday = (prev.runsDate === today ? Number(prev.runsToday ?? 0) : 0) + 1;
    const effectiveCooldownMs = rateLimited
      ? (Number(cooldownMs) > 0 ? Number(cooldownMs) : (hint?.cooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS))
      : 0;

    let status = prev.status || 'unknown';
    let statusLabel = prev.statusLabel || '待检测';
    if (rateLimited) { status = 'rate_limited'; statusLabel = '额度受限'; }
    else if (authRequired) { status = 'auth_required'; statusLabel = '未登录'; }
    else if (ok) { status = 'ready_code'; statusLabel = '可写代码'; }

    st.accounts[key] = {
      ...prev,
      status,
      statusLabel,
      runsDate: today,
      runsToday,
      runsTotal: Number(prev.runsTotal ?? 0) + 1,
      lastUsedAt: formatUtcIso(now),
      cooldownUntil: rateLimited ? formatUtcIso(new Date(nowMs + effectiveCooldownMs)) : (ok ? null : prev.cooldownUntil ?? null),
      lastError: rateLimited ? (hint?.resetText ? `额度受限（${hint.resetText}）` : '额度受限') : (authRequired ? '需要重新登录' : ''),
      ...withResetText(prev, rateLimited ? hint : null),
    };
    writeState(st);

    let failoverTo = null;
    const grp = config?.cliAccounts?.[cleanCli];
    if (!isIsolatedScope && rateLimited && grp && grp.autoFailover === true && grp.activeAccountId === cleanId) {
      const list = usableAccounts(grp);
      const candidate = list.find(a => {
        if (a.id === cleanId || a.enabled === false) return false;
        const rec = st.accounts[accountStateKey(cleanCli, a.id)] ?? {};
        const cdMs = rec.cooldownUntil ? Date.parse(rec.cooldownUntil) : 0;
        if (Number.isFinite(cdMs) && cdMs > nowMs) return false;
        if (rec.status === 'auth_required') return false;
        return true;
      });
      if (candidate) {
        grp.activeAccountId = candidate.id;
        failoverTo = candidate.id;
        onSaveConfig?.();
        onAudit?.({ event: 'account_failover', cli: cleanCli, from: cleanId, to: candidate.id, reason: 'rate_limited' });
      }
    }

    onChange?.(listAccounts());
    return { ok: true, failoverTo, state: st.accounts[key] };
  }

  function clearCooldown(cli, stateAccountId = DEFAULT_ACCOUNT_ID) {
    const cleanCli = normalizeCliKey(cli);
    const cleanId = String(stateAccountId ?? DEFAULT_ACCOUNT_ID).trim() || DEFAULT_ACCOUNT_ID;
    const key = accountStateKey(cleanCli, cleanId);
    const st = readState();
    const prev = st.accounts[key];
    if (!prev || (!prev.cooldownUntil && prev.status !== 'rate_limited')) return false;
    const next = { ...prev, cooldownUntil: null };
    if (next.status === 'rate_limited') {
      next.status = 'unknown';
      next.statusLabel = '待检测';
      next.lastError = '';
    }
    st.accounts[key] = next;
    writeState(st);
    onChange?.(listAccounts());
    return true;
  }

  function saveQuota(cli, id, quota, extra = {}) {
    const st = readState();
    const key = accountStateKey(cli, id);
    const { credits: _credits, ...prev } = st.accounts[key] ?? {};
    st.accounts[key] = { ...prev, ...extra, quota: quota ? { ...quota, updatedAt: formatUtcIso(nowFn()) } : null };
    writeState(st);
    const view = listAccounts();
    onChange?.(view);
    return view;
  }

  // For platforms that offer no way to read the number: a person types in what the platform's page shows.
  function setManualQuota(cli, accountId = DEFAULT_ACCOUNT_ID, text = '') {
    const resolved = resolveAccount(cli, { preferredAccountId: accountId });
    if (!String(text ?? '').trim()) return { ok: true, accounts: saveQuota(resolved.cli, resolved.id, null) };
    return { ok: true, accounts: saveQuota(resolved.cli, resolved.id, { ...parseManualQuota(text), source: 'manual' }) };
  }

  function buildProbeSandboxOpts({ cliHome = null, cwd = baseDir, sandboxOpts = null } = {}) {
    const base = {
      workdir: cwd,
      cliHome,
      accountsRoot: getAccountsRoot(dataDir),
      useBwrap: config?.useBwrap !== false,
      sandboxBackend: config?.sandboxBackend ?? 'auto',
      containerConfig: config?.containerSandbox ?? null,
      sharedCaches: config?.sharedCaches ?? null,
      extraConfigDirs: config?.sandboxExtraConfigDirs ?? [],
      extraShareDirs: config?.sandboxExtraShareDirs ?? [],
      disabledClis: config?.disabledClis ?? [],
      hideDirs: config?.sandboxHideDirs ?? [],
    };
    if (sandboxOpts && typeof sandboxOpts === 'object') {
      return { ...base, ...sandboxOpts, workdir: sandboxOpts.workdir ?? cwd, cliHome: sandboxOpts.cliHome ?? cliHome };
    }
    return base;
  }

  async function refreshQuota(cli, accountId = DEFAULT_ACCOUNT_ID, {
    extraEnv = {},
    bin = null,
    cliHomeOverride = null,
    storageAccountId = null,
    sandboxOpts = null,
    sharedCaches = null,
    cwd = null,
  } = {}) {
    const resolved = resolveAccount(cli, { preferredAccountId: accountId });
    const effectiveCliHome = cliHomeOverride || resolved.cliHome || null;
    const stateAccountId = storageAccountId ? String(storageAccountId).trim() : resolved.id;
    const effectiveCwd = cwd || baseDir;
    const env = sanitizeEnv(process.env, {
      cliHome: effectiveCliHome,
      extra: extraEnv,
      sharedCaches: sharedCaches ?? config?.sharedCaches ?? null,
    });
    const probeSandboxOpts = buildProbeSandboxOpts({
      cliHome: effectiveCliHome,
      cwd: effectiveCwd,
      sandboxOpts,
    });
    if (!resolved.quotaCommand) {
      const quota = resolved.mode !== 'apikey' && canProbeQuota(resolved.cli, resolved.id)
        ? await probeQuota(resolved.cli, {
            bin,
            env,
            cwd: effectiveCwd,
            sandboxOpts: probeSandboxOpts,
            spawnFn,
            envSanitized: true,
            dataDir,
          })
        : null;
      if (!quota) return { ok: false, hasQuotaCommand: false, error: '这次没读到额度' };
      const { accountFingerprint, ...cleanQuota } = quota;
      if (Object.hasOwn(quota, 'accountFingerprint')) {
        recordAccountFingerprint(resolved.cli, stateAccountId, accountFingerprint);
      }
      return { ok: true, hasQuotaCommand: false, quota: cleanQuota, credits: null, accounts: saveQuota(resolved.cli, stateAccountId, { ...cleanQuota, source: 'auto' }) };
    }
    const wrapped = wrapSandbox(resolved.quotaCommand[0], resolved.quotaCommand.slice(1), probeSandboxOpts);
    const proc = await spawnFn(wrapped.cmd, wrapped.args, {
      cwd: effectiveCwd,
      env,
      timeoutMs: 30_000,
    });
    const parsed = parseQuotaCommandOutput(proc.stdout, proc.stderr, proc.timedOut ? 124 : (proc.code ?? 1));
    const read = quotaWindows(parsed).length > 0;
    const view = read
      ? saveQuota(resolved.cli, stateAccountId, { ...parsed.quota, source: 'auto' }, { lastCheckedAt: formatUtcIso(nowFn()), ...(parsed.credits !== null ? { credits: parsed.credits } : {}) })
      : listAccounts();
    return { hasQuotaCommand: true, ...parsed, ok: parsed.ok && read, ...(read ? {} : { error: '这次没读到额度' }), accounts: view };
  }

  function recordAccountFingerprint(cli, accountId = DEFAULT_ACCOUNT_ID, fingerprint = '') {
    const raw = fingerprint == null ? '' : String(fingerprint).trim().toLowerCase();
    const key = accountStateKey(cli, accountId);
    const st = readState();
    const prev = st.accounts[key] ?? {};
    const prevFp = typeof prev.accountFingerprint === 'string' ? prev.accountFingerprint.trim().toLowerCase() : '';
    if (!raw) {
      if (!prevFp) return true;
      const { accountFingerprint: _fp, quota: _q, cooldownUntil: _cd, lastError: _err, ...rest } = prev;
      if (rest.status === 'rate_limited') {
        rest.status = 'unknown';
        rest.statusLabel = '待检测';
      }
      st.accounts[key] = rest;
      writeState(st);
      return true;
    }
    if (!/^[a-f0-9]{64}$/.test(raw)) return false;
    if (prevFp === raw) return true;
    const next = prevFp
      ? { ...prev, accountFingerprint: raw, quota: null, cooldownUntil: null, lastError: '' }
      : { ...prev, accountFingerprint: raw };
    if (prevFp && next.status === 'rate_limited') {
      next.status = 'unknown';
      next.statusLabel = '待检测';
    }
    st.accounts[key] = next;
    writeState(st);
    return true;
  }

  function getAccountRoutingKey(cli, accountId = DEFAULT_ACCOUNT_ID) {
    const cleanCli = normalizeCliKey(cli);
    const rec = readState().accounts[accountStateKey(cleanCli, accountId)] ?? {};
    const fp = typeof rec.accountFingerprint === 'string' ? rec.accountFingerprint.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(fp)) return '';
    return createHash('sha256').update(`agent-fleet-route-pool-v1:${cleanCli}:${fp}`).digest('hex');
  }

  function listRoutingSnapshots({ clis = [], pc = 'local' } = {}) {
    const st = readState();
    const view = listAccounts({ clis });
    const nowMs = nowFn().getTime();
    const out = [];
    const seen = new Set();
    const toAccountKey = (cli, rec) => {
      const fp = typeof rec?.accountFingerprint === 'string' ? rec.accountFingerprint.trim().toLowerCase() : '';
      return /^[a-f0-9]{64}$/.test(fp)
        ? createHash('sha256').update(`agent-fleet-route-pool-v1:${cli}:${fp}`).digest('hex')
        : '';
    };
    for (const grp of view.clis ?? []) {
      for (const a of grp.accounts ?? []) {
        if (a.enabled === false) continue;
        const stateKey = accountStateKey(grp.cli, a.id);
        seen.add(stateKey);
        const rec = st.accounts[stateKey] ?? {};
        const accountKey = toAccountKey(grp.cli, rec);
        out.push({
          cli: grp.cli,
          pc: String(pc || 'local'),
          accountId: a.id,
          accountKey,
          identityVerified: Boolean(accountKey),
          isActive: Boolean(a.isActive),
          status: a.status,
          coolingDown: Boolean(a.coolingDown),
          cooldownUntil: a.cooldownUntil ?? null,
          quotaWindows: a.quotaWindows ?? [],
          quota: a.quota ?? null,
          quotaUpdatedAt: a.quotaUpdatedAt ?? null,
        });
      }
    }
    for (const [stateKey, rec] of Object.entries(st.accounts ?? {})) {
      if (seen.has(stateKey)) continue;
      const sep = stateKey.indexOf(':');
      if (sep <= 0) continue;
      const cli = stateKey.slice(0, sep);
      const id = stateKey.slice(sep + 1);
      if (!ISOLATED_HOME_SCOPE_RE.test(id)) continue;
      const accountKey = toAccountKey(cli, rec);
      const cooldownUntil = rec.cooldownUntil ? String(rec.cooldownUntil) : null;
      const cooldownMs = cooldownUntil ? Date.parse(cooldownUntil) : 0;
      const coolingDown = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
      const expiredCooldown = !coolingDown && rec.status === 'rate_limited' && cooldownMs > 0;
      out.push({
        cli,
        pc: String(pc || 'local'),
        accountId: id,
        accountKey,
        identityVerified: Boolean(accountKey),
        isActive: false,
        status: coolingDown ? 'rate_limited' : (expiredCooldown ? 'unknown' : (rec.status || 'unknown')),
        coolingDown,
        cooldownUntil: coolingDown ? cooldownUntil : null,
        quotaWindows: quotaWindows(rec),
        quota: rec.quota && typeof rec.quota === 'object' ? rec.quota : null,
        quotaUpdatedAt: rec.quota?.updatedAt ?? null,
      });
    }
    return out;
  }

  return {
    listAccounts,
    getSummary,
    resolveAccount,
    upsertAccount,
    removeAccount,
    switchAccount,
    setAutoFailover,
    setMultiAccount,
    recordSmokeResult,
    recordCredits,
    recordRunUsage,
    clearCooldown,
    refreshQuota,
    setManualQuota,
    recordAccountFingerprint,
    getAccountRoutingKey,
    listRoutingSnapshots,
  };
}
