// Pure configuration parsing, validation, sanitization, and mutation helpers
// shared by FleetRunner, Control UI, and tests.
import { parseStoreUrl } from './code-link.mjs';
import crypto from 'node:crypto';
import { listTeamTemplates } from './team-templates.mjs';
import { normalizeEffort, normalizeModelId, normalizeModelProfile } from './model-policy.mjs';
import { listRolePresets } from './roles.mjs';
import { resolveSharedCaches, SANDBOX_BACKENDS } from './platform.mjs';
import { maskWebhookUrl, validateWebhookUrl } from './notify.mjs';
import { normalizeResourceMap } from './scheduler.mjs';
import { sanitizeSigninConfig } from './signin.mjs';

export function normalizeRepoSlug(input) {
  let raw = String(input ?? '').trim();
  if (!raw) throw new Error('先选一个项目，或者填“账号名/项目名”');
  raw = raw
    .replace(/^git@github\.com:/i, '')
    .replace(/^ssh:\/\/git@github\.com\//i, '')
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(raw)) {
    throw new Error('项目写得不对：写“账号名/项目名”；GitHub 上的项目也可以直接粘贴网址');
  }
  return raw;
}

export function parseJoinCommand(input) {
  const tokens = String(input ?? '')
    .trim()
    .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    ?.map(t => t.replace(/^["']|["']$/g, '')) ?? [];
  if (tokens.length === 0) throw new Error('粘贴内容为空');
  let i = 0;
  if (['soloyard', 'agent-fleet'].includes(tokens[i]) || tokens[i]?.endsWith('agent-fleet.mjs')) i += 1;
  if (tokens[i] === 'join') i += 1;
  const url = tokens[i];
  const token = tokens[i + 1];
  let pc = null;
  for (let j = i + 2; j < tokens.length; j += 1) {
    if (tokens[j] === '--pc' && tokens[j + 1]) {
      pc = tokens[j + 1];
      j += 1;
    } else if (tokens[j].startsWith('--pc=')) {
      pc = tokens[j].slice(5);
    }
  }
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('没找到云服务器地址（要以 https:// 开头）');
  }
  if (!token) {
    throw new Error('没找到这台电脑的密钥');
  }
  return { url, token, pc };
}

export function parsePeerPairingCode(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('先粘贴配对码');
  if (raw.startsWith('fleet-peer://')) {
    const rest = raw.slice('fleet-peer://'.length);
    const parts = rest.split('#');
    const url = (parts[0] ?? '').trim().replace(/\/+$/, '');
    const token = (parts[1] ?? '').trim();
    let name = '';
    try { name = decodeURIComponent(parts[2] ?? '').trim(); } catch { name = (parts[2] ?? '').trim(); }
    if (!/^(?:https?:\/\/|relay:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$)/i.test(url)) {
      throw new Error('配对码不完整，请重新复制');
    }
    if (!token) throw new Error('配对码缺少访问密钥');
    return { url, token, name };
  }
  if (/^(?:https?:\/\/|relay:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$)/i.test(raw)) {
    return { url: raw.replace(/\/+$/, ''), token: '', name: '' };
  }
  throw new Error('这不是配对码。到那台电脑的控制台里点“电脑 → 生成配对码”，再整段复制过来');
}

export function deriveRelayBaseUrl(trigger) {
  const raw = String(trigger?.url ?? '').trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '').replace(/\/events$/i, '');
}

const VALID_NODE_ROLES = new Set(['auto', 'standalone', 'hub', 'worker']);

export function resolveEffectiveNodeRole(config = {}) {
  const explicit = String(config?.nodeRole ?? 'auto').trim().toLowerCase();
  if (explicit === 'standalone' || explicit === 'hub' || explicit === 'worker') return explicit;
  if (Array.isArray(config?.ui?.peers) && config.ui.peers.length > 0) return 'hub';
  const isRelay = config?.trigger?.mode === 'bell-sse';
  const hasRemoteToken = Boolean(config?.ui?.accessToken);
  const hasWorkerRoles = Array.isArray(config?.projects) && config.projects.some(p => Array.isArray(p?.roles) && p.roles.length > 0);
  if (isRelay && (hasRemoteToken || hasWorkerRoles)) return 'worker';
  return 'standalone';
}

export function isCliDisabled(config = {}, name = '') {
  const clean = String(name ?? '').trim().toLowerCase();
  if (!clean) return false;
  const list = Array.isArray(config?.disabledClis) ? config.disabledClis : [];
  return list.some(item => String(item ?? '').trim().toLowerCase() === clean);
}

export function assertCliEnabled(config = {}, name = '', action = '使用') {
  const clean = String(name ?? '').trim().toLowerCase();
  if (isCliDisabled(config, clean)) {
    const err = new Error(`${clean} 已在 disabledClis 中禁用，禁止${action}`);
    err.statusCode = 400;
    err.code = 'cli_disabled';
    throw err;
  }
}

export function applyRolePresetUpsert(config, input = {}) {
  const key = String(input?.key ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(key)) {
    throw new Error('角色预设 key 只能包含小写字母、数字、-、_');
  }
  if (!Array.isArray(config.rolePresets)) config.rolePresets = [];
  if (input?.delete) {
    config.rolePresets = config.rolePresets.filter(p => String(p?.key ?? '').trim().toLowerCase() !== key);
    return { deleted: key, presets: listRolePresets(config.rolePresets) };
  }
  const id = String(input?.id ?? key).trim();
  const label = String(input?.label ?? id).trim();
  if (!id || !label) throw new Error('角色预设需要有效的 id 与 label');
  const splitList = v => (Array.isArray(v) ? v : String(v ?? '').split(/[,，\s]+/))
    .map(s => String(s ?? '').trim())
    .filter(Boolean);
  const preset = {
    key,
    label,
    id,
    ...(input.aliases !== undefined ? { aliases: splitList(input.aliases) } : {}),
    ...(input.needs !== undefined ? { needs: splitList(input.needs) } : {}),
    ...(input.does ? { does: String(input.does).trim() } : {}),
    ...(input.doesNot ? { doesNot: String(input.doesNot).trim() } : {}),
    ...(input.allowedScope ? { allowedScope: String(input.allowedScope).trim() } : {}),
    ...(input.heavy !== undefined ? { heavy: Boolean(input.heavy) } : {}),
    ...(Object.keys(normalizeResourceMap(input.slots)).length ? { slots: normalizeResourceMap(input.slots) } : {}),
    ...(input.promptExtra ? { promptExtra: String(input.promptExtra).trim() } : {}),
  };
  const idx = config.rolePresets.findIndex(p => String(p?.key ?? '').trim().toLowerCase() === key);
  if (idx >= 0) config.rolePresets[idx] = preset;
  else config.rolePresets.push(preset);
  return { preset, presets: listRolePresets(config.rolePresets) };
}

const validTool = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name) && !Object.hasOwn(Object.prototype, name);

// Never forward raw profile or quota objects: config files can have additional private fields.
function toolMap(input, normalize, { strict = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (strict) throw new Error('请按 AI 工具填写默认模型');
    return {};
  }
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!validTool(name)) {
      if (strict) throw new Error('无效的 AI 工具名称');
      continue;
    }
    try {
      const entry = normalize(value);
      if (entry) out[name] = entry;
    } catch (err) {
      if (strict) throw err;
    }
  }
  return out;
}

const VALID_REVIEW_DEFAULT_MODES = new Set(['auto', 'auto+batch', 'manager', 'manual', 'step', 'concentrated']);
const VALID_REVIEWERS = new Set(['lead', 'gm', 'user', 'custom']);
const VALID_REVIEW_TIMINGS = new Set(['immediate', 'batch_end', 'manual']);
const VALID_ON_FAILURE = new Set(['retry', 'fallback_ai', 'manual']);
const VALID_SCHEDULE_MODES = new Set(['auto_parallel', 'sequential']);

function sanitizeReviewPolicy(policy = {}, { strict = false } = {}) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    if (strict) throw new Error('验收策略格式不对');
    return {};
  }
  const out = {};
  if (policy.defaultMode !== undefined && policy.defaultMode !== null && String(policy.defaultMode).trim() !== '') {
    const mode = String(policy.defaultMode).trim().toLowerCase();
    if (!VALID_REVIEW_DEFAULT_MODES.has(mode)) {
      if (strict) throw new Error(`不支持的默认验收方式：${policy.defaultMode}`);
    } else {
      out.defaultMode = mode;
    }
  }
  if (policy.reviewer !== undefined && policy.reviewer !== null && String(policy.reviewer).trim() !== '') {
    const r = String(policy.reviewer).trim().toLowerCase();
    if (!VALID_REVIEWERS.has(r)) {
      if (strict) throw new Error(`不支持的验收人：${policy.reviewer}`);
    } else {
      out.reviewer = r;
    }
  }
  if (policy.reviewerCli !== undefined) {
    const rc = String(policy.reviewerCli ?? '').trim();
    if (!rc) out.reviewerCli = '';
    else if (validTool(rc)) out.reviewerCli = rc;
    else if (strict) throw new Error(`无效的验收软件：${rc}`);
  }
  if (policy.reviewerModel !== undefined) {
    out.reviewerModel = normalizeModelId(policy.reviewerModel);
    if (normalizeEffort(policy.reviewerEffort)) out.reviewerEffort = normalizeEffort(policy.reviewerEffort);
  }
  if (policy.timing !== undefined && policy.timing !== null && String(policy.timing).trim() !== '') {
    const t = String(policy.timing).trim().toLowerCase();
    if (!VALID_REVIEW_TIMINGS.has(t)) {
      if (strict) throw new Error(`不支持的验收时机：${policy.timing}`);
    } else {
      out.timing = t;
    }
  }
  if (policy.autoRework !== undefined) {
    out.autoRework = Boolean(policy.autoRework);
  }
  if (policy.maxRework !== undefined && policy.maxRework !== null && policy.maxRework !== '') {
    const n = Math.floor(Number(policy.maxRework));
    if (Number.isFinite(n)) out.maxRework = Math.max(0, Math.min(10, n));
    else if (strict) throw new Error('自动返工上限应为 0 到 10 的整数');
  }
  if (policy.secondaryReview && typeof policy.secondaryReview === 'object' && !Array.isArray(policy.secondaryReview)) {
    const rev = String(policy.secondaryReview.reviewer ?? 'gm').trim().toLowerCase();
    out.secondaryReview = {
      enabled: Boolean(policy.secondaryReview.enabled),
      reviewer: ['gm', 'user', 'lead'].includes(rev) ? rev : 'gm',
    };
  }
  if (policy.onFailure !== undefined && policy.onFailure !== null && String(policy.onFailure).trim() !== '') {
    const f = String(policy.onFailure).trim().toLowerCase();
    if (!VALID_ON_FAILURE.has(f)) {
      if (strict) throw new Error(`不支持的验收失败处理方式：${policy.onFailure}`);
    } else {
      out.onFailure = f;
    }
  }
  if (policy.fallbackOnCooldown !== undefined) {
    out.fallbackOnCooldown = Boolean(policy.fallbackOnCooldown);
  }
  if (policy.batchReview !== undefined) {
    if (typeof policy.batchReview === 'boolean') out.batchReview = policy.batchReview;
    else if (strict) throw new Error('批量验收开关格式不对');
  }
  if (policy.batchMaxTasks !== undefined && policy.batchMaxTasks !== null && policy.batchMaxTasks !== '') {
    const n = Math.floor(Number(policy.batchMaxTasks));
    if (Number.isFinite(n) && n >= 2 && n <= 12) out.batchMaxTasks = n;
    else if (strict) throw new Error('单批最多合并验收条数应为 2 到 12 的整数');
  }
  if (policy.batchMaxDiffLines !== undefined && policy.batchMaxDiffLines !== null && policy.batchMaxDiffLines !== '') {
    const n = Math.floor(Number(policy.batchMaxDiffLines));
    if (Number.isFinite(n) && n >= 200 && n <= 5000) out.batchMaxDiffLines = n;
    else if (strict) throw new Error('单批验收改动行数上限应为 200 到 5000 的整数');
  }
  if (policy.tieredReview && typeof policy.tieredReview === 'object' && !Array.isArray(policy.tieredReview)) {
    const tr = policy.tieredReview;
    if (tr.enabled !== undefined && typeof tr.enabled !== 'boolean') {
      if (strict) throw new Error('分层验收开关格式不对');
    }
    if (tr.autoAcceptLowRisk !== undefined && typeof tr.autoAcceptLowRisk !== 'boolean') {
      if (strict) throw new Error('L0 自动放行开关格式不对');
    }
    const tOut = {
      enabled: tr.enabled === true,
      autoAcceptLowRisk: tr.autoAcceptLowRisk === true,
    };
    const maxLines = Math.floor(Number(tr.maxLowRiskLines));
    tOut.maxLowRiskLines = Number.isFinite(maxLines) ? Math.max(10, Math.min(200, maxLines)) : 40;
    const maxFiles = Math.floor(Number(tr.maxLowRiskFiles));
    tOut.maxLowRiskFiles = Number.isFinite(maxFiles) ? Math.max(1, Math.min(10, maxFiles)) : 5;
    if (tr.l1Cli !== undefined) {
      const l1 = String(tr.l1Cli ?? '').trim();
      if (!l1) tOut.l1Cli = '';
      else if (validTool(l1)) tOut.l1Cli = l1;
      else if (strict) throw new Error(`无效的 L1 初审软件：${l1}`);
    }
    if (tr.l1Model !== undefined) {
      tOut.l1Model = normalizeModelId(tr.l1Model);
      if (normalizeEffort(tr.l1Effort)) tOut.l1Effort = normalizeEffort(tr.l1Effort);
    }
    out.tieredReview = tOut;
  }
  return out;
}

function sanitizeSchedulePolicy(policy = {}, { strict = false } = {}) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    if (strict) throw new Error('调度策略格式不对');
    return {};
  }
  const out = {};
  if (policy.mode !== undefined && policy.mode !== null && String(policy.mode).trim() !== '') {
    const m = String(policy.mode).trim().toLowerCase();
    if (!VALID_SCHEDULE_MODES.has(m)) {
      if (strict) throw new Error(`不支持的调度方式：${policy.mode}`);
    } else {
      out.mode = m;
    }
  }
  return out;
}

function sanitizeReportPolicy(policy = {}, { strict = false, prev = null } = {}) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    if (strict) throw new Error('汇报策略格式不对');
    return {};
  }
  const out = {};
  if (policy.autoBatchReport !== undefined) out.autoBatchReport = Boolean(policy.autoBatchReport);
  else if (prev?.autoBatchReport !== undefined) out.autoBatchReport = Boolean(prev.autoBatchReport);
  if (policy.alertOnlyActionable !== undefined) out.alertOnlyActionable = Boolean(policy.alertOnlyActionable);
  else if (prev?.alertOnlyActionable !== undefined) out.alertOnlyActionable = Boolean(prev.alertOnlyActionable);
  if (policy.clearWebhook === true || policy.webhookUrl === '' || policy.webhookUrl === null) {
    // explicitly cleared
  } else if (policy.webhookUrl !== undefined) {
    if (strict) {
      out.webhookUrl = validateWebhookUrl(policy.webhookUrl);
    } else {
      try { out.webhookUrl = validateWebhookUrl(policy.webhookUrl); } catch { /* ignore invalid on read */ }
    }
  } else if (prev?.webhookUrl) {
    out.webhookUrl = prev.webhookUrl;
  }
  return out;
}

function sanitizeQuotaPolicy(policy = {}) {
  return {
    preferExpiring: policy?.preferExpiring === true,
    resumeCodex: policy?.resumeCodex === true,
    reservedClis: Array.isArray(policy?.reservedClis) ? [...new Set(policy.reservedClis.filter(validTool))] : [],
    expiresAt: toolMap(policy?.expiresAt, iso => {
      if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(iso)) return '';
      return new Date(iso).toISOString();
    }),
  };
}

function sanitizeAutoRouting(policy = {}, { strict = false } = {}) {
  if (policy === null || policy === undefined) return { enabled: false, minJudged: 3 };
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    if (strict) throw new Error('Auto 智能路由配置格式不对');
    return { enabled: false, minJudged: 3 };
  }
  if (strict && policy.enabled !== undefined && typeof policy.enabled !== 'boolean') {
    throw new Error('Auto 智能路由开关格式不对');
  }
  const rawMin = policy.minJudged;
  let minJudged = 3;
  if (rawMin !== undefined) {
    const n = Math.floor(Number(rawMin));
    if (!Number.isFinite(n) || n < 1 || n > 50) {
      if (strict) throw new Error('Auto 最少样本数应在 1 到 50 之间');
    } else {
      minJudged = n;
    }
  }
  return {
    enabled: policy.enabled === true,
    minJudged,
  };
}

function storeLabel(config, url) {
  const s = (config?.stores ?? []).find(x => x.id === parseStoreUrl(url).id);
  return { name: s?.mine ? config.pc : s?.name ?? '', ...(s?.mine ? { mine: true } : {}) };
}

export function sanitizeWorkerConfig(config, configPath = null) {
  const tr = config?.trigger ?? { mode: 'direct' };
  const rawNodeRole = String(config?.nodeRole ?? 'auto').trim().toLowerCase();
  return {
    pc: config?.pc ?? 'local',
    nodeRole: VALID_NODE_ROLES.has(rawNodeRole) ? rawNodeRole : 'auto',
    effectiveNodeRole: resolveEffectiveNodeRole(config),
    ...(config?.setup ? { setup: { link: config.setup.link, merge: config.setup.merge } } : {}),
    configPath,
    modelProfiles: toolMap(config?.modelProfiles, normalizeModelProfile),
    quotaPolicy: sanitizeQuotaPolicy(config?.quotaPolicy),
    autoRouting: sanitizeAutoRouting(config?.autoRouting),
    ...(config?.reviewPolicy && typeof config.reviewPolicy === 'object' ? { reviewPolicy: sanitizeReviewPolicy(config.reviewPolicy) } : {}),
    ...(config?.schedulePolicy && typeof config.schedulePolicy === 'object' ? { schedulePolicy: sanitizeSchedulePolicy(config.schedulePolicy) } : {}),
    ...(config?.reportPolicy && typeof config.reportPolicy === 'object' ? {
      reportPolicy: (() => {
        const rp = sanitizeReportPolicy(config.reportPolicy);
        const { webhookUrl, ...rest } = rp;
        return { ...rest, ...(webhookUrl ? maskWebhookUrl(webhookUrl) : { hasWebhook: false }) };
      })(),
    } : {}),
    trigger: {
      mode: tr.mode ?? 'direct',
      baseUrl: deriveRelayBaseUrl(tr),
      hasToken: Boolean(tr.token),
      pollIntervalMs: Number(tr.pollIntervalMs ?? 60_000),
    },
    projects: (config?.projects ?? []).map(p => ({
      repo: p.repo,
      ...(p.displayName ? { displayName: p.displayName } : {}),
      branch: p.branch ?? 'dev',
      taskSource: p.taskSource ?? 'markdown-plan',
      ...(p.modelDefaults ? { modelDefaults: toolMap(p.modelDefaults, normalizeModelId) } : {}),
      ...(Array.isArray(p.setupCommand) && p.setupCommand.length ? { setupCommand: p.setupCommand } : {}),
      ...(p.ownMerging === true ? { ownMerging: true } : {}),
      ...(parseStoreUrl(p.url) ? { url: p.url, store: storeLabel(config, p.url) } : {}),
      ...(p.reviewPolicy && typeof p.reviewPolicy === 'object' ? { reviewPolicy: sanitizeReviewPolicy(p.reviewPolicy) } : {}),
      roles: (p.roles ?? []).map(r => ({
        id: r.id,
        cli: r.cli,
        onlyNamed: Boolean(r.onlyNamed),
        ...(r.model ? { model: r.model } : {}),
        ...(r.effort ? { effort: r.effort } : {}),
        ...(Array.isArray(r.aliases) && r.aliases.length ? { aliases: r.aliases } : {}),
        ...(Array.isArray(r.fallbackClis) && r.fallbackClis.length ? { fallbackClis: r.fallbackClis } : {}),
        ...(Array.isArray(r.needs) && r.needs.length ? { needs: r.needs } : {}),
        ...(Array.isArray(r.testCommand) && r.testCommand.length ? { testCommand: r.testCommand } : {}),
        ...(r.does ? { does: r.does } : {}),
        ...(r.doesNot ? { doesNot: r.doesNot } : {}),
        ...(r.allowedScope ? { allowedScope: r.allowedScope } : {}),
        ...(r.heavy !== undefined ? { heavy: Boolean(r.heavy) } : {}),
        ...(r.slots ? { slots: r.slots } : {}),
        ...(r.promptExtra ? { promptExtra: r.promptExtra } : {}),
      })),
    })),
    capabilities: config?.capabilities ?? ['code'],
    slots: config?.slots ?? { total: 2 },
    exclusiveResources: Array.isArray(config?.exclusiveResources) ? config.exclusiveResources : [],
    disabledClis: config?.disabledClis ?? [],
    ...(config?.runGuard && typeof config.runGuard === 'object' ? { runGuard: { ...config.runGuard } } : {}),
    ...(config?.budgets && typeof config.budgets === 'object' ? { budgets: { ...config.budgets } } : {}),
    ...(config?.sandboxBackend ? { sandboxBackend: String(config.sandboxBackend).trim().toLowerCase() } : {}),
    ...(config?.sharedCaches && typeof config.sharedCaches === 'object' ? { sharedCaches: resolveSharedCaches(config.sharedCaches) } : {}),
    ...(config?.optionalModules && typeof config.optionalModules === 'object' ? { optionalModules: { signin: Boolean(config.optionalModules.signin) } } : {}),
    signin: sanitizeSigninConfig(config),
    rolePresets: listRolePresets(config?.rolePresets),
    teamTemplates: listTeamTemplates(config?.teamTemplates),
    remoteAccess: {
      enabled: (config?.ui?.host ?? '127.0.0.1') !== '127.0.0.1',
      host: config?.ui?.host ?? '127.0.0.1',
      port: Number(config?.ui?.port ?? 4310),
      hasToken: Boolean(config?.ui?.accessToken),
      relayPairingReady: Boolean(config?.ui?.accessToken && (config?.trigger?.mode === 'bell-sse')),
    },
    peers: (config?.ui?.peers ?? []).map(p => ({
      id: p.id,
      name: p.name,
      url: p.url,
      hasToken: Boolean(p.token),
    })),
  };
}

export function applyRemoteAccessUpdate(config, { enabled, rotateToken = false, relayOnly = false } = {}) {
  config.ui = {
    enabled: true,
    host: '127.0.0.1',
    port: 4310,
    locale: 'zh-CN',
    ...(config.ui ?? {}),
  };
  if (relayOnly) {
    if (!config.ui.accessToken || rotateToken) {
      config.ui.accessToken = crypto.randomBytes(24).toString('base64url');
    }
    return {
      enabled: config.ui.host !== '127.0.0.1',
      relayOnly: true,
      host: config.ui.host,
      port: Number(config.ui.port ?? 4310),
      token: config.ui.accessToken ?? '',
    };
  }
  const nextEnabled = Boolean(enabled);
  if (nextEnabled) {
    if (!config.ui.accessToken || rotateToken) {
      config.ui.accessToken = crypto.randomBytes(24).toString('base64url');
    }
    config.ui.host = '0.0.0.0';
  } else {
    config.ui.host = '127.0.0.1';
  }
  return {
    enabled: nextEnabled,
    host: config.ui.host,
    port: Number(config.ui.port ?? 4310),
    token: config.ui.accessToken ?? '',
  };
}

export function applyPeerUpsert(config, { id, name, url, token, pairingCode } = {}) {
  let nextUrl = String(url ?? '').trim().replace(/\/+$/, '');
  let nextToken = String(token ?? '').trim();
  let nextName = String(name ?? '').trim();

  if (pairingCode && String(pairingCode).trim()) {
    const parsed = parsePeerPairingCode(pairingCode);
    nextUrl = parsed.url;
    if (parsed.token) nextToken = parsed.token;
    if (!nextName && parsed.name) nextName = parsed.name;
  }
  const isRelay = /^relay:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/i.test(nextUrl);
  if (!isRelay && !/^https?:\/\//i.test(nextUrl)) {
    throw new Error('电脑地址不对，请粘贴完整的配对码');
  }
  if (isRelay) nextUrl = `relay://${nextUrl.slice(8)}`;

  config.ui = { enabled: true, host: '127.0.0.1', port: 4310, locale: 'zh-CN', ...(config.ui ?? {}) };
  if (!Array.isArray(config.ui.peers)) config.ui.peers = [];

  const existingIdx = config.ui.peers.findIndex(p => (id && p.id === id) || p.url === nextUrl);
  const existing = existingIdx >= 0 ? config.ui.peers[existingIdx] : null;
  const finalToken = nextToken || existing?.token || '';
  if (!finalToken) {
    throw new Error('请填写目标电脑的访问密钥（或直接粘贴配对码）');
  }

  let peerId = String(id || existing?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!peerId) {
    let baseSlug = nextName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    if (!baseSlug) {
      if (isRelay) baseSlug = nextUrl.slice(8).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      else {
        try { baseSlug = new URL(nextUrl).hostname.toLowerCase().replace(/[^a-z0-9_-]/g, '-'); } catch { baseSlug = 'node'; }
      }
    }
    peerId = baseSlug || 'node';
    let n = 2;
    while (peerId === 'local' || config.ui.peers.some(p => p.id === peerId)) {
      peerId = `${baseSlug || 'node'}-${n++}`;
    }
  }
  if (peerId === 'local') throw new Error('电脑名字不能叫 local');

  const record = {
    id: peerId,
    name: nextName || existing?.name || peerId,
    url: nextUrl,
    token: finalToken,
  };
  if (existingIdx >= 0) config.ui.peers[existingIdx] = record;
  else config.ui.peers.push(record);
  return { id: record.id, name: record.name, url: record.url, hasToken: true };
}

export function applyPeerRemove(config, peerId) {
  const clean = String(peerId ?? '').trim();
  if (!clean) throw new Error('没说要移除哪台电脑');
  if (config.ui?.peers) {
    config.ui.peers = config.ui.peers.filter(p => p.id !== clean);
  }
  return { removed: clean };
}

export function applyProjectUpsert(config, input = {}) {
  const repo = normalizeRepoSlug(input.repo);
  const branch = String(input.branch ?? 'dev').trim() || 'dev';
  const splitList = val => (Array.isArray(val) ? val : String(val ?? '').split(/[,，\s]+/))
    .map(s => String(s ?? '').trim())
    .filter(Boolean);
  const parseCmd = val => {
    if (Array.isArray(val)) return val.map(s => String(s ?? '').trim()).filter(Boolean);
    const raw = String(val ?? '').trim();
    if (!raw) return [];
    return raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(t => t.replace(/^["']|["']$/g, '')) ?? [];
  };

  if (!Array.isArray(config.projects)) config.projects = [];
  const idx = config.projects.findIndex(p => p.repo === repo);
  const prev = idx >= 0 ? config.projects[idx] : {};
  // Nothing marks a GitHub issue as done yet, so an AI would do it over and over. Saving an old project that has it moves it to plan.md.
  if (input.taskSource === 'github-issues' && prev.taskSource !== 'github-issues') throw new Error('还不能用 GitHub Issues 当任务表，请用 plan.md 任务表');
  const taskSource = 'markdown-plan';
  const displayName = input.displayName !== undefined
    ? String(input.displayName ?? '').trim()
    : String(prev.displayName ?? '').trim();
  const prevRoleMap = new Map((prev.roles ?? []).map(pr => [pr.id, pr]));

  const rawRoles = Array.isArray(input.roles) ? input.roles : [];
  const seenRoleIds = new Set();
  for (const r of rawRoles) {
    const id = String(r?.id ?? '').trim();
    if (!id) continue;
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,30}$/u.test(id)) throw new Error(`岗位名“${id}”不能用：只能用文字、数字、短横线，中间不能有空格`);
    if (seenRoleIds.has(id)) throw new Error(`岗位名“${id}”重复了`);
    seenRoleIds.add(id);
    const cli = String(r?.cli ?? '').trim();
    if (cli && Array.isArray(input.knownClis) && !input.knownClis.includes(cli) && prevRoleMap.get(id)?.cli !== cli) {
      throw new Error(`岗位“${id}”选的 AI 工具“${cli}”不存在，可选：${input.knownClis.join('、')}`);
    }
  }
  const roles = rawRoles
    .map(r => {
      const id = String(r?.id ?? '').trim();
      const cli = String(r?.cli ?? '').trim();
      if (!id || !cli) return null;
      const old = prevRoleMap.get(id) ?? {};
      const aliases = r.aliases !== undefined ? splitList(r.aliases) : (Array.isArray(old.aliases) ? old.aliases : []);
      const fallbackClis = r.fallbackClis !== undefined ? splitList(r.fallbackClis) : (Array.isArray(old.fallbackClis) ? old.fallbackClis : []);
      const needs = r.needs !== undefined ? splitList(r.needs) : (Array.isArray(old.needs) ? old.needs : []);
      const testCommand = r.testCommand !== undefined ? parseCmd(r.testCommand) : (Array.isArray(old.testCommand) ? old.testCommand : []);
      const promptExtra = r.promptExtra !== undefined ? String(r.promptExtra ?? '').trim() : String(old.promptExtra ?? '').trim();
      const does = r.does !== undefined ? String(r.does ?? '').trim() : String(old.does ?? '').trim();
      const doesNot = r.doesNot !== undefined ? String(r.doesNot ?? '').trim() : String(old.doesNot ?? '').trim();
      const allowedScope = r.allowedScope !== undefined ? String(r.allowedScope ?? '').trim() : String(old.allowedScope ?? '').trim();
      const model = r.model !== undefined ? normalizeModelId(r.model) : (old.cli === cli ? old.model : '');
      const effort = r.effort !== undefined ? normalizeEffort(r.effort, { strict: true }) : (old.cli === cli ? old.effort : '');
      const baseSlots = normalizeResourceMap(r.slots && typeof r.slots === 'object' ? r.slots : old.slots);
      const hasHeavyFlag = r.heavy !== undefined;
      const heavy = hasHeavyFlag ? Boolean(r.heavy) : Boolean(old.heavy || Number(baseSlots.heavy ?? 0) > 0);
      if (hasHeavyFlag) {
        if (heavy) baseSlots.heavy = Math.max(1, Number(baseSlots.heavy ?? 1));
        else delete baseSlots.heavy;
      } else if (heavy && !baseSlots.heavy) {
        baseSlots.heavy = 1;
      }
      const slots = Object.keys(baseSlots).length > 0 ? baseSlots : undefined;
      return {
        id,
        cli,
        onlyNamed: Boolean(r?.onlyNamed),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(aliases.length ? { aliases } : {}),
        ...(fallbackClis.length ? { fallbackClis } : {}),
        ...(needs.length ? { needs } : {}),
        ...(testCommand.length ? { testCommand } : {}),
        ...(does ? { does } : {}),
        ...(doesNot ? { doesNot } : {}),
        ...(allowedScope ? { allowedScope } : {}),
        ...(heavy ? { heavy: true } : {}),
        ...(promptExtra ? { promptExtra } : {}),
        ...(slots ? { slots } : {}),
        ...(old.cliHome ? { cliHome: old.cliHome } : {}),
        ...(old.workspaceDir ? { workspaceDir: old.workspaceDir } : {}),
      };
    })
    .filter(Boolean);

  const project = { ...prev, repo, branch, taskSource, roles };
  // Only an address on a computer that this one knows; anything else keeps coming from GitHub.
  const at = parseStoreUrl(input.url);
  if (at && at.repo === repo && !prev.repo) {
    if (!(config.stores ?? []).some(s => s.id === at.id)) throw new Error('这个项目存在别的电脑上，这台还没连上它。到主电脑上点“同步到全部电脑”');
    project.url = input.url;
  }
  if (input.modelDefaults !== undefined) {
    const models = toolMap(input.modelDefaults, normalizeModelId, { strict: true });
    if (Object.keys(models).length) project.modelDefaults = models;
    else delete project.modelDefaults;
  }
  if (input.reviewPolicy !== undefined) {
    if (input.reviewPolicy === null) {
      delete project.reviewPolicy;
    } else {
      const rp = sanitizeReviewPolicy(input.reviewPolicy, { strict: true });
      if (Object.keys(rp).length) project.reviewPolicy = rp;
      else delete project.reviewPolicy;
    }
  }
  if (input.setupCommand !== undefined) {
    project.setupCommand = parseCmd(input.setupCommand);
    if (!project.setupCommand.length) delete project.setupCommand;
  }
  if (input.ownMerging === true) project.ownMerging = true;
  else if (input.ownMerging === false) delete project.ownMerging;
  if (displayName) project.displayName = displayName;
  else delete project.displayName;
  if (idx >= 0) config.projects[idx] = project;
  else config.projects.push(project);
  return { project };
}

export function applyRelayUpdate(config, {
  mode,
  url,
  token,
  pc,
  joinCommand,
  pollIntervalMs,
  slotsTotal,
  nodeRole,
  runGuard,
  budgets,
  sharedCaches,
  sandboxBackend,
  optionalModules,
  modelProfiles,
  quotaPolicy,
  autoRouting,
  reviewPolicy,
  schedulePolicy,
  reportPolicy,
  setup,
} = {}) {
  let nextUrl = url ? String(url).trim() : '';
  let nextToken = token ? String(token).trim() : '';
  let nextPc = pc !== undefined && pc !== null ? String(pc).trim() : '';
  let nextMode = mode ? String(mode).trim() : '';

  if (nodeRole !== undefined && nodeRole !== null && String(nodeRole).trim() !== '') {
    const cleanRole = String(nodeRole).trim().toLowerCase();
    if (!VALID_NODE_ROLES.has(cleanRole)) {
      throw new Error(`没有这种用法：${nodeRole}`);
    }
    config.nodeRole = cleanRole;
  }

  // How this computer hears about work and who merges it for new projects, as picked in the setup wizard.
  if (setup !== undefined && setup !== null) {
    if (!['none', 'lan', 'relay'].includes(setup.link) || !['computer', 'github'].includes(setup.merge)) throw new Error('没有这种搭配，重新选一次');
    config.setup = { link: setup.link, merge: setup.merge };
  }

  if (runGuard !== undefined) {
    if (runGuard === null) {
      delete config.runGuard;
    } else if (typeof runGuard === 'object' && !Array.isArray(runGuard)) {
      const clampInt = (v, min, max, fallback) => {
        if (v === undefined || v === null || v === '') return fallback;
        const n = Math.floor(Number(v));
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
      };
      const prev = config.runGuard && typeof config.runGuard === 'object' ? config.runGuard : {};
      config.runGuard = {
        ...prev,
        ...(runGuard.maxRepeatErrors !== undefined ? { maxRepeatErrors: clampInt(runGuard.maxRepeatErrors, 0, 20, 4) } : {}),
        ...(runGuard.idleMinutes !== undefined ? { idleMinutes: clampInt(runGuard.idleMinutes, 0, 120, 25) } : {}),
        ...(runGuard.maxDeletedFiles !== undefined ? { maxDeletedFiles: clampInt(runGuard.maxDeletedFiles, 0, 500, 15) } : {}),
        ...(runGuard.maxDeletedLines !== undefined ? { maxDeletedLines: clampInt(runGuard.maxDeletedLines, 0, 10000, 500) } : {}),
      };
    }
  }

  if (budgets !== undefined) {
    if (budgets === null) {
      delete config.budgets;
    } else if (typeof budgets === 'object' && !Array.isArray(budgets)) {
      const prev = config.budgets && typeof config.budgets === 'object' ? config.budgets : {};
      const next = { ...prev };
      if (budgets.dailyRuns !== undefined) {
        const n = Math.floor(Number(budgets.dailyRuns));
        if (Number.isFinite(n) && n > 0) next.dailyRuns = n;
        else delete next.dailyRuns;
      }
      if (budgets.dailyMinutes !== undefined) {
        const n = Math.floor(Number(budgets.dailyMinutes));
        if (Number.isFinite(n) && n > 0) next.dailyMinutes = n;
        else delete next.dailyMinutes;
      }
      if (Object.keys(next).length > 0) config.budgets = next;
      else delete config.budgets;
    }
  }

  if (sharedCaches !== undefined) {
    if (sharedCaches === null) {
      delete config.sharedCaches;
    } else if (typeof sharedCaches === 'object' && !Array.isArray(sharedCaches)) {
      const clean = resolveSharedCaches(sharedCaches);
      if (Object.keys(clean).length > 0) config.sharedCaches = clean;
      else delete config.sharedCaches;
    }
  }

  if (sandboxBackend !== undefined && sandboxBackend !== null && String(sandboxBackend).trim() !== '') {
    const clean = String(sandboxBackend).trim().toLowerCase();
    if (!SANDBOX_BACKENDS.includes(clean)) {
      throw new Error(`不支持的沙箱后端：${sandboxBackend}`);
    }
    config.sandboxBackend = clean;
  }

  if (optionalModules !== undefined && optionalModules !== null && typeof optionalModules === 'object' && !Array.isArray(optionalModules)) {
    const prev = config.optionalModules && typeof config.optionalModules === 'object' ? config.optionalModules : {};
    config.optionalModules = {
      ...prev,
      ...(optionalModules.signin !== undefined ? { signin: Boolean(optionalModules.signin) } : {}),
    };
  }

  if (modelProfiles !== undefined) {
    if (modelProfiles === null) {
      delete config.modelProfiles;
    } else {
      const mapped = toolMap(modelProfiles, v => {
        const p = normalizeModelProfile(v);
        return (p.models.length || p.defaultModel || p.fallbackModels.length || p.effort) ? p : null;
      }, { strict: true });
      if (Object.keys(mapped).length) config.modelProfiles = mapped;
      else delete config.modelProfiles;
    }
  }

  if (quotaPolicy !== undefined) {
    if (quotaPolicy === null) {
      delete config.quotaPolicy;
    } else if (typeof quotaPolicy === 'object' && !Array.isArray(quotaPolicy)) {
      const next = { ...config.quotaPolicy };
      if (quotaPolicy.preferExpiring !== undefined) next.preferExpiring = quotaPolicy.preferExpiring === true;
      if (quotaPolicy.resumeCodex !== undefined) {
        if (typeof quotaPolicy.resumeCodex !== 'boolean') throw new Error('Codex 额度续接开关格式不对');
        next.resumeCodex = quotaPolicy.resumeCodex;
      }
      if (quotaPolicy.reservedClis !== undefined) {
        const raw = quotaPolicy.reservedClis;
        const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、\s]+/) : [];
        next.reservedClis = [...new Set(list.map(s => String(s ?? '').trim()).filter(validTool))];
      }
      if (quotaPolicy.expiresAt !== undefined) {
        const input = quotaPolicy.expiresAt && typeof quotaPolicy.expiresAt === 'object' && !Array.isArray(quotaPolicy.expiresAt)
          ? quotaPolicy.expiresAt
          : {};
        const expiresAt = {};
        for (const [k, v] of Object.entries(input)) {
          if (!validTool(k) || !v) continue;
          const s = String(v).trim();
          const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T23:59:59.000Z` : s;
          const ms = Date.parse(iso);
          if (!Number.isFinite(ms)) throw new Error(`额度到期时间格式不对：${k}`);
          expiresAt[k] = new Date(ms).toISOString();
        }
        next.expiresAt = expiresAt;
      }
      config.quotaPolicy = next;
    }
  }

  if (autoRouting !== undefined) {
    if (autoRouting === null) {
      delete config.autoRouting;
    } else {
      const merged = { ...(config.autoRouting && typeof config.autoRouting === 'object' ? config.autoRouting : {}), ...(typeof autoRouting === 'object' && !Array.isArray(autoRouting) ? autoRouting : {}) };
      if (typeof autoRouting !== 'object' || Array.isArray(autoRouting)) throw new Error('Auto 智能路由配置格式不对');
      if (autoRouting.enabled !== undefined && typeof autoRouting.enabled !== 'boolean') {
        throw new Error('Auto 智能路由开关格式不对');
      }
      config.autoRouting = sanitizeAutoRouting(merged, { strict: true });
    }
  }

  if (reviewPolicy !== undefined) {
    if (reviewPolicy === null) {
      delete config.reviewPolicy;
    } else {
      const rp = sanitizeReviewPolicy(reviewPolicy, { strict: true });
      if (Object.keys(rp).length) config.reviewPolicy = rp;
      else delete config.reviewPolicy;
    }
  }

  if (schedulePolicy !== undefined) {
    if (schedulePolicy === null) {
      delete config.schedulePolicy;
    } else {
      const sp = sanitizeSchedulePolicy(schedulePolicy, { strict: true });
      if (Object.keys(sp).length) config.schedulePolicy = sp;
      else delete config.schedulePolicy;
    }
  }

  if (reportPolicy !== undefined) {
    if (reportPolicy === null) {
      delete config.reportPolicy;
    } else {
      const rpt = sanitizeReportPolicy(reportPolicy, { strict: true, prev: config.reportPolicy });
      if (Object.keys(rpt).length) config.reportPolicy = rpt;
      else delete config.reportPolicy;
    }
  }

  if (joinCommand && String(joinCommand).trim()) {
    const parsed = parseJoinCommand(joinCommand);
    nextUrl = parsed.url;
    nextToken = parsed.token;
    if (!nextPc && parsed.pc) nextPc = parsed.pc;
    if (!nextMode) nextMode = 'bell-sse';
  }

  if (nextPc && nextPc !== config.pc && !/^[a-z0-9][a-z0-9-]{0,30}$/.test(nextPc)) {
    throw new Error('电脑名字只能用小写英文、数字和短横线，最多 31 个字');
  }
  if (nextPc) config.pc = nextPc;
  if (slotsTotal !== undefined && slotsTotal !== null && slotsTotal !== '') {
    const n = Math.floor(Number(slotsTotal));
    if (Number.isFinite(n) && n >= 1) {
      config.slots = { ...(config.slots ?? {}), total: Math.min(16, n) };
    }
  }

  const explicitMode = Boolean(nextMode);
  if (explicitMode && setup !== undefined && setup !== null) {
    const wantRelay = nextMode === 'bell-sse';
    const linkIsRelay = setup.link === 'relay';
    if (wantRelay !== linkIsRelay) {
      throw new Error('设置搭配和通知方式不一致，请重新选择');
    }
  }
  // Keep setup.link and trigger.mode synchronized without overwriting pending relay setup on unrelated edits.
  if (!explicitMode && setup !== undefined && setup !== null) {
    if (setup.link === 'none' || setup.link === 'lan') {
      nextMode = 'direct';
    } else if (setup.link === 'relay') {
      const hasBase = Boolean(nextUrl || deriveRelayBaseUrl(config.trigger));
      const hasTok = Boolean(nextToken || config.trigger?.token);
      if (hasBase && hasTok) nextMode = 'bell-sse';
    }
  }
  if (!nextMode) nextMode = nextUrl ? 'bell-sse' : (config.trigger?.mode ?? 'direct');

  if (nextMode === 'bell-sse') {
    const base = (nextUrl || deriveRelayBaseUrl(config.trigger)).replace(/\/+$/, '').replace(/\/events$/i, '');
    if (!base || !/^https?:\/\//i.test(base)) {
      throw new Error('云服务器地址不对，例如 https://example.com/bell');
    }
    const finalToken = nextToken || config.trigger?.token || '';
    if (!finalToken) {
      throw new Error('请填写这台电脑的密钥');
    }
    config.trigger = {
      mode: 'bell-sse',
      url: `${base}/events`,
      ackUrl: `${base}/ack`,
      token: finalToken,
      debounceMs: Number(config.trigger?.debounceMs ?? 30_000),
      degradeAfterMs: Number(config.trigger?.degradeAfterMs ?? 300_000),
    };
    if (config.setup && setup === undefined && explicitMode) {
      config.setup = { ...config.setup, link: 'relay' };
    }
  } else if (nextMode === 'direct') {
    config.trigger = {
      mode: 'direct',
      pollIntervalMs: Number(pollIntervalMs ?? config.trigger?.pollIntervalMs ?? 60_000),
    };
    if (config.setup?.link === 'relay' && setup === undefined && explicitMode) {
      const hasLan = Boolean(config.ui?.peers?.length || config.peers?.length || config.ui?.remoteAccess?.enabled);
      config.setup = { ...config.setup, link: hasLan ? 'lan' : 'none' };
    }
  } else {
    throw new Error(`不支持的触发模式：${nextMode}`);
  }
}

export function buildCustomAdapterSpec({ name, displayName, binary, args, protocol } = {}) {
  const cleanName = String(name ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
    throw new Error('代号只能用小写字母、数字、- 和 _，例如 workbuddy');
  }
  if (protocol === 'webhook') {
    return { name: cleanName, displayName: String(displayName ?? '').trim() || cleanName, protocol, binaries: ['webhook'] };
  }
  const cleanBin = String(binary ?? '').trim();
  if (!cleanBin) {
    throw new Error('请填写命令名或完整路径（如 doubao 或 /path/to/cli）');
  }
  const cleanDisplay = String(displayName ?? '').trim() || cleanName;
  const cleanProtocol = protocol === 'acp' ? 'acp' : 'cli';
  const rawArgs = Array.isArray(args)
    ? args.map(String).filter(s => s.length > 0)
    : String(args ?? (cleanProtocol === 'acp' ? 'acp' : '-p {prompt}')).trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(t => t.replace(/^["']|["']$/g, '')) ?? (cleanProtocol === 'acp' ? ['acp'] : ['-p', '{prompt}']);
  return {
    name: cleanName,
    displayName: cleanDisplay,
    binaries: [cleanBin],
    ...(cleanProtocol === 'acp' ? { protocol: 'acp' } : {}),
    args: rawArgs.length ? rawArgs : (cleanProtocol === 'acp' ? ['acp'] : ['-p', '{prompt}']),
  };
}
