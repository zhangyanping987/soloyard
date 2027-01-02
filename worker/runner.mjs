// Core event-driven worker runner:
// Trigger -> debounce -> verify TaskSource -> match slots/capabilities -> tryClaim (epoch)
// -> beforeClaim/beforeRun hooks -> prepareRoleWorkspace -> sandboxed CLI run
// -> 5m lease renewal + 1m touchedFiles Conflict Guard -> afterRun hook -> envelope
// -> done/partial/blocked push task/<N>-e<epoch> | env_error/aborted release claim (0 Actions!)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isQuotaLow } from './lib/quota.mjs';
import { loadAdapters } from './adapters/index.mjs';
import { createAccountManager, ISOLATED_HOME_SCOPE_RE, resolveAccountScopeId } from './lib/accounts.mjs';
import { deleteCliEnvEntry, loadCliEnv } from './lib/cli-auth.mjs';
import {
  applyPeerRemove,
  applyPeerUpsert,
  applyProjectUpsert,
  applyRelayUpdate,
  applyRemoteAccessUpdate,
  applyRolePresetUpsert,
  assertCliEnabled,
  buildCustomAdapterSpec,
  deriveRelayBaseUrl,
  normalizeRepoSlug,
  parseJoinCommand,
  parsePeerPairingCode,
  resolveEffectiveNodeRole,
  sanitizeWorkerConfig,
} from './lib/config-store.mjs';
import { evaluateAutoRouting, sanitizeAutoDecision } from './lib/auto-router.mjs';
import { readCodexIdentity } from './lib/codex-probe.mjs';
import { hasMergeWorkflow, prepareProject, readPolicy } from './lib/project-ready.mjs';
import { MergeDesk } from './lib/merge-desk.mjs';
import { applyTeamTemplate } from './lib/team-templates.mjs';
import { canReadCliInfo, cliInfoStale, loadCliInfo, readCliInfo, saveCliInfo } from './lib/cli-info.mjs';
import { effortLevelsOf, normalizeEffort, inspectModelSelection } from './lib/model-policy.mjs';
import { trackBatchCompletion } from './lib/batch-report.mjs';
import { detectConflicts } from './lib/conflict-guard.mjs';
import { isGmRole, pickReviewTask, pickReviewTasks, reviewSelectionRole } from './lib/ai-review.mjs';
import { listAiApps } from './lib/desktop-apps.mjs';
import { pluginAllows, pluginOf, reloadPlugins } from './lib/plugins.mjs';
import { pickDiagnosers, problemContext, runDiagnosis } from './lib/feedback.mjs';
import { clearSmokeRecord, diskAlert, MIN_FREE_DISK_GB, runDoctor } from './lib/doctor.mjs';
import { loadSelfChecks } from './lib/self-check.mjs';
import {
  DEFAULT_RECHECK_INTERVAL_MS,
  sanitizeQuotaWaitForUi,
  scanProtectedQuotaWaits,
} from './lib/quota-dispatch.mjs';
import { finishQuotaWait, quotaWaitKey } from './lib/quota-wait.mjs';
import {
  drainPushQueue,
  ensureMirror,
  explainGitError,
  gitExec,
  gitExecAsync,
  isOfflineError,
  listActiveClaims,
  readBranchTip,
  readClaim,
  readQueue,
  releaseClaim,
  runWithNetworkFallbackAsync,
  sshEnv,
  tryClaim,
} from './lib/git-engine.mjs';
import { runHooks } from './lib/hooks.mjs';
import { sendWebhookNotification } from './lib/notify.mjs';
import { MEMORY_FILE, memoryCounts, parseMemory } from './lib/memory.mjs';
import { dirSizeBytes, expectedWorkspaceNames, runMaintenance } from './lib/maintenance.mjs';
import { getFreeDiskGb, sandboxProblem, sanitizeEnv } from './lib/platform.mjs';
import { isLeadRole } from './lib/roles.mjs';
import {
  canFitResources,
  computeActiveUsage,
  computeCliQualityScores,
  evaluateTaskEligibility,
  hasRequiredCapabilities,
  mergeResourceDemands,
  selectAvailableCli,
} from './lib/scheduler.mjs';
import { evaluateDailyBudget } from './lib/run-guard.mjs';
import { buildRecords, readRuns, summarize } from './lib/stats.mjs';
import { formatUtcIso, readJsonSafe, writeJsonAtomic } from './lib/state.mjs';
import { applySigninUpdate, createSigninService } from './lib/signin.mjs';
import { getTaskSource } from './sources/index.mjs';
import { ghIsLocked, ghLoginLocked, gitAsksForLogin } from './lib/github-auth.mjs';
import { BranchPollTrigger } from './triggers/direct.mjs';
import { createTrigger } from './triggers/index.mjs';
import { parseStoreUrl, storeName } from './lib/code-link.mjs';
import { CodeStore } from './lib/code-store.mjs';
import { runTask } from './task-executor.mjs';
import { closePrograms, inUseText, programsIn, sameProgram, stillRunning } from './lib/leftovers.mjs';
import { runReview, runReviewBatch } from './review-executor.mjs';
import * as cliOps from './cli-ops.mjs';

export { normalizeRepoSlug, parseJoinCommand, parsePeerPairingCode };

const lateDelivery = (task, lost) => (lost ? {
  conclusion: `任务 #${task} 做好的成果没有交：断网期间存在这台电脑上，现在文件找不到了`,
  action: '任务到期后会自动重新派；不想等就点“重新派出去”',
} : {
  conclusion: `任务 #${task} 有一份旧成果没有交：断网期间任务已经重新领取`,
  action: '文件还在这台电脑上，要用的话让 AI 从那里取',
});

const RECENT_EVENTS_MAX = 20;
const RECENT_EVENT_TYPES = new Set(['run_start', 'run_end', 'dispatch_error', 'evaluate_error', 'review_start', 'review_error', 'review_skipped', 'task_review', 'intervene', 'sent_back', 'task_edit']);

function toRecentEvent(e) {
  const failedSignal = e?.event === 'signal' && e.outcome === 'error';
  if (!failedSignal && !RECENT_EVENT_TYPES.has(e?.event)) return null;
  // A line that dropped is an alert while it lasts; here it would only push out what the AIs did.
  if ((failedSignal || e.event === 'evaluate_error') && (/连不上 GitHub|连不上存代码的电脑/.test(e.error) || isOfflineError({ message: e.error }))) return null;
  const { ts, event, repo, task, title, role, cli, status, outcome, verdict, error, question, continued } = e;
  const note = ['review_skipped', 'sent_back'].includes(event) ? String(e.note ?? '').slice(0, 300) : undefined;
  return { ts, event, repo, task, title, role, cli, status, outcome, verdict, error, question, continued, note };
}

export class FleetRunner {
  constructor(config, { baseDir = process.cwd(), configPath = null, dryRun = false, onEvent = null } = {}) {
    this.config = config;
    this.baseDir = baseDir;
    this.configPath = configPath;
    this.dryRun = dryRun;
    this.onEvent = onEvent;
    this._started = false;

    this.dataDir = config.dataDir
      ? (path.isAbsolute(config.dataDir) ? config.dataDir : path.resolve(baseDir, config.dataDir))
      : path.join(os.homedir(), '.agent-fleet-data');
    this.mirrorsDir = path.join(this.dataDir, 'mirrors');
    this.workspacesDir = path.join(this.dataDir, 'workspaces');
    this.runtimeDir = path.join(this.dataDir, 'runtime');
    this.queueFile = path.join(this.dataDir, 'push-queue.json');
    this.recentEvents = this._loadRecentEvents();
    this.cursorFile = path.join(this.dataDir, 'cursor.json');
    this.stateFile = path.join(this.dataDir, 'runner-state.json');

    this.paused = Boolean(readJsonSafe(this.stateFile, {}).paused);
    this.triggerState = 'INIT';
    this.activeRuns = new Map(); // runId -> metadata + kill()
    this.activeClaims = [];
    this.conflicts = [];
    this.tasksCache = [];
    this.doctorReport = null;
    this.cliCooldowns = new Map(); // cliName -> untilMs
    this.cliCooldownReasons = new Map(); // cliName -> { conclusion, action }
    this._loadBlocked();
    this._transientFails = new Map(); // repo:task -> runs in a row that ended in a passing outage
    this.trigger = null;
    this.lookout = null;
    this._decisions = new Map(); // repo:task -> { status, at }, newer than the list we have read
    this._belled = new Set(); // projects the cloud server has told us about
    this.adapters = new Map();
    this._evaluating = false;
    this._pendingEvalRepos = new Set();
    this._evalDone = Promise.resolve(); // settles when the evaluation in progress ends
    this._memory = new Map(); // repo -> how many lines the project keeps, and how many wait for a yes
    this._lateDeliveries = [];
    this._noMergeWorkflow = new Set();
    this._heads = new Map(); // repo -> newest commit seen
    this._mergeBy = new Map(); // repo -> { by, computer }
    this.mergeDesk = new MergeDesk(this);
    this.codeStore = new CodeStore(this, {
      onChange: async repo => {
        if (!this._started) return;
        await Promise.all([
          this.config.projects?.some(p => p.repo === repo) && this.evaluateReliably(repo, { source: 'store' }).catch(() => {}),
          this.mergeDesk.check(repo, { now: true }),
        ]);
      },
    });
    this.ghLoginLockedFn = ghLoginLocked;
    this._ghLocked = false;
    this.waitsForUnlock = (project, url) => ghIsLocked() && gitAsksForLogin(project, url);
    this._evalErrors = new Map(); // repo -> { message, at } (throttles repeated error records)
    this._lastNetEvalAuditAt = 0;
    this._dispatchRetries = new Map(); // repo:task -> consecutive failed dispatches
    this._dispatchErrors = new Map();
    this._leftovers = new Map(); // runId -> { dir, repo, task, windows }, while it runs
    this._held = new Map(); // working folder -> { repo, task, dir, programs }, open programs keep tasks from starting
    this._reviewFails = new Map();
    this._reviewRecheck = new Set(); // repo:task -> why it could not start, until it does
    this._budgetBlocks = new Map(); // repo:role -> { conclusion, action, at }
    this._cliStatsCache = { at: 0, scores: new Map(), modelStats: new Map() };
    this._peerRoutingSnapshots = new Map();
    this._peerRoutingAt = 0;
    this._quotaChecksInFlight = new Set();
    this._quotaWaitTimer = null;
    this._corruptQuotaWaits = [];
    reloadPlugins({ pluginsDir: config.pluginsDir, baseDir });
    this.signinService = createSigninService({
      config: this.config,
      baseDir: this.baseDir,
      dataDir: this.dataDir,
      tools: () => this._signinTools(),
      onSigned: cli => { this.refreshQuotas(cli).catch(() => {}); },
      onAudit: entry => this._writeAudit(entry),
      onChange: signin => {
        let shouldRefreshDoctor = false;
        for (const p of signin?.providers ?? []) {
          if (!p.cli) continue;
          const hasData = (p.credits !== null && p.credits !== undefined)
            || Boolean(p.quota)
            || typeof p.cliLoggedIn === 'boolean'
            || Boolean(p.cliAuthReused)
            || Boolean(p.accountLabel);
          if (hasData) {
            this.accountManager?.recordCredits?.(p.cli, p.accountId || 'default', p.credits, p.message || '', {
              remaining: p.quota?.remaining,
              limit: p.quota?.limit,
              unit: p.quota?.unit,
              text: p.quota?.text,
              signinStatus: p.status,
              cliLoggedIn: p.cliLoggedIn,
              cliAuthReused: p.cliAuthReused,
              accountLabel: p.accountLabel,
            });
          }
          if (p.cliLoggedIn === true || p.cliAuthReused === true) {
            const curCli = this.doctorReport?.clis?.find(c => String(c.name ?? '').toLowerCase() === String(p.cli).toLowerCase());
            if (curCli?.lastSmoke?.kind === 'need_login') {
              clearSmokeRecord(this.dataDir, p.cli);
              shouldRefreshDoctor = true;
            }
          }
        }
        this._emit('signin_updated', { signin });
        if (shouldRefreshDoctor) {
          this.refreshDoctor().catch(() => {});
        } else if (this.doctorReport) {
          this._enrichDoctorReport();
          this._emit('doctor', { report: this.doctorReport });
        }
      },
    });
    this.accountManager = createAccountManager({
      config: this.config,
      dataDir: this.dataDir,
      baseDir: this.baseDir,
      onSaveConfig: () => this.saveConfig(),
      onAudit: entry => this._writeAudit(entry),
      onChange: () => this._emit('accounts_updated', { accounts: this.getAccountsStatus() }),
    });
  }

  getAccountsStatus() {
    return this.accountManager.listAccounts({ clis: this.doctorReport?.clis ?? [] });
  }

  getAccountsSummary() {
    return this.accountManager.getSummary({ clis: this.doctorReport?.clis ?? [] });
  }

  // The account store alone knows only the accounts written in the settings; the page lists every installed tool.
  _withAllAccounts(out) {
    return { ...out, accounts: this.getAccountsStatus() };
  }

  upsertAccount(input = {}) {
    // quotaCommand is strictly local-config only; caller decides allowQuotaCommand (HTTP strips it).
    return this._withAllAccounts(this.accountManager.upsertAccount(input, { allowQuotaCommand: false }));
  }

  removeAccount(cli, id, opts = {}) {
    return this._withAllAccounts(this.accountManager.removeAccount(cli, id, opts));
  }

  switchAccount(cli, accountId, opts = {}) {
    return this._withAllAccounts(this.accountManager.switchAccount(cli, accountId, opts));
  }

  setMultiAccount(enabled) {
    return this._withAllAccounts(this.accountManager.setMultiAccount(enabled));
  }

  setAccountAutoFailover(cli, enabled) {
    return this._withAllAccounts(this.accountManager.setAutoFailover(cli, enabled));
  }

  _cliBin(cli) {
    return this.doctorReport?.clis?.find(c => c.name === cli && c.installed)?.bin ?? null;
  }

  setManualQuota(cli, accountId, text) {
    const out = this.accountManager.setManualQuota(cli, accountId, text);
    this._publishDoctor();
    return this._withAllAccounts(out);
  }

  _publishDoctor() {
    if (!this.doctorReport) return;
    this._enrichDoctorReport();
    this._emit('doctor', { report: this.doctorReport });
  }

  _buildProbeContext(cli, { role = null, accountId = null, workdir = null } = {}) {
    const cleanCli = String(cli ?? '').trim().toLowerCase();
    const primary = !role?.cli || String(role.cli).trim().toLowerCase() === cleanCli;
    const preferredAccountId = accountId ?? ((primary && role?.accountId) || null);
    const account = this.accountManager.resolveAccount(cleanCli, { preferredAccountId });
    const effectiveCliHome = (primary && role?.cliHome) || account.cliHome || null;
    const scopeAccountId = resolveAccountScopeId({ accountId: account.id, primaryCli: primary, roleCliHome: role?.cliHome });
    const sharedCaches = this.config.sharedCaches ?? null;
    const extraEnv = loadCliEnv(this.dataDir, cleanCli, account.id);
    const env = sanitizeEnv(process.env, { cliHome: effectiveCliHome, extra: extraEnv, sharedCaches });
    const cwd = workdir || this.baseDir;
    const adapter = this.adapters?.get?.(cleanCli) ?? null;
    const sandboxOpts = {
      workdir: cwd,
      cliHome: effectiveCliHome,
      accountsRoot: account.accountsRoot,
      useBwrap: this.config.useBwrap !== false,
      sandboxBackend: this.config.sandboxBackend ?? 'auto',
      containerConfig: this.config.containerSandbox ?? null,
      sharedCaches,
      extraConfigDirs: [...(this.config.sandboxExtraConfigDirs ?? []), ...(adapter?.configDirs ?? [])],
      extraShareDirs: [...(this.config.sandboxExtraShareDirs ?? []), ...(adapter?.shareDirs ?? [])],
      disabledClis: this.config.disabledClis ?? [],
      hideDirs: this.config.sandboxHideDirs ?? [],
      activeCli: cleanCli,
    };
    return {
      cli: cleanCli,
      primary,
      account,
      effectiveCliHome,
      scopeAccountId,
      sharedCaches,
      extraEnv,
      env,
      cwd,
      sandboxOpts,
    };
  }

  // Reads what every installed tool has left in parallel. Free, so it runs every 5 min and after each task.
  async refreshQuotas(onlyCli = null) {
    if (!onlyCli && this._quotaRefreshInFlight) return this._quotaRefreshInFlight;
    const run = async () => {
      const jobs = [];
      for (const grp of this.getAccountsStatus()?.clis ?? []) {
        if ((onlyCli && grp.cli !== onlyCli) || (this.config.disabledClis ?? []).includes(grp.cli)) continue;
        const plugin = pluginOf(grp.cli);
        if (plugin && !pluginAllows(this.config, plugin.id, 'quota')) continue;
        for (const a of grp.accounts.filter(x => x.enabled && x.canReadQuota)) {
          jobs.push(async () => {
            try {
              const ctx = this._buildProbeContext(grp.cli, { accountId: a.id });
              const out = await this.accountManager.refreshQuota(grp.cli, a.id, {
                extraEnv: ctx.extraEnv,
                bin: this._cliBin(grp.cli),
                sandboxOpts: ctx.sandboxOpts,
                sharedCaches: ctx.sharedCaches,
                cwd: ctx.cwd,
              });
              return Boolean(out?.ok);
            } catch {
              return false;
            }
          });
        }
      }
      const results = await Promise.all(jobs.map(fn => fn()));
      const updated = results.some(Boolean);
      if (updated) {
        this._publishDoctor();
        this._emit('accounts_updated', { accounts: this.getAccountsStatus() });
      }
      return updated;
    };
    if (onlyCli) return run();
    const p = run().finally(() => { if (this._quotaRefreshInFlight === p) this._quotaRefreshInFlight = null; });
    this._quotaRefreshInFlight = p;
    return p;
  }

  // Asks every tool which models it has, once a day or when somebody presses the button. Costs nothing.
  async refreshCliInfo({ cli: only = null, force = false } = {}) {
    const known = loadCliInfo(this.dataDir);
    let updated = false;
    for (const c of this.doctorReport?.clis ?? []) {
      if (!c.installed || c.disabled || (only && c.name !== only) || !canReadCliInfo(c.name)) continue;
      if (!force && !cliInfoStale(known[c.name])) continue;
      if (!pluginAllows(this.config, pluginOf(c.name).id, 'info')) continue;
      // A tool that can only do one thing at a time is left alone while it works.
      if (this.adapters.get(c.name)?.maxConcurrent === 1 && [...this.activeRuns.values()].some(r => r.cli === c.name)) continue;
      const ctx = this._buildProbeContext(c.name);
      const info = await readCliInfo(c.name, { bin: this._cliBin(c.name) ?? c.bin, env: ctx.env, cwd: ctx.cwd, sandboxOpts: ctx.sandboxOpts });
      saveCliInfo(this.dataDir, c.name, info);
      updated = true;
    }
    if (updated) {
      this._cliInfo = null;
      this._publishDoctor();
    }
    return this.doctorReport;
  }

  cliInfo(cli) {
    this._cliInfo ??= loadCliInfo(this.dataDir);
    return this._cliInfo[cli] ?? null;
  }

  // mode: 'quota' only reads the number; 'smoke' runs a tiny real task. Without one, the free way is preferred.
  async checkAccount(cli, accountId = 'default', { mode = '' } = {}) {
    const cleanCli = String(cli ?? '').trim().toLowerCase();
    assertCliEnabled(this.config, cleanCli, '检测账号或额度');
    const resolved = this.accountManager.resolveAccount(cleanCli, { preferredAccountId: accountId });
    const view = this.getAccountsStatus().clis.find(g => g.cli === cleanCli)?.accounts.find(a => a.id === resolved.id);
    if (mode === 'quota' || (mode !== 'smoke' && view?.canReadQuota)) {
      const ctx = this._buildProbeContext(cleanCli, { accountId: resolved.id });
      const q = await this.accountManager.refreshQuota(cleanCli, resolved.id, {
        extraEnv: ctx.extraEnv,
        bin: this._cliBin(cleanCli),
        sandboxOpts: ctx.sandboxOpts,
        sharedCaches: ctx.sharedCaches,
        cwd: ctx.cwd,
      });
      const doctor = await this.refreshDoctor();
      return { ok: q.ok, mode: 'quota', ...(q.ok ? {} : { error: q.error }), quota: q, doctor, accounts: this.getAccountsStatus() };
    }
    const sm = await this.smokeTestCli(cleanCli, { accountId: resolved.id });
    return { ok: sm.result.ok, mode: 'smoke', result: sm.result, doctor: sm.doctor, accounts: this.getAccountsStatus() };
  }

  // What the ready-made sign-ins need to know about this computer.
  _signinTools() {
    if (!this.doctorReport) return undefined;
    if (!(Date.now() - this._apps?.at < 10 * 60_000)) this._apps = { at: Date.now(), list: listAiApps() };
    return {
      apps: this._apps.list,
      clis: (this.doctorReport.clis ?? []).filter(c => c.installed && !c.disabled),
      accounts: cli => this.accountManager.listAccounts({ clis: [{ name: cli, installed: true }] }).clis.find(g => g.cli === cli).accounts.filter(a => a.enabled),
      env: (cli, accountId) => sanitizeEnv(process.env, {
        cliHome: this.accountManager.resolveAccount(cli, { preferredAccountId: accountId }).cliHome,
        extra: loadCliEnv(this.dataDir, cli, accountId),
      }),
    };
  }

  // Signs an account in for today as soon as its login works again.
  _signinAfterLogin(cli, accountId = 'default') {
    const st = this.getSigninStatus();
    const p = st.enabled && st.providers.find(x => x.enabled && x.cli === cli && (x.accountId ?? 'default') === accountId && ['need_login', 'pending'].includes(x.status));
    if (p) this.signinService.run({ providerId: p.id, force: true, source: 'login' }).catch(() => {});
  }

  markSigninManual(providerId, done) {
    return this.signinService.markManual(providerId, done);
  }

  getSigninStatus() {
    return this.signinService.getStatus();
  }

  getSigninSummary() {
    return this.signinService.getSummary();
  }

  updateSignin(input = {}, { source = 'ui' } = {}) {
    const next = applySigninUpdate(this.config, input);
    this.saveConfig();
    this.signinService.start();
    this._writeAudit({ event: 'signin_config', enabled: Boolean(next.enabled), ...(input.providerId ? { providerId: input.providerId, providerEnabled: input.providerEnabled } : {}), source });
    if (this.doctorReport) this._enrichDoctorReport();
    const signin = this.getSigninStatus();
    this._emit('signin_updated', { signin });
    return signin;
  }

  startSigninLogin(providerId) {
    return this.signinService.startLogin(providerId);
  }

  cancelSigninLogin() {
    return this.signinService.cancelLogin();
  }

  async runSignin(opts = {}) {
    return await this.signinService.run(opts);
  }

  _emit(type, payload) {
    this.onEvent?.({ type, ts: Date.now(), ...payload });
  }

  setPaused(flag, { operator = '', reason = '', source = 'ui' } = {}) {
    this.paused = Boolean(flag);
    writeJsonAtomic(this.stateFile, { paused: this.paused, updatedAt: formatUtcIso() });
    this._writeAudit({
      event: this.paused ? 'node_pause' : 'node_resume',
      paused: this.paused,
      ...(operator ? { operator: String(operator).trim() } : {}),
      ...(reason ? { reason: String(reason).trim() } : {}),
      source,
    });
    this._emit('paused', { paused: this.paused });
  }

  upsertRolePreset(input = {}, { operator = '', reason = '', source = 'ui' } = {}) {
    const res = applyRolePresetUpsert(this.config, input);
    this.saveConfig();
    this._writeAudit({
      event: input?.delete ? 'role_preset_delete' : 'role_preset_upsert',
      key: String(input?.key ?? '').trim().toLowerCase(),
      ...(operator ? { operator: String(operator).trim() } : {}),
      ...(reason ? { reason: String(reason).trim() } : {}),
      source,
    });
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return res;
  }

  setNodeRole(nodeRole, { operator = '', reason = '', source = 'ui' } = {}) {
    applyRelayUpdate(this.config, { nodeRole });
    this.saveConfig();
    this._writeAudit({
      event: 'node_role_update',
      nodeRole: this.config.nodeRole,
      effectiveNodeRole: resolveEffectiveNodeRole(this.config),
      ...(operator ? { operator: String(operator).trim() } : {}),
      ...(reason ? { reason: String(reason).trim() } : {}),
      source,
    });
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return {
      nodeRole: this.config.nodeRole,
      effectiveNodeRole: resolveEffectiveNodeRole(this.config),
      config: this.getSanitizedConfig(),
    };
  }

  _defaultOneKeys() {
    return ['heavy', 'unity', ...(Array.isArray(this.config.exclusiveResources) ? this.config.exclusiveResources : [])];
  }

  _availableCapabilities() {
    return this.doctorReport?.capabilities ?? this.config.capabilities ?? ['code'];
  }

  _usedSlots() {
    return computeActiveUsage(this.activeRuns);
  }

  _canFitSlots(requiredSlots = {}) {
    return canFitResources(requiredSlots, {
      activeRuns: this.activeRuns,
      limits: this.config.slots ?? { total: 2 },
      defaultOneKeys: this._defaultOneKeys(),
    }).ok;
  }

  _hasCapabilities(role, task = null) {
    return hasRequiredCapabilities([...(role?.needs ?? []), ...(task?.needs ?? [])], this._availableCapabilities()).ok;
  }

  _getCachedCliStats({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._cliStatsCache.at > 0 && (now - this._cliStatsCache.at) < 5 * 60_000) {
      return this._cliStatsCache.scores;
    }
    try {
      const runs = readRuns(this.dataDir, { active: new Set(this.activeRuns.keys()) });
      const { records } = buildRecords({ runs, tasks: this.tasksCache ?? [] });
      const scores = computeCliQualityScores(summarize(records, 'cli'));
      const modelStats = new Map();
      for (const r of summarize(records, 'model')) {
        if (r.key) modelStats.set(r.key, r);
      }
      this._cliStatsCache = { at: now, scores, modelStats };
      return scores;
    } catch {
      return this._cliStatsCache.scores;
    }
  }

  _collectLocalAccountSnapshots() {
    const fromStore = this.accountManager?.listRoutingSnapshots?.({ clis: this.doctorReport?.clis ?? [], pc: this.config.pc }) ?? [];
    const keyByCliAcct = new Map(fromStore.map(s => [`${s.cli}:${s.accountId}`, s.accountKey]));
    const acctView = this.getAccountsStatus?.() ?? { clis: [] };
    const out = [];
    const seen = new Set();
    for (const grp of acctView.clis ?? []) {
      const cli = String(grp.cli ?? '').trim().toLowerCase();
      for (const a of grp.accounts ?? []) {
        if (a.enabled === false) continue;
        seen.add(`${cli}:${a.id}`);
        const accountKey = a.accountKey || keyByCliAcct.get(`${cli}:${a.id}`) || '';
        out.push({
          cli,
          pc: this.config.pc,
          accountId: a.id,
          ...(accountKey ? { accountKey, identityVerified: true } : { identityVerified: false }),
          ...(a.accountFingerprint ? { accountFingerprint: a.accountFingerprint } : {}),
          isActive: a.isActive !== false,
          status: a.status,
          coolingDown: Boolean(a.coolingDown),
          cooldownUntil: a.cooldownUntil ?? null,
          quotaWindows: a.quotaWindows ?? [],
          quota: a.quota ?? null,
          quotaUpdatedAt: a.quotaUpdatedAt ?? null,
        });
      }
    }
    for (const s of fromStore) {
      if (!ISOLATED_HOME_SCOPE_RE.test(String(s.accountId ?? ''))) continue;
      const k = `${s.cli}:${s.accountId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
    return out;
  }

  getRoutingSnapshots({ forWire = false } = {}) {
    const snaps = this._collectLocalAccountSnapshots();
    if (!forWire) return snaps;
    return snaps.map(s => ({
      cli: s.cli,
      pc: s.pc,
      accountKey: s.accountKey || '',
      accountRef: crypto.createHash('sha256').update(`${s.pc}:${s.cli}:${s.accountId}`).digest('hex').slice(0, 10),
      identityVerified: Boolean(s.accountKey),
      isActive: Boolean(s.isActive),
      status: s.status,
      coolingDown: Boolean(s.coolingDown),
      cooldownUntil: s.cooldownUntil ?? null,
      quotaWindows: s.quotaWindows ?? [],
      quota: s.quota ?? null,
      quotaUpdatedAt: s.quotaUpdatedAt ?? null,
    }));
  }

  setPeerRoutingSnapshots(peerId, snapshots = []) {
    const cleanPeer = String(peerId ?? '').trim();
    if (!cleanPeer) return;
    const sanitized = (Array.isArray(snapshots) ? snapshots : []).map(s => ({
      cli: String(s?.cli ?? '').trim().toLowerCase(),
      pc: String(s?.pc ?? cleanPeer),
      accountKey: typeof s?.accountKey === 'string' ? s.accountKey.trim().toLowerCase() : '',
      identityVerified: Boolean(s?.accountKey && /^[a-f0-9]{64}$/i.test(s.accountKey.trim())),
      isActive: Boolean(s?.isActive),
      status: s?.status ?? 'unknown',
      coolingDown: Boolean(s?.coolingDown),
      cooldownUntil: s?.cooldownUntil ?? null,
      quotaWindows: Array.isArray(s?.quotaWindows) ? s.quotaWindows : [],
      quota: s?.quota ?? null,
      quotaUpdatedAt: s?.quotaUpdatedAt ?? null,
    })).filter(s => s.cli);
    this._peerRoutingSnapshots.set(cleanPeer, { at: Date.now(), snapshots: sanitized });
  }

  _getPeerRoutingSnapshots({ maxAgeMs = 120_000 } = {}) {
    const now = Date.now();
    const out = [];
    for (const [peerId, entry] of this._peerRoutingSnapshots.entries()) {
      if (Array.isArray(entry)) {
        out.push(...entry);
        continue;
      }
      if (now - (entry?.at ?? 0) > maxAgeMs) {
        this._peerRoutingSnapshots.delete(peerId);
        continue;
      }
      out.push(...(entry?.snapshots ?? []));
    }
    return out;
  }

  async _ensureAutoAccountIdentity(role, { maxQuotaAgeMs = 5 * 60_000 } = {}) {
    const cliList = [...new Set([role?.cli, ...(Array.isArray(role?.fallbackClis) ? role.fallbackClis : [])]
      .map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
    const disabled = new Set((this.config.disabledClis ?? []).map(s => String(s ?? '').toLowerCase()));
    for (const cli of cliList) {
      if (cli !== 'codex' || disabled.has(cli)) continue;
      const plugin = pluginOf(cli);
      if (plugin && !pluginAllows(this.config, plugin.id, 'quota')) continue;
      const doc = (this.doctorReport?.clis ?? []).find(c => String(c?.name ?? '').toLowerCase() === cli);
      const bin = doc?.bin ?? this._cliBin(cli);
      if (!bin || doc?.disabled || (doc && !['ready', 'ready (lazy)'].includes(doc.status))) continue;
      const ctx = this._buildProbeContext(cli, { role });
      const prevKey = this.accountManager.getAccountRoutingKey?.(cli, ctx.scopeAccountId) ?? '';
      const liveFp = await readCodexIdentity({ bin, env: ctx.env, cwd: ctx.cwd, sandboxOpts: ctx.sandboxOpts }).catch(() => null);
      this.accountManager.recordAccountFingerprint?.(cli, ctx.scopeAccountId, liveFp);
      const newKey = this.accountManager.getAccountRoutingKey?.(cli, ctx.scopeAccountId) ?? '';
      const acctSnap = this.accountManager.listRoutingSnapshots?.({ clis: this.doctorReport?.clis ?? [], pc: this.config.pc })
        .find(s => s.cli === cli && s.accountId === ctx.scopeAccountId);
      const qMs = Date.parse(acctSnap?.quotaUpdatedAt ?? '');
      const quotaStale = !Number.isFinite(qMs) || (Date.now() - qMs) > maxQuotaAgeMs;
      if ((!prevKey && newKey) || prevKey !== newKey || quotaStale) {
        await this.accountManager.refreshQuota(cli, ctx.account.id, {
          extraEnv: ctx.extraEnv,
          bin,
          cliHomeOverride: ctx.effectiveCliHome,
          storageAccountId: ctx.scopeAccountId,
          sandboxOpts: ctx.sandboxOpts,
          sharedCaches: ctx.sharedCaches,
          cwd: ctx.cwd,
        }).catch(() => {});
        const afterKey = this.accountManager.getAccountRoutingKey?.(cli, ctx.scopeAccountId) ?? '';
        if (newKey && afterKey !== newKey) {
          this.accountManager.recordAccountFingerprint?.(cli, ctx.scopeAccountId, null);
        }
      }
    }
  }

  async refreshPeerRoutingSnapshots({ fetchPeerFn = null, maxAgeMs = 120_000, force = false } = {}) {
    const peers = Array.isArray(this.config.ui?.peers) ? this.config.ui.peers : [];
    if (peers.length === 0) return [];
    if (!force && this._peerRoutingAt > 0 && (Date.now() - this._peerRoutingAt) < maxAgeMs) {
      return this._getPeerRoutingSnapshots();
    }
    await Promise.all(peers.map(async peer => {
      try {
        let payload;
        if (fetchPeerFn) {
          payload = await fetchPeerFn(peer);
        } else {
          if (!peer?.url || !/^https?:\/\//i.test(peer.url)) return;
          const headers = peer.token ? { Authorization: `Bearer ${peer.token}` } : {};
          const res = await fetch(`${String(peer.url).replace(/\/+$/, '')}/api/routing/snapshots`, {
            headers,
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) return;
          payload = await res.json();
        }
        if (Array.isArray(payload?.snapshots)) {
          this.setPeerRoutingSnapshots(peer.id, payload.snapshots);
        }
      } catch { /* peer offline or older version: keep existing cache or omit */ }
    }));
    this._peerRoutingAt = Date.now();
    return this._getPeerRoutingSnapshots();
  }

  _resolvePermittedAccounts(role) {
    const resolved = {};
    const cliList = [...new Set([role?.cli, ...(Array.isArray(role?.fallbackClis) ? role.fallbackClis : [])]
      .map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
    for (const cli of cliList) {
      const ctx = this._buildProbeContext(cli, { role });
      const accountKey = this.accountManager.getAccountRoutingKey?.(cli, ctx.scopeAccountId) ?? '';
      resolved[cli] = {
        id: ctx.scopeAccountId,
        execAccountId: ctx.account.id,
        cliHome: ctx.effectiveCliHome,
        pinned: Boolean(ctx.primary && role?.accountId),
        accountKey,
      };
    }
    return resolved;
  }

  _previewAutoRouting({ project, role, task, peerSnapshots = null, preview = true, budgetCheck = null, conflictCheck = null, isQuotaResume = false } = {}) {
    const cliStats = this._getCachedCliStats();
    const modelStats = this._cliStatsCache.modelStats ?? new Map();
    const peers = Array.isArray(peerSnapshots) ? peerSnapshots : this._getPeerRoutingSnapshots();
    return evaluateAutoRouting({
      config: this.config,
      project,
      role,
      task,
      adapters: this.adapters,
      doctorClis: this.doctorReport?.clis ?? [],
      disabledClis: this.config.disabledClis ?? [],
      cliCooldowns: this.cliCooldowns,
      cliCooldownReasons: this.cliCooldownReasons,
      activeRuns: this.activeRuns,
      capabilities: this._availableCapabilities(),
      limits: this.config.slots ?? { total: 2 },
      defaultOneKeys: this._defaultOneKeys(),
      accountSnapshots: [...this._collectLocalAccountSnapshots(), ...peers],
      resolvedAccounts: this._resolvePermittedAccounts(role),
      localPc: this.config.pc,
      cliStats,
      modelStats,
      budgetCheck,
      conflictCheck,
      isQuotaResume,
      preview,
    });
  }

  _selectCli(role) {
    return selectAvailableCli({
      role,
      adapters: this.adapters,
      doctorClis: this.doctorReport?.clis ?? [],
      disabledClis: this.config.disabledClis ?? [],
      cliCooldowns: this.cliCooldowns,
      cliCooldownReasons: this.cliCooldownReasons,
      accountSnapshots: this._collectLocalAccountSnapshots(),
      quotaPolicy: this.config.quotaPolicy,
      activeRuns: this.activeRuns,
      cliStats: this._getCachedCliStats(),
    });
  }

  _enrichDoctorReport() {
    if (!this.doctorReport?.clis) return;
    const acctView = this.accountManager.listAccounts({ clis: this.doctorReport.clis });
    const acctByCli = new Map((acctView?.clis ?? []).map(g => [g.cli, g]));
    const signinSt = this.signinService?.getStatus?.() ?? null;
    const signinByCli = new Map();
    for (const p of signinSt?.enabled ? signinSt.providers : []) {
      if (p.enabled && p.cli && (p.accountId ?? 'default') === 'default' && !signinByCli.has(p.cli)) signinByCli.set(p.cli, p);
    }
    for (const c of this.doctorReport.clis) {
      const adapter = this.adapters?.get?.(c.name);
      c.info = this.cliInfo(c.name);
      c.efforts = effortLevelsOf(adapter);
      if (adapter?.effortNeedsModel) c.effortNeedsModel = true;
      c.canReadInfo = canReadCliInfo(c.name);
      const grp = acctByCli.get(String(c.name ?? '').toLowerCase());
      if (grp) {
        const active = grp.accounts.find(a => a.isActive) ?? grp.accounts[0] ?? null;
        if (active) {
          c.accountSummary = {
            activeAccountId: active.id,
            label: active.label,
            accountLabel: active.accountLabel || c.localAuth?.accountLabel || '',
            accountCount: grp.accounts.length,
            autoFailover: Boolean(grp.autoFailover),
            status: active.status,
            statusLabel: active.statusLabel,
            credits: active.credits,
            quota: active.quota,
            runsToday: active.runsToday ?? 0,
            runsTotal: active.runsTotal ?? 0,
            quotaWindows: active.quotaWindows,
            quotaSource: active.quotaSource,
            quotaUpdatedAt: active.quotaUpdatedAt,
            canReadQuota: active.canReadQuota,
            hasQuotaCommand: Boolean(active.hasQuotaCommand),
            coolingDown: Boolean(active.coolingDown),
            cooldownUntil: active.cooldownUntil ?? null,
          };
        }
      }
      const sp = signinByCli.get(String(c.name ?? '').toLowerCase());
      if (sp) {
        c.signinSummary = {
          id: sp.id,
          label: sp.label,
          status: sp.status,
          message: sp.message,
          credits: sp.credits,
          lastDate: sp.lastDate,
          cliLoggedIn: sp.cliLoggedIn,
          cliAuthReused: Boolean(sp.cliAuthReused),
          cliAuthSeparate: Boolean(sp.cliAuthSeparate),
          accountLabel: sp.accountLabel || '',
        };
      } else {
        delete c.signinSummary;
      }
    }
  }

  async refreshDoctor() {
    this.doctorReport = await runDoctor({ ...this.config, dataDir: this.dataDir }, { baseDir: this.baseDir });
    this.adapters = await loadAdapters({
      customAdaptersDir: this.config.customAdaptersDir ?? null,
      baseDir: this.baseDir,
    });
    this._enrichDoctorReport();
    this._emit('doctor', { report: this.doctorReport });
    return this.doctorReport;
  }

  // The full check-up runs seldom; free space changes by the minute, so the board would go on warning after a clean-up.
  _freeDisk() {
    const freeGb = getFreeDiskGb(fs.existsSync(this.dataDir) ? this.dataDir : os.homedir());
    const minDisk = this.config.minFreeDiskGb ?? MIN_FREE_DISK_GB;
    const report = this.doctorReport;
    if (freeGb !== null && report?.environment) {
      report.environment.freeDiskGb = freeGb;
      const alert = diskAlert(freeGb, minDisk);
      report.alerts = [...(alert ? [alert] : []), ...(report.alerts ?? []).filter(a => a.code !== 'disk_low')];
      report.ok = report.alerts.every(a => a.level !== 'bad');
    }
    return { freeGb, minDisk, diskLow: freeGb !== null && freeGb < minDisk };
  }

  _repoUrl(project) {
    if (project.url) return project.url;
    return project.repo.includes('://') || project.repo.startsWith('git@')
      ? project.repo
      : `https://github.com/${project.repo}.git`;
  }

  async inspectRepo(project) {
    const remoteUrl = this._repoUrl(project);
    const branch = project.branch ?? 'dev';
    const readAt = Date.now();
    const source = getTaskSource(project.taskSource ?? 'markdown-plan', { label: project.issueLabel });
    // Asking once more would only add another request that nobody answers.
    if (this.waitsForUnlock(project, remoteUrl)) throw new Error('Operation timed out: the GitHub sign-in is locked on this computer');
    const mirrorPath = await ensureMirror(this.mirrorsDir, project.repo, remoteUrl, { sshKeyPath: project.sshKeyPath });
    const env = sshEnv(project.sshKeyPath);
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      mirrorPath,
      // Both at once: read one after the other, a task merged in between has neither a claim nor a finished row, and is done again.
      ['fetch', '-q', '--prune', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`, '+refs/claims/*:refs/claims/*'],
      { env: { ...env, ...extra } }
    ), remoteUrl);

    // Computers on the same network hear of a new task, a merge or an accepted task from here, not from a cloud server.
    const head = gitExec(mirrorPath, ['rev-parse', `refs/remotes/origin/${branch}`], { env }).trim();
    const before = this._heads.get(project.repo);
    this._heads.set(project.repo, head);
    if (before && before !== head) this.nudgePeersFn?.(project.repo);

    const claims = await listActiveClaims(mirrorPath, { repo: project.repo, sshKeyPath: project.sshKeyPath, withHandedIn: true, fetched: true });
    let raw;
    if (source.name === 'github-issues') {
      raw = source.fetchViaGh(project.repo);
    } else {
      raw = gitExec(mirrorPath, ['show', `refs/remotes/origin/${branch}:plan.md`], { env });
    }
    const parsed = source.parse(raw, { activeClaims: claims, repo: project.repo, reviewPolicy: { ...this.config.reviewPolicy, ...project.reviewPolicy } });
    try {
      this._memory.set(project.repo, memoryCounts(parseMemory(gitExec(mirrorPath, ['show', `refs/remotes/origin/${branch}:${MEMORY_FILE}`], { env }))));
    } catch { this._memory.delete(project.repo); }
    const policy = readPolicy(mirrorPath, branch);
    const byComputer = policy?.mergeBy === 'computer';
    this._mergeBy.set(project.repo, byComputer ? { by: 'computer', computer: policy.mergeComputer ?? '' } : { by: 'github' });
    if (project.ownMerging === true || byComputer || hasMergeWorkflow(mirrorPath, branch)) this._noMergeWorkflow.delete(project.repo);
    else this._noMergeWorkflow.add(project.repo);
    // How new this reading is. The main computer puts several readings of the same list together.
    const planAt = Number(gitExec(mirrorPath, ['log', '-1', '--format=%ct', head], { env }).trim()) * 1000;
    for (const t of parsed.tasks ?? []) Object.assign(t, { planAt, readAt });
    await this._addDispatched(project.repo, mirrorPath, head, parsed.tasks ?? [], env);
    return { mirrorPath, source, claims, parsed };
  }

  // When a task was handed out, for those whose record does not say: the commit that first had its row.
  // Looked up once per task, a few at a time, and only for unfinished ones; '' means there is nothing to find.
  async _addDispatched(repo, mirrorPath, head, tasks, env) {
    const file = path.join(this.dataDir, 'dispatched.json');
    this._dispatched ??= readJsonSafe(file, {}) ?? {};
    const open = tasks.filter(t => !['done', 'cancelled'].includes(t.status) && !/派出 \d{4}-/.test(t.note ?? '')
      && this._dispatched[`${repo}:${t.id}`] === undefined).slice(0, 5);
    for (const t of open) {
      try {
        const out = await gitExecAsync(mirrorPath, ['log', '--reverse', '--format=%ct', `-S| ${Number(t.id)} |`, head, '--', 'plan.md'], { env });
        const first = Number(String(out?.stdout ?? out).trim().split('\n')[0]);
        this._dispatched[`${repo}:${t.id}`] = first ? new Date(first * 1000).toISOString() : '';
      } catch { /* asked again with the next reading */ }
    }
    if (open.length) {
      try { writeJsonAtomic(file, this._dispatched); } catch { /* kept in memory */ }
    }
    for (const t of tasks) {
      const at = this._dispatched[`${repo}:${t.id}`];
      if (at) t.dispatchedAt = at;
    }
  }

  _noteEvalError(repo, err) {
    const project = (this.config.projects ?? []).find(p => p.repo === repo);
    const message = explainGitError(err, { repo, branch: project?.branch ?? 'dev', url: project && this._repoUrl(project) });
    const now = Date.now();
    const prev = this._evalErrors.get(repo);
    const since = prev?.since ?? now;
    if (prev && prev.message === message && now - prev.at < 30 * 60_000) return;
    this._evalErrors.set(repo, { message, at: now, since });
    const isStoreErr = /^连不上存代码的电脑/.test(message);
    const isGithubNetErr = /^连不上 GitHub/.test(message);
    if (isGithubNetErr) {
      const onUnlock = ok => {
        this._ghLocked = false;
        if (ok && this._started) this.evaluateRepo(null).catch(() => {});
      };
      this.ghLoginLockedFn({ onUnlock }).then(locked => { this._ghLocked = locked; }).catch(() => {});
    }
    if ((isGithubNetErr || isStoreErr) && (now - this._lastNetEvalAuditAt) < 5 * 60_000) return;
    if (isGithubNetErr || isStoreErr) this._lastNetEvalAuditAt = now;
    this._writeAudit({ event: 'evaluate_error', repo, error: message, detail: String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 300) });
    console.error(`检查 ${repo} 的任务表失败：${message}`);
  }

  // Evaluate on behalf of a relay signal. Resolves only after a complete, error-free check;
  // throws otherwise so the trigger withholds the ACK and the relay delivers the signal again.
  async evaluateReliably(repoName = null, { source = 'signal' } = {}) {
    const delays = this.config.signalRetryDelaysMs ?? [5_000, 15_000, 30_000];
    for (let attempt = 0; ; attempt++) {
      let out = await this.evaluateRepo(repoName, { queueIfBusy: false });
      while (out?.skipped && out.reason === 'busy') {
        await this._evalDone;
        out = await this.evaluateRepo(repoName, { queueIfBusy: false });
      }
      const failed = (out?.decisions ?? []).filter(d => d.error);
      if (failed.length === 0) {
        this._writeAudit({
          event: 'signal',
          source,
          repo: repoName ?? '*',
          attempts: attempt + 1,
          outcome: out?.skipped
            ? out.reason
            : (out?.decisions ?? []).map(d => (d.action === 'dispatch' ? `${d.role}: dispatch #${d.task}` : `${d.role}: ${d.reason ?? d.action}`)).join('; ') || 'nothing_to_do',
        });
        return out;
      }
      if (attempt >= delays.length || this.trigger?.stopped) {
        const message = failed.map(d => `${d.repo}: ${d.error}`).join('; ').slice(0, 300);
        this._writeAudit({ event: 'signal', source, repo: repoName ?? '*', attempts: attempt + 1, outcome: 'error', error: message });
        throw new Error(message);
      }
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }

  // GitHub merges on its own, and a project without a webhook tells nobody. Look a few times right after handing in,
  // so that the review and the next task do not wait for the slow patrol.
  _watchMerge(repo, taskId, delays = [35_000, 30_000, 45_000, 60_000, 90_000]) {
    if (this._started && delays.length === 5) this.mergeDesk.check(repo, { now: true }).catch(() => {});
    const [wait, ...rest] = delays;
    if (wait === undefined) return;
    setTimeout(async () => {
      if (!this._started) return;
      await this.evaluateReliably(repo, { source: 'merge-watch' }).catch(() => {}); // already in the log
      const t = this.tasksCache.find(x => x.repo === repo && x.id === taskId);
      if (t?.status === 'running') this._watchMerge(repo, taskId, rest);
    }, wait).unref?.();
  }

  // One role owns one working directory, so it takes one task at a time, until that task is handed over.
  _roleBusy(repo, roleId) {
    return [...this.activeRuns.values()].some(r => r.repo === repo && r.role === roleId);
  }

  // An accepted or returned task shows as such together with the entry in recent activity, not only after the next reading.
  _withDecisions(tasks) {
    if (this._decisions.size === 0) return tasks;
    return tasks.map(t => {
      const d = this._decisions.get(`${t.repo}:${t.id}`);
      if (!d) return t;
      if (!(t.readAt < d.at)) {
        this._decisions.delete(`${t.repo}:${t.id}`);
        return t;
      }
      return { ...t, status: d.status, claim: null, planAt: d.at };
    });
  }

  // Show tasks this computer is working on as running even before their claim has been read back.
  _withLocalRuns(repo, tasks) {
    const runs = new Map();
    for (const r of this.activeRuns.values()) {
      if (repo && r.repo !== repo) continue;
      for (const id of (Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task])) {
        runs.set(`${r.repo}:${id}`, r);
      }
    }
    if (runs.size === 0) return tasks;
    return tasks.map(t => {
      const run = runs.get(`${t.repo}:${t.id}`);
      if (!run || !['todo', 'running'].includes(t.status)) return t;
      return { ...t, status: 'running', doer: `${run.role}@${this.config.pc}`, startedAt: run.startedAt ?? t.startedAt, lastRunId: run.runId, isStaleRunning: false };
    });
  }

  // Problems that stop tasks from being picked up, in words the console can show as they are.
  getRunnerAlerts() {
    const alerts = [];
    const clock = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const githubNetErrors = [];
    for (const l of this._lateDeliveries.filter(x => Date.now() - x.at < 24 * 60 * 60_000)) {
      alerts.push({ level: 'warn', code: 'late_delivery_dropped', repo: l.repo, task: l.task, ...lateDelivery(l.task, l.lost) });
    }
    if (this.newerInstalledFn?.()) {
      alerts.push({ level: 'warn', code: 'restart_needed', conclusion: '新版已经装好，但还在用旧版干活', action: '重启一次就换成新版' });
    }
    const noSandbox = sandboxProblem(this.config);
    if (noSandbox) alerts.push({ level: 'bad', code: 'sandbox_unavailable', conclusion: '文件隔离用不了，先不开工', action: noSandbox });
    for (const p of this.config.projects ?? []) {
      if (p.taskSource !== 'github-issues') continue;
      alerts.push({ level: 'bad', code: 'task_source_unsupported', repo: p.repo, conclusion: `${p.repo.split('/').pop()} 用 GitHub Issues 当任务表，这个用法停了，不会派活`, action: '打开项目设置点保存，就改用 plan.md 任务表' });
    }
    alerts.push(...this.mergeDesk.alerts(), ...this.codeStore.alerts());
    const storesDown = new Map(); // message -> { repos, since }
    for (const repo of this._noMergeWorkflow) {
      if (this._evalErrors.has(repo) || !this.config.projects?.some(p => p.repo === repo)) continue;
      alerts.push({
        level: 'bad', code: 'project_not_ready', repo,
        conclusion: `${repo.split('/').pop()} 还没装自动合并，AI 做完的活交不上来，先不派活`,
        action: '点“准备好这个项目”，会往项目里加任务表和自动检查、合并的文件',
      });
    }
    for (const [repo, e] of this._evalErrors) {
      if (/^连不上 GitHub/.test(e.message)) {
        githubNetErrors.push([repo, e]);
        continue;
      }
      if (/^连不上存代码的电脑/.test(e.message)) {
        const id = parseStoreUrl(this.config.projects?.find(p => p.repo === repo)?.url)?.id;
        const down = storesDown.get(id) ?? { repos: [], since: e.since };
        down.repos.push(repo);
        down.since = Math.min(down.since, e.since);
        storesDown.set(id, down);
        continue;
      }
      alerts.push({
        level: 'bad',
        code: /里没有.*(分支|任务表)/.test(e.message) ? 'project_not_ready' : 'plan_unreadable',
        repo,
        conclusion: `读不到 ${repo.split('/').pop()} 的任务表，下面显示的是 ${clock(e.since)} 之前的情况`,
        action: e.message,
      });
    }
    for (const [id, d] of storesDown) {
      alerts.push({
        level: 'bad', code: 'store_offline', ...(d.repos.length === 1 ? { repo: d.repos[0] } : {}),
        conclusion: `连不上存代码的电脑 ${storeName(id)}（影响 ${d.repos.length} 个项目），下面显示的是 ${clock(d.since)} 之前的情况`,
        action: `已领的任务不受影响、做完的活不会丢；确认 ${storeName(id)} 开机、未休眠且联网后会自动恢复`,
      });
    }
    if (githubNetErrors.length && this._ghLocked) {
      const earliest = Math.min(...githubNetErrors.map(([, e]) => e.since));
      alerts.push({
        level: 'bad', code: 'github_login_locked',
        conclusion: `GitHub 登录信息被这台电脑锁住了，接不了活，下面显示的是 ${clock(earliest)} 之前的情况`,
        action: '网络没坏。电脑的桌面没人登录时，系统不给看保存的密码。去这台电脑上登录一次桌面就好，之后可以锁屏，别注销',
      });
    } else if (githubNetErrors.length >= 2) {
      const earliest = Math.min(...githubNetErrors.map(([, e]) => e.since));
      alerts.push({
        level: 'bad',
        code: 'plan_unreadable',
        conclusion: `连不上 GitHub（影响 ${githubNetErrors.length} 个项目），下面显示的是 ${clock(earliest)} 之前的情况`,
        action: githubNetErrors[0][1].message,
      });
    } else if (githubNetErrors.length === 1) {
      const [repo, e] = githubNetErrors[0];
      alerts.push({
        level: 'bad',
        code: 'plan_unreadable',
        repo,
        conclusion: `读不到 ${repo.split('/').pop()} 的任务表，下面显示的是 ${clock(e.since)} 之前的情况`,
        action: e.message,
      });
    }
    for (const e of this._dispatchErrors.values()) {
      const task = this.tasksCache.find(t => t.repo === e.repo && t.id === e.task);
      if (task?.status !== 'todo') continue;
      alerts.push({ level: 'bad', code: 'dispatch_failed', repo: e.repo, conclusion: `#${e.task} ${task.title} 没能开工`, action: e.message });
    }
    for (const t of this.tasksCache) {
      if (t.waitLoop?.[0] !== t.id) continue;
      const ring = t.waitLoop.map(id => `#${id}`).join('、');
      alerts.push({ level: 'warn', code: 'wait_loop', repo: t.repo, task: t.id, conclusion: t.waitLoop.length > 1 ? `${ring} 互相在等，谁都开不了工` : `${ring} 写着等它自己，开不了工`, action: `在网页上点开 #${t.id}，点“不等 #${t.waitLoop[1] ?? t.id} 了”` });
    }
    for (const h of this._held.values()) {
      const task = this.tasksCache.find(t => t.repo === h.repo && t.id === h.task);
      if (task && !['done', 'cancelled'].includes(task.status)) {
        alerts.push({ level: 'bad', code: 'workspace_in_use', repo: h.repo, task: h.task, conclusion: `#${h.task} ${task.title} 没能开工`, action: inUseText(h.programs) });
      }
    }
    for (const [name, until] of this.cliCooldowns) {
      if (until <= Date.now()) continue;
      const why = this.cliCooldownReasons.get(name) ?? {};
      const label = this.adapters.get(name)?.displayName || name;
      alerts.push({
        level: 'warn',
        code: 'cli_cooldown',
        cli: name,
        conclusion: why.blocked ? `${label} 被平台拒绝，已停用：账号可能受限` : `${label} 暂停使用到 ${clock(until)}：${why.conclusion ?? '刚才出错了'}`,
        action: why.blocked ? '先到它的官网看账号是否正常，再在“⋯ → AI 工具”里点“测试能不能用”，通过才恢复' : why.action ?? '在“⋯ → AI 工具”里点“测试能不能用”，通过就马上恢复',
      });
    }
    for (const c of this.doctorReport?.clis ?? []) {
      if (!c.installed || c.disabled || c.accountSummary?.quotaSource !== 'auto' || !isQuotaLow(c.accountSummary.quotaWindows)) continue;
      if ((this.cliCooldowns.get(c.name) ?? 0) > Date.now()) continue;
      alerts.push({ level: 'warn', code: 'quota_low', cli: c.name, conclusion: `${c.displayName || c.name} 的额度快用完了`, action: '在“⋯ → 账号与额度”里看还剩多少、什么时候恢复' });
    }
    for (const b of this._budgetBlocks.values()) {
      alerts.push({ level: 'warn', code: 'budget_exceeded', repo: b.repo, conclusion: b.conclusion, action: b.action });
    }
    const waitScan = this._scanQuotaWaits();
    if (waitScan.corrupted.length > 0) {
      alerts.push({
        level: 'bad',
        code: 'quota_wait_corrupt',
        conclusion: `发现 ${waitScan.corrupted.length} 条损坏的等待记录，已暂停复用相关工作区`,
        action: '请先备份相关工作区目录，再人工检查并清理损坏的记录文件',
      });
    }
    for (const w of waitScan.waits) {
      const ui = sanitizeQuotaWaitForUi(w);
      if (ui.status === 'manual' || ui.status === 'reserved') {
        alerts.push({
          level: 'warn',
          code: 'quota_wait_manual',
          repo: ui.repo,
          task: ui.task,
          conclusion: `#${ui.task} 等待额度恢复需要人工核对：${ui.reasonText}`,
          action: ui.manualAction,
        });
      } else if (ui.status === 'park_pending' || ui.remoteUnparked) {
        alerts.push({
          level: 'warn',
          code: 'quota_wait_park_pending',
          repo: ui.repo,
          task: ui.task,
          conclusion: `#${ui.task} 远端等待标记尚未写入，其他电脑暂时未被阻止`,
          action: ui.manualAction,
        });
      }
    }
    return alerts;
  }

  _scanQuotaWaits() {
    const scan = scanProtectedQuotaWaits(this.dataDir);
    this._corruptQuotaWaits = scan.corrupted;
    return scan;
  }

  _roleWorkspaceRealPath(project, role) {
    const safeRepo = String(project?.repo ?? '').replace(/[^a-zA-Z0-9._-]/g, '_');
    const raw = role?.workspaceDir ?? path.join(this.workspacesDir, `${safeRepo}-${role?.id}`);
    try { return fs.realpathSync.native(raw); } catch { return path.resolve(raw); }
  }

  _findQuotaWaitForRole(project, role, scan = null) {
    const waitScan = scan ?? this._scanQuotaWaits();
    const realDir = this._roleWorkspaceRealPath(project, role);
    return waitScan.waits.find(w => {
      if (w.repo === project.repo && w.role === role.id) return true;
      const wsDir = w.context?.workspaceDir;
      if (!wsDir) return false;
      try { return fs.realpathSync.native(wsDir) === realDir; } catch { return path.resolve(wsDir) === realDir; }
    }) ?? null;
  }

  _isProtectedRoleOrWorkspace(project, role, scan = null) {
    const waitScan = scan ?? this._scanQuotaWaits();
    if (waitScan.protectedRoleKeys.has(`${project.repo}:${role.id}`)) return true;
    if (waitScan.protectedRealDirs.has(this._roleWorkspaceRealPath(project, role))) return true;
    if (waitScan.corrupted.length > 0 && (!role.cli || role.cli === 'codex' || (role.fallbackClis ?? []).includes('codex'))) {
      return true;
    }
    return false;
  }

  _scheduleQuotaWaitCheck(atMs) {
    if (!this._started || !Number.isFinite(atMs)) return;
    const delay = Math.max(250, Math.min(atMs - Date.now(), 15 * 60_000));
    const target = Date.now() + delay;
    if (this._quotaWaitTimer && this._quotaWaitTimerAt && this._quotaWaitTimerAt <= target) return;
    clearTimeout(this._quotaWaitTimer);
    this._quotaWaitTimerAt = target;
    this._quotaWaitTimer = setTimeout(() => {
      this._quotaWaitTimer = null;
      this._quotaWaitTimerAt = 0;
      if (this._started) this.evaluateRepo(null).catch(() => {});
    }, delay);
    this._quotaWaitTimer.unref?.();
  }

  _scheduleNextQuotaWait(scan = null) {
    if (!this._started || this.config.quotaPolicy?.resumeCodex !== true) return;
    const waitScan = scan ?? this._scanQuotaWaits();
    let earliest = Infinity;
    for (const w of waitScan.waits) {
      if (w.manual || w.reserved || w.checking || w.state?.state === 'manual') continue;
      if (w.pc !== this.config.pc) continue;
      const at = Number(w.state?.nextCheckAtMs ?? (Date.now() + Number(this.config.quotaPolicy?.recheckIntervalMs ?? DEFAULT_RECHECK_INTERVAL_MS)));
      if (Number.isFinite(at) && at < earliest) earliest = at;
    }
    if (Number.isFinite(earliest)) this._scheduleQuotaWaitCheck(earliest);
  }

  _maybeStartQuotaWaitCheck(project, role, wait, inspected, decisions) {
    if (!wait || wait.repo !== project.repo || wait.role !== role.id || wait.pc !== this.config.pc) return false;
    if (wait.manual || wait.reserved || wait.checking || wait.state?.state === 'manual') return false;
    if (this.config.quotaPolicy?.resumeCodex !== true) return false;
    const wKey = quotaWaitKey(wait);
    if (this._quotaChecksInFlight.has(wKey)) return false;

    const plugin = pluginOf('codex');
    if (plugin && !pluginAllows(this.config, plugin.id, 'quota')) return false;
    const disabled = new Set((this.config.disabledClis ?? []).map(s => String(s ?? '').toLowerCase()));
    const reserved = new Set((this.config.quotaPolicy?.reservedClis ?? []).map(s => String(s ?? '').toLowerCase()));
    if (disabled.has('codex') || reserved.has('codex')) return false;

    const waitScope = wait.context?.stateAccountId || wait.accountId;
    const cdUntil = this.cliCooldowns.get('codex') ?? 0;
    if (cdUntil > Date.now()) {
      const why = this.cliCooldownReasons.get('codex') ?? {};
      if (why.blocked || why.kind !== 'quota_exceeded') return false;
      if (why.accountId && why.accountId !== waitScope) return false;
    }

    const adapter = this.adapters.get('codex');
    if (!adapter || adapter.builtin !== true) return false;
    const doc = (this.doctorReport?.clis ?? []).find(c => c.name === 'codex');
    if (doc && (doc.disabled || !['ready', 'ready (lazy)'].includes(doc.status))) return false;
    const accountSummary = doc?.accountSummary;
    const scopeSnap = this.accountManager?.listRoutingSnapshots?.({ clis: this.doctorReport?.clis ?? [], pc: this.config.pc })
      .find(s => s.cli === 'codex' && s.accountId === waitScope);
    if (scopeSnap) {
      if (['auth_required', 'need_login', 'access_blocked', 'chat_only'].includes(scopeSnap.status)) return false;
    } else if (accountSummary && accountSummary.activeAccountId === waitScope &&
        ['auth_required', 'need_login', 'access_blocked', 'chat_only'].includes(accountSummary.status)) {
      return false;
    }
    const bin = doc?.bin ?? adapter.detect?.()?.bin ?? null;
    if (!bin) return false;

    const nextCheckAtMs = Number(wait.state?.nextCheckAtMs ?? 0);
    if (nextCheckAtMs > Date.now()) {
      this._scheduleQuotaWaitCheck(nextCheckAtMs);
      return false;
    }

    const maxConc = Number(adapter.maxConcurrent);
    if (Number.isInteger(maxConc) && maxConc > 0) {
      const cliInUse = [...this.activeRuns.values()].filter(r => r?.cli === 'codex').length;
      if (cliInUse >= maxConc) return false;
    }

    const waitTask = (inspected.parsed.tasks ?? []).find(t => t.id === wait.task) ?? { id: wait.task, title: `#${wait.task}`, needs: [], slots: {} };
    if (!this._hasCapabilities(role, waitTask)) return false;
    const demand = mergeResourceDemands(
      role.slots,
      role.heavy ? { heavy: Math.max(1, Number(role.slots?.heavy ?? 1)) } : null,
      waitTask.slots
    );
    if (!this._canFitSlots(demand)) return false;

    if (this.dryRun) {
      decisions.push({ repo: project.repo, role: role.id, task: wait.task, cli: 'codex', action: 'would_resume_quota' });
      return true;
    }

    const runId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    this._quotaChecksInFlight.add(wKey);
    this.activeRuns.set(runId, {
      runId,
      pending: true,
      kind: 'quota_resume',
      repo: project.repo,
      task: wait.task,
      role: role.id,
      cli: 'codex',
      slots: demand,
      startedAt: formatUtcIso(),
      kill: null,
    });
    decisions.push({ repo: project.repo, role: role.id, task: wait.task, cli: 'codex', action: 'quota_resume' });
    this._executeTask(project, role, waitTask, inspected.mirrorPath, inspected.source, { adapter, bin }, { runId, quotaWait: wait })
      .catch(err => this._onDispatchError(project.repo, wait.task, runId, err))
      .finally(() => { this._quotaChecksInFlight.delete(wKey); });
    return true;
  }

  _blockedFile() { return path.join(this.dataDir, 'cli-blocked.json'); }

  // Knocking again after a platform refused an account is what gets it banned: only a person's test brings it back.
  _coolDown(name, cls) {
    this.cliCooldowns.set(name, Date.now() + cls.cooldownMs);
    this.cliCooldownReasons.set(name, {
      kind: cls.kind ?? 'unknown',
      accountId: cls.accountId ?? null,
      conclusion: cls.conclusion,
      action: cls.action,
    });
    if (cls.kind === 'access_blocked') {
      writeJsonAtomic(this._blockedFile(), { ...readJsonSafe(this._blockedFile(), {}), [name]: { at: new Date().toISOString(), conclusion: cls.conclusion, action: cls.action } });
      this._loadBlocked();
    }
  }

  _liftQuotaCooldown(name, accountId = null) {
    const why = this.cliCooldownReasons.get(name);
    if (why?.blocked) return false;
    if (accountId) this.accountManager?.clearCooldown?.(name, accountId);
    if (!why || why.kind !== 'quota_exceeded') return false;
    if (why.accountId && accountId && why.accountId !== accountId) return false;
    this.cliCooldownReasons.delete(name);
    return this.cliCooldowns.delete(name);
  }

  _loadBlocked() {
    for (const [name, why] of Object.entries(readJsonSafe(this._blockedFile(), {}) ?? {})) {
      this.cliCooldowns.set(name, Number.MAX_SAFE_INTEGER);
      this.cliCooldownReasons.set(name, { ...why, blocked: true });
    }
  }

  _liftCoolDown(name) {
    const blocked = readJsonSafe(this._blockedFile(), {}) ?? {};
    if (name in blocked) { delete blocked[name]; writeJsonAtomic(this._blockedFile(), blocked); }
    this.cliCooldownReasons.delete(name);
    return this.cliCooldowns.delete(name);
  }

  // A dispatch that dies before the CLI starts must leave a record and be tried again.
  _onDispatchError(repo, taskId, runId, err) {
    this.activeRuns.delete(runId);
    if (err?.code === 'WORKSPACE_IN_USE') {
      // Said once; it starts by itself when the programs are gone, so no retries and no count.
      this._dispatchErrors.delete(`${repo}:${taskId}`);
      this._hold(err, repo, taskId);
      console.error(`任务 #${taskId}（${repo}）没能开工：${err.message}`);
      return;
    }
    const project = (this.config.projects ?? []).find(p => p.repo === repo);
    const message = explainGitError(err, { repo, url: project && this._repoUrl(project) });
    const key = `${repo}:${taskId}`;
    const count = (this._dispatchRetries.get(key) ?? 0) + 1;
    this._dispatchRetries.set(key, count);
    this._dispatchErrors.set(key, { repo, task: taskId, message });
    this._writeAudit({ event: 'dispatch_error', repo, task: taskId, runId, failures: count, error: message, detail: String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 300) });
    console.error(`任务 #${taskId}（${repo}）没能开工：${message}`);
    if (count > 3 || !this._started) return;
    setTimeout(() => this.evaluateRepo(repo).catch(() => {}), this.config.dispatchRetryMs ?? 30_000).unref?.();
  }

  sendAlertWebhook(payload = {}) {
    const url = this.config?.reportPolicy?.webhookUrl;
    if (!url || this.dryRun) return;
    if (payload.level === 'info' && this.config?.reportPolicy?.alertOnlyActionable !== false) return;
    const key = `${payload.code ?? 'alert'}:${payload.repo ?? ''}:${payload.task ?? ''}`;
    const now = Date.now();
    this._webhookLastSent ??= new Map();
    const cooldownMs = payload.code === 'disk_low' ? 60 * 60_000 : 10 * 60_000;
    if (now - (this._webhookLastSent.get(key) ?? 0) < cooldownMs) return;
    this._webhookLastSent.set(key, now);
    sendWebhookNotification(url, payload).then(res => {
      if (!res?.ok) {
        this._writeAudit({ event: 'webhook_failed', code: payload.code ?? 'alert', host: res?.host ?? '', error: res?.error ?? '推送失败' });
      }
    }).catch(() => {
      this._writeAudit({ event: 'webhook_failed', code: payload.code ?? 'alert', error: '推送失败' });
    });
  }

  async evaluateRepo(repoName = null, { queueIfBusy = true } = {}) {
    if (this._evaluating) {
      if (queueIfBusy) this._pendingEvalRepos.add(repoName ?? '*');
      return { skipped: true, reason: 'busy' };
    }
    this._evaluating = true;
    let markDone;
    this._evalDone = new Promise(resolve => { markDone = resolve; });
    try {
      await this._releaseHeld();
      const { freeGb, minDisk, diskLow } = this._freeDisk();
      const waitScan = this._scanQuotaWaits();
      // On hold no task is started, but the board still shows the current task list.
      const hold = this.paused ? 'paused' : diskLow ? 'disk_low' : sandboxProblem(this.config) ? 'sandbox_unavailable' : null;
      if (hold === 'disk_low') {
        const alertPayload = { level: 'bad', code: 'disk_low', conclusion: `本机磁盘只剩 ${freeGb}GB（安全线 ${minDisk}GB），已暂停领新任务`, freeGb, minDisk };
        await runHooks(this.config.hooks, 'onAlert', alertPayload, { baseDir: this.baseDir });
        this.sendAlertWebhook(alertPayload);
      }
      if (!hold) {
        const drained = await drainPushQueue(this.queueFile, { notNow: item => this.waitsForUnlock(item, this._repoUrl((this.config.projects ?? []).find(p => p.repo === item.repo) ?? { repo: String(item.repo ?? '') })) });
        for (const item of drained.pushedItems ?? []) {
          if (item?.finishQuotaWait) {
            try { finishQuotaWait(this.dataDir, item.finishQuotaWait); } catch { /* ignore */ }
          }
        }
        for (const item of drained.staleItems ?? []) {
          this._lateDeliveries.push({ repo: item.repo, task: item.task, at: Date.now(), ...(item.lost ? { lost: true } : {}) });
          this._writeAudit({ event: 'late_delivery_dropped', repo: item.repo, task: item.task, runId: item.runId, branch: item.branch, sha: item.sha, ...(item.lost ? { lost: true } : {}) });
          await runHooks(this.config.hooks, 'onAlert', {
            level: 'warn', code: 'late_delivery_dropped', repo: item.repo, task: item.task,
            ...lateDelivery(item.task, item.lost),
          }, { baseDir: this.baseDir });
        }
      }
      if (!hold && this.config.autoRouting?.enabled === true && (this.config.ui?.peers ?? []).length > 0) {
        await this.refreshPeerRoutingSnapshots();
      }
      const projects = repoName
        ? (this.config.projects ?? []).filter(p => p.repo === repoName)
        : (this.config.projects ?? []);

      const decisions = [];
      const allClaims = [];
      const allTasks = [];
      const readRepos = new Set();

      for (const project of projects) {
        let inspected;
        try {
          inspected = await this.inspectRepo(project);
          // Read again after giving back, so the task is free in this very round.
          if (await this._giveBackLater(project, inspected.mirrorPath)) inspected = await this.inspectRepo(project);
        } catch (err) {
          decisions.push({ repo: project.repo, error: err.message });
          this._noteEvalError(project.repo, err);
          continue;
        }
        if (inspected.parsed.ok === false) this._noteEvalError(project.repo, new Error(inspected.parsed.error ?? 'plan.md is not readable'));
        else this._evalErrors.delete(project.repo);
        readRepos.add(project.repo);
        allClaims.push(...inspected.claims);
        allTasks.push(...(inspected.parsed.tasks ?? []));

        for (const role of hold ? [] : project.roles ?? []) {
          let winningElig = null;
          // Claims read above can predate runs started since, so count those as running too.
          if (this._noMergeWorkflow.has(project.repo)) {
            decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: 'project_not_ready' });
            continue;
          }
          const current = { ...inspected.parsed, tasks: this._withLocalRuns(project.repo, inspected.parsed.tasks ?? []) };
          if (this._roleBusy(project.repo, role.id)) {
            decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: 'role_busy' });
            continue;
          }
          const budgetKey = `${project.repo}:${role.id}`;
          if (this.config.budgets && typeof this.config.budgets === 'object') {
            const budget = evaluateDailyBudget({
              budgets: this.config.budgets,
              runs: readRuns(this.dataDir, { active: new Set(this.activeRuns.keys()) }),
              repo: project.repo,
              roleId: role.id,
            });
            if (!budget.ok) {
              this._budgetBlocks.set(budgetKey, { repo: project.repo, roleId: role.id, conclusion: budget.conclusion, action: budget.action, at: Date.now() });
              decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: budget.reason });
              continue;
            }
          }
          this._budgetBlocks.delete(budgetKey);
          if (this._held.has(this._workspaceOf(project, role))) {
            decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: 'workspace_in_use' });
            continue;
          }
          if (this._isProtectedRoleOrWorkspace(project, role, waitScan)) {
            const waitForRole = this._findQuotaWaitForRole(project, role, waitScan);
            const dispatched = this._maybeStartQuotaWaitCheck(project, role, waitForRole, inspected, decisions);
            if (!dispatched) {
              decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: waitForRole ? 'quota_wait_protected' : 'quota_wait_corrupt' });
            }
            continue;
          }
          const level = isGmRole(role) ? 'gm' : isLeadRole(role) ? 'lead' : null;
          if (level && this.config.aiReview !== false && !this.dryRun && this._startReview(project, role, level, inspected)) {
            decisions.push({ repo: project.repo, role: role.id, action: 'review' });
            continue;
          }
          const cliStats = this._getCachedCliStats();
          // Managers judge work; they only do a task themselves when it names them.
          const picked = inspected.source.pickNext(current, level ? { ...role, onlyNamed: true } : role, {
            pc: this.config.pc,
            scheduleMode: this.config.schedulePolicy?.mode,
            filter: candidate => {
              const alreadyRunning = [...this.activeRuns.values()].some(r => r.repo === project.repo && (Number(r.task) === Number(candidate.id) || (Array.isArray(r.tasks) && r.tasks.includes(candidate.id))));
              if (alreadyRunning) return { ok: false, reason: 'already_running' };
              const elig = evaluateTaskEligibility({
                role,
                task: candidate,
                capabilities: this._availableCapabilities(),
                activeRuns: this.activeRuns,
                limits: this.config.slots ?? { total: 2 },
                defaultOneKeys: this._defaultOneKeys(),
                adapters: this.adapters,
                doctorClis: this.doctorReport?.clis ?? [],
                disabledClis: this.config.disabledClis ?? [],
                cliCooldowns: this.cliCooldowns,
                cliCooldownReasons: this.cliCooldownReasons,
                accountSnapshots: this._collectLocalAccountSnapshots(),
                quotaPolicy: this.config.quotaPolicy,
                cliStats,
              });
              if (!elig.ok) return { ok: false, reason: elig.reason };
              winningElig = elig;
              return { ok: true };
            },
          });
          if (!picked.task || !winningElig) {
            decisions.push({ repo: project.repo, role: role.id, action: 'skip', reason: picked.reason });
            continue;
          }
          let selected = winningElig.selected;
          let autoRoute = null;
          if (this.config.autoRouting?.enabled === true) {
            const primaryAdapter = this.adapters.get(role.cli) ?? selected.adapter;
            let selInfo = { mode: 'native' };
            try {
              selInfo = inspectModelSelection({ config: this.config, project, role, task: picked.task, adapter: primaryAdapter });
            } catch { /* explicit error handled by executor */ }
            if (selInfo.mode === 'auto' || (selInfo.mode === 'native' && (picked.task?.autoRoute === true || role?.autoRoute === true))) {
              await this._ensureAutoAccountIdentity(role);
              if ((this.config.ui?.peers ?? []).length > 0) await this.refreshPeerRoutingSnapshots();
              const autoDecision = this._previewAutoRouting({ project, role, task: picked.task, preview: false });
              if (!autoDecision.selected) {
                decisions.push({ repo: project.repo, role: role.id, task: picked.task.id, action: 'skip', reason: 'auto_no_candidate' });
                continue;
              }
              const targetCli = autoDecision.selected.adapter.name;
              const recheckCtx = this._buildProbeContext(targetCli, { role });
              if (autoDecision.selected.accountId && recheckCtx.scopeAccountId !== autoDecision.selected.accountId) {
                decisions.push({ repo: project.repo, role: role.id, task: picked.task.id, action: 'skip', reason: 'auto_account_changed' });
                continue;
              }
              selected = { adapter: autoDecision.selected.adapter, bin: autoDecision.selected.bin };
              autoRoute = {
                model: autoDecision.selected.model,
                accountId: recheckCtx.account.id,
                cliHome: recheckCtx.effectiveCliHome,
                decision: sanitizeAutoDecision(autoDecision),
              };
            }
          }
          if (this.dryRun) {
            decisions.push({
              repo: project.repo,
              role: role.id,
              task: picked.task.id,
              title: picked.task.title,
              cli: selected.adapter.name,
              ...(autoRoute ? { model: autoRoute.model, autoRouted: true } : {}),
              action: 'would_run',
            });
            continue;
          }
          const runId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
          if (autoRoute) {
            this._writeAudit({
              event: 'auto_route',
              repo: project.repo,
              task: picked.task.id,
              role: role.id,
              runId,
              cli: selected.adapter.name,
              model: autoRoute.model,
              reason: autoRoute.decision.reason,
              accountTag: autoRoute.decision.selected?.accountTag ?? null,
              quotaState: autoRoute.decision.selected?.quotaState ?? 'unknown',
              costKnown: Boolean(autoRoute.decision.selected?.cost?.known),
            });
          }
          // Reserve slots & CLI concurrency synchronously before async claim/worktree setup.
          this.activeRuns.set(runId, {
            runId,
            pending: true,
            repo: project.repo,
            task: picked.task.id,
            role: role.id,
            cli: selected.adapter.name,
            slots: winningElig.demand,
            startedAt: formatUtcIso(),
            kill: null,
          });
          decisions.push({
            repo: project.repo,
            role: role.id,
            task: picked.task.id,
            cli: selected.adapter.name,
            ...(autoRoute ? { model: autoRoute.model, autoRouted: true } : {}),
            action: 'dispatch',
          });
          this._executeTask(project, role, picked.task, inspected.mirrorPath, inspected.source, selected, { runId, ...(autoRoute ? { autoRoute } : {}) })
            .catch(err => this._onDispatchError(project.repo, picked.task.id, runId, err));
        }
      }

      // A repository that could not be read keeps its last known tasks; the console says they are old.
      const configured = new Set((this.config.projects ?? []).map(p => p.repo));
      const keep = item => configured.has(item.repo) && !readRepos.has(item.repo);
      this.activeClaims = [...this.activeClaims.filter(keep), ...allClaims];
      this.tasksCache = [...this.tasksCache.filter(keep), ...allTasks];
      if (this.config.reportPolicy?.autoBatchReport !== false && !this.dryRun) {
        for (const repo of readRepos) {
          if (this._evalErrors.has(repo)) continue;
          try {
            const report = trackBatchCompletion(this.dataDir, repo, allTasks, () => buildRecords({
              runs: readRuns(this.dataDir, { active: new Set(this.activeRuns.keys()) }), tasks: allTasks,
            }).records);
            if (!report) continue;
            const doneCount = report.counts.done;
            this._writeAudit({ event: 'batch_report', repo, total: report.counts.total, done: doneCount });
            this._emit('batch_report', { repo, counts: report.counts, generatedAt: report.generatedAt });
            if (this.config.reportPolicy?.alertOnlyActionable !== false) continue;
            const batchAlert = {
              level: 'info', code: 'batch_completed', repo,
              conclusion: `${repo} 本批 ${doneCount} 个任务全部完成，已生成统一汇报`,
              action: '可在 AI 成绩单或设置中心的通知与汇报里查看',
            };
            runHooks(this.config.hooks, 'onAlert', batchAlert, { baseDir: this.baseDir }).catch(() => {});
            this.sendAlertWebhook(batchAlert);
          } catch (err) {
            this._writeAudit({ event: 'batch_report_error', repo, error: err.message });
          }
        }
      }
      this.conflicts = detectConflicts(this.activeClaims);
      if (this.conflicts.length > 0) {
        await runHooks(this.config.hooks, 'onConflict', { conflicts: this.conflicts }, { baseDir: this.baseDir });
        this._emit('conflict', { conflicts: this.conflicts });
      }
      this._emit('tasks', { tasks: this._withHeld(this._withDecisions(this.tasksCache)), claims: this.activeClaims, conflicts: this.conflicts });
      if (hold) return { skipped: true, reason: hold, ...(hold === 'disk_low' ? { freeGb } : {}) };
      return { skipped: false, decisions, conflicts: this.conflicts };
    } finally {
      this._evaluating = false;
      markDone();
      if (this._pendingEvalRepos.size > 0 && this._started) {
        const next = this._pendingEvalRepos.has('*') ? null : [...this._pendingEvalRepos][0];
        this._pendingEvalRepos.clear();
        setTimeout(() => this.evaluateRepo(next).catch(() => {}), 200).unref?.();
      }
    }
  }

  // Short, secret-free history for the console: what started, finished, or went wrong.
  _loadRecentEvents() {
    try {
      const lines = fs.readFileSync(path.join(this.dataDir, 'audit.log'), 'utf8').trimEnd().split('\n').slice(-1000);
      return lines.map(l => { try { return toRecentEvent(JSON.parse(l)); } catch { return null; } }).filter(Boolean).slice(-RECENT_EVENTS_MAX);
    } catch { return []; }
  }

  _writeAudit(entry) {
    const decided = entry.event === 'task_review' && { accept: 'done', redo: 'todo', answer: 'todo' }[entry.verdict];
    if (decided) {
      this._decisions.set(`${entry.repo}:${entry.task}`, { status: decided, at: Date.now() });
      this._emit('tasks', {});
    }
    const recent = toRecentEvent({ ts: formatUtcIso(), ...entry });
    if (recent) {
      this.recentEvents.push(recent);
      if (this.recentEvents.length > RECENT_EVENTS_MAX) this.recentEvents.shift();
    }
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const line = JSON.stringify({ ts: formatUtcIso(), pc: this.config.pc ?? 'local', ...entry }) + '\n';
      fs.appendFileSync(path.join(this.dataDir, 'audit.log'), line, 'utf8');
    } catch { /* never block main execution on audit write failure */ }
  }

  // A broken file must not stop work: the task runs without it.
  _readMemory(workspaceDir) {
    try {
      const file = path.join(workspaceDir, MEMORY_FILE);
      return parseMemory(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    } catch { return null; }
  }

  _startReview(project, role, level, { parsed, source, mirrorPath }) {
    const key = t => `${project.repo}:${t.id}`;
    const roleNames = [role.id, ...(role.aliases ?? [])];
    const skip = t => [...this.activeRuns.values()].some(r => r.repo === project.repo && (Number(r.task) === Number(t.id) || (Array.isArray(r.tasks) && r.tasks.includes(t.id))));
    const reviewPolicy = { ...this.config.reviewPolicy, ...project.reviewPolicy };
    const questionTask = pickReviewTask((parsed.tasks ?? []).filter(t => t.question), level, { roleNames, skip });
    const batchCandidates = questionTask
      ? []
      : pickReviewTasks(parsed.tasks ?? [], level, { roleNames, skip, maxCount: reviewPolicy.batchMaxTasks ?? 8 });
    const isBatch = !questionTask && batchCandidates.length >= 2 && reviewPolicy.batchReview !== false;
    const task = questionTask ?? batchCandidates[0] ?? null;
    if (!task) {
      // The merge writes plan.md first and drops the worker's lease a moment later, without another signal.
      const soon = (parsed.tasks ?? []).some(t => t.status === 'review' && t.claim && String(t.doer).startsWith(`${t.claim.role}@`));
      if (soon && this._started && !this._reviewRecheck.has(project.repo)) {
        this._reviewRecheck.add(project.repo);
        setTimeout(() => {
          this._reviewRecheck.delete(project.repo);
          this.evaluateRepo(project.repo).catch(() => {});
        }, 45_000).unref?.();
      }
      return false;
    }
    const elig = evaluateTaskEligibility({
      role: reviewSelectionRole(role, reviewPolicy, level),
      task: { id: task.id, title: task.title },
      capabilities: this._availableCapabilities(),
      activeRuns: this.activeRuns,
      limits: this.config.slots ?? { total: 2 },
      defaultOneKeys: this._defaultOneKeys(),
      adapters: this.adapters,
      doctorClis: this.doctorReport?.clis ?? [],
      disabledClis: this.config.disabledClis ?? [],
      cliCooldowns: this.cliCooldowns,
      quotaPolicy: this.config.quotaPolicy,
    });
    if (!elig.ok) return false;
    const runId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    const coveredTasks = isBatch ? batchCandidates : [task];
    this.activeRuns.set(runId, {
      runId, kind: 'review', repo: project.repo, task: task.id,
      ...(isBatch ? { tasks: coveredTasks.map(t => t.id) } : {}),
      role: role.id, pc: this.config.pc,
      cli: elig.selected.adapter.name, model: '', effort: '',
      title: isBatch
        ? `批量验收 #${coveredTasks.map(t => t.id).join(', #')}`
        : `${task.question ? '回答' : '验收'} #${task.id}`,
      slots: elig.demand, startedAt: formatUtcIso(), kill: null,
    });
    let again = 1_000;
    const job = isBatch
      ? this._runReviewBatch(project, role, level, coveredTasks, source, mirrorPath, elig.selected, runId)
      : this._runReview(project, role, level, task, source, mirrorPath, elig.selected, runId);
    job
      .then(wait => {
        again = wait;
        if (!isBatch) this._reviewFails.delete(key(task));
      })
      .catch(async err => {
        if (err?.code === 'WORKSPACE_IN_USE') {
          this._hold(err, project.repo, task.id);
          again = 0;
          return;
        }
        if (err?.toolNotReady) {
          this._writeAudit({ event: 'review_error', repo: project.repo, task: task.id, ...(isBatch ? { tasks: coveredTasks.map(t => t.id) } : {}), role: role.id, runId, error: err.message });
          again = err.retryMs ? err.retryMs + 1_000 : 0;
          return;
        }
        let maxFails = 0;
        for (const t of coveredTasks) {
          const n = (this._reviewFails.get(key(t)) ?? 0) + 1;
          this._reviewFails.set(key(t), n);
          if (n > maxFails) maxFails = n;
        }
        const error = explainGitError(err, { repo: project.repo, url: this._repoUrl(project) });
        this._writeAudit({ event: 'review_error', repo: project.repo, task: task.id, ...(isBatch ? { tasks: coveredTasks.map(t => t.id) } : {}), role: role.id, runId, error });
        again = maxFails > 3 ? 0 : this.config.dispatchRetryMs ?? 30_000;
      })
      .finally(async () => {
        await this._closeLeftovers(runId);
        this.activeRuns.delete(runId);
        if (this._started && again) setTimeout(() => this.evaluateRepo(project.repo).catch(() => {}), again).unref?.();
      });
    return true;
  }

  async _closeLeftovers(runId) {
    const left = this._leftovers.get(runId);
    this._leftovers.delete(runId);
    if (!left?.windows.length) return;
    try {
      const slack = process.platform === 'darwin' ? 1_000 : 50;
      const windows = left.windows.map(([from, to]) => [from - slack, to + slack]);
      const closed = await closePrograms(await programsIn(left.dir, { windows }));
      // Names only: command lines can carry paths and keys.
      if (closed.length) this._writeAudit({ event: 'leftovers_closed', repo: left.repo, task: left.task, runId, programs: closed.map(p => p.name) });
    } catch { /* tidying up must not fail the run */ }
  }

  _workspaceOf(project, role) {
    return role.workspaceDir ?? path.join(this.workspacesDir, `${project.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${role.id}`);
  }

  // The programs that kept a folder from being used are gone: it can be tried again.
  async _releaseHeld() {
    for (const [dir, held] of this._held) {
      if ((await stillRunning(held.programs)).length === 0) this._held.delete(dir);
    }
  }

  _hold(err, repo, task) {
    this._held.set(err.workspaceDir, { repo, task, dir: err.workspaceDir, programs: err.programs });
    this._writeAudit({ event: 'workspace_in_use', repo, task, programs: err.programs.map(p => p.name) });
    this._emit('tasks', {});
  }

  // Which tasks cannot start here because of open programs, for the board.
  _withHeld(tasks) {
    if (this._held.size === 0) return tasks;
    return tasks.map(t => {
      const held = t.status === 'todo' && [...this._held.values()].find(h => h.repo === t.repo && h.task === t.id);
      return held ? { ...t, held: { pc: this.config.pc, programs: [...new Set(held.programs.map(p => p.name))] } } : t;
    });
  }

  // The button on the board. The list is made anew here: only what was shown and is still there gets closed.
  async closeHolders({ repo, task, source = 'ui' } = {}) {
    const held = [...this._held.values()].find(h => h.repo === repo && h.task === Number(task));
    if (!held) throw Object.assign(new Error('现在没有程序占着它的工作文件夹'), { statusCode: 409 });
    const found = await programsIn(held.dir);
    const closed = await closePrograms(found.filter(p => held.programs.some(q => sameProgram(p, q))));
    const left = await stillRunning(held.programs);
    if (closed.length) this._writeAudit({ event: 'holders_closed', repo, task: held.task, programs: closed.map(p => p.name), source });
    if (left.length) {
      throw Object.assign(new Error(`${[...new Set(left.map(p => p.name))].join('、')} 关不掉，请到那台电脑上手动关`), { statusCode: 409 });
    }
    this._held.delete(held.dir);
    this._emit('tasks', {});
    Promise.resolve(this.evaluateRepo(repo)).catch(() => {});
    return { closed: closed.map(p => p.name) };
  }

  _recoveredFile() {
    return path.join(this.dataDir, 'recovered.json');
  }

  _rememberRecovered(repo, task, dir) {
    const all = readJsonSafe(this._recoveredFile(), {}) ?? {};
    all[`${repo}:${task}`] = dir;
    try { writeJsonAtomic(this._recoveredFile(), all); } catch { /* only the hint is lost */ }
  }

  _recoveredFor(repo, task) {
    const dir = (readJsonSafe(this._recoveredFile(), {}) ?? {})[`${repo}:${task}`];
    return dir && fs.existsSync(dir) ? dir : '';
  }

  _forgetRecovered(repo, task) {
    const all = readJsonSafe(this._recoveredFile(), {}) ?? {};
    if (!(`${repo}:${task}` in all)) return;
    delete all[`${repo}:${task}`];
    try { writeJsonAtomic(this._recoveredFile(), all); } catch { /* shown once more */ }
  }

  _unreturnedFile() {
    return path.join(this.dataDir, 'unreturned-claims.json');
  }

  // Nothing ran: the claim goes back at once. Offline, it is written down and given back later,
  // or the board would show the task as running until the claim times out.
  async _giveBack(project, task, sha, mirrorPath) {
    try {
      await releaseClaim(mirrorPath, task, { sshKeyPath: project.sshKeyPath, expectedSha: sha });
    } catch {
      const list = readJsonSafe(this._unreturnedFile(), []) ?? [];
      try { writeJsonAtomic(this._unreturnedFile(), [...list, { repo: project.repo, task, sha }]); } catch { /* it times out by itself */ }
    }
  }

  async _giveBackLater(project, mirrorPath) {
    const list = readJsonSafe(this._unreturnedFile(), []) ?? [];
    const done = [];
    for (const item of list.filter(x => x.repo === project.repo)) {
      if ([...this.activeRuns.values()].some(r => r.repo === item.repo && (Number(r.task) === Number(item.task) || (Array.isArray(r.tasks) && r.tasks.includes(item.task))))) continue;
      try {
        // Only the very claim that was taken: anyone's newer one stays, and the note is dropped.
        const live = await readClaim(mirrorPath, item.task, { sshKeyPath: project.sshKeyPath });
        if (live.exists && live.sha === item.sha) {
          await releaseClaim(mirrorPath, item.task, { sshKeyPath: project.sshKeyPath, expectedSha: item.sha });
          this._writeAudit({ event: 'claim_given_back', repo: item.repo, task: item.task });
        }
        done.push(item);
      } catch { /* still offline */ }
    }
    if (!done.length) return false;
    // Read again: a run may have added one meanwhile.
    const now = (readJsonSafe(this._unreturnedFile(), []) ?? []).filter(x => !done.some(d => d.repo === x.repo && d.sha === x.sha));
    try { writeJsonAtomic(this._unreturnedFile(), now); } catch { /* tried again next time */ }
    return true;
  }

  // Returns how long to wait before looking at the project again (0: the next signal will do).
  _runReview(...args) {
    return runReview(this, ...args);
  }

  _runReviewBatch(...args) {
    return runReviewBatch(this, ...args);
  }

  // The run stays in activeRuns until its work is committed and pushed: before that, another task
  // of the same role would overwrite the shared working directory.
  async _executeTask(project, role, task, mirrorPath, source, cli, opts = {}) {
    const runId = opts.runId || `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    let status;
    try {
      status = await this._runTask(project, role, task, mirrorPath, source, cli, { ...opts, runId });
    } finally {
      // Before the role takes its next task.
      await this._closeLeftovers(runId);
      this.activeRuns.delete(runId);
    }
    if (!status) return;
    this._emit('tasks', { tasks: this.getSnapshot().tasks, claims: this.activeClaims, conflicts: this.conflicts });
    if (status === 'quota_wait' || status === 'quota_wait_skip') {
      this._scheduleNextQuotaWait();
      return;
    }
    // Failed runs wait for the next signal or patrol, so a broken CLI is not started in a loop.
    if (this._started && !['env_error', 'aborted'].includes(status)) {
      setTimeout(() => this.evaluateRepo(project.repo).catch(() => {}), 1_000).unref?.();
    }
  }

  _runTask(...args) {
    return runTask(this, ...args);
  }

  getSnapshot() {
    this._freeDisk();
    const waitScan = this._scanQuotaWaits();
    const uiWaits = waitScan.waits.map(w => sanitizeQuotaWaitForUi(w));
    const waitByTask = new Map(uiWaits.map(w => [`${w.repo}:${w.task}`, w]));
    const unsent = new Set(readQueue(this.queueFile).map(q => `${q.repo}:${q.task}`));
    return {
      pc: this.config.pc,
      nodeRole: resolveEffectiveNodeRole(this.config),
      paused: this.paused,
      triggerMode: this.config.trigger?.mode ?? 'direct',
      triggerState: this.triggerState,
      relayBaseUrl: deriveRelayBaseUrl(this.config.trigger),
      capabilities: this._availableCapabilities(),
      slots: this.config.slots ?? { total: 2 },
      projects: (this.config.projects ?? []).map(p => ({
        repo: p.repo,
        branch: p.branch ?? 'dev',
        taskSource: p.taskSource ?? 'markdown-plan',
        roles: p.roles ?? [],
      })),
      activeRuns: [...this.activeRuns.values()].map(r => ({ ...r, kill: undefined })),
      activeClaims: this.activeClaims,
      quotaWaits: uiWaits,
      conflicts: this.conflicts,
      recentEvents: [...this.recentEvents],
      memory: Object.fromEntries(this._memory),
      tasks: this._withHeld(this._withLocalRuns(null, this._withDecisions(this.tasksCache))).map(t => {
        if (t.claim?.status === 'quota_wait') {
          const qw = waitByTask.get(`${t.repo}:${t.id}`) ?? sanitizeQuotaWaitForUi({
            repo: t.repo, task: t.id, pc: t.claim.pc, role: t.claim.role, cli: 'codex', context: { claimSha: t.claim.sha },
          });
          return { ...t, phase: 'quota_wait', quotaWait: qw };
        }
        if (t.claim?.handedIn && t.status === 'running') return { ...t, phase: 'merging' };
        return t.claim?.pc === this.config.pc && t.status === 'running' && ![...this.activeRuns.values()].some(r => r.repo === t.repo && (Number(r.task) === Number(t.id) || (Array.isArray(r.tasks) && r.tasks.includes(t.id))))
          ? { ...t, phase: unsent.has(`${t.repo}:${t.id}`) ? 'unsent' : 'merging' }
          : t;
      }),
      alerts: this.getRunnerAlerts(),
      doctor: this.doctorReport,
      signin: this.getSigninSummary(),
      accounts: this.getAccountsSummary(),
      cliScores: Object.fromEntries(this._getCachedCliStats()),
    };
  }

  saveConfig() {
    if (this.configPath) {
      writeJsonAtomic(this.configPath, this.config);
    }
  }

  getSanitizedConfig() {
    const out = sanitizeWorkerConfig(this.config, this.configPath);
    for (const p of out.projects ?? []) if (this._mergeBy.has(p.repo)) p.merging = this._mergeBy.get(p.repo);
    return out;
  }

  setRemoteAccess({ enabled, rotateToken = false, relayOnly = false } = {}) {
    const res = applyRemoteAccessUpdate(this.config, { enabled, rotateToken, relayOnly });
    this.saveConfig();
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return res;
  }

  upsertPeer(input = {}) {
    const record = applyPeerUpsert(this.config, input);
    this.saveConfig();
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return record;
  }

  removePeer(peerId) {
    const res = applyPeerRemove(this.config, peerId);
    this.saveConfig();
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return res;
  }

  getPeerWithSecret(peerId) {
    const clean = String(peerId ?? '').trim();
    return (this.config.ui?.peers ?? []).find(p => p.id === clean) ?? null;
  }

  _buildTrigger() {
    return createTrigger(this.config, {
      cursorFile: this.cursorFile,
      projects: () => this.config.projects ?? [],
      readTip: p => readBranchTip({ url: this._repoUrl(p), branch: p.branch ?? 'dev', sshKeyPath: p.sshKeyPath }),
      onChange: async ({ repo }) => {
        if ((this.config.trigger?.mode ?? 'direct') === 'bell-sse') {
          this._belled.add(repo);
          return this.evaluateReliably(repo, { source: 'bell' });
        }
        // Looking once a minute is the retry.
        const failed = (await this.evaluateRepo(repo))?.decisions?.find(d => d.error);
        if (failed) throw new Error(failed.error);
      },
      onResync: async ({ reason = 'resync' } = {}) => {
        // The patrol repeats every few minutes anyway; only relay-requested resyncs need retry + ACK semantics.
        if (reason === 'resync') await this.evaluateReliably(null, { source: reason });
        else await this.evaluateRepo(null);
      },
      onRpc: payload => this.onTunnelRpc?.(payload),
      onStateChange: st => {
        this.triggerState = st;
        this._emit('trigger_state', { state: st });
      },
    });
  }

  // The cloud server only passes on what GitHub tells it, and most projects never had that set up there. So the main
  // computer also looks at them itself, and tells the others about new commits.
  _startLookout() {
    this.lookout?.stop();
    this.lookout = null;
    if (this.config.trigger?.mode !== 'bell-sse' || resolveEffectiveNodeRole(this.config) === 'worker') return;
    this.lookout = new BranchPollTrigger({
      pollIntervalMs: 30_000,
      fullCheckMs: Infinity, // the other trigger does that
      projects: () => (this.config.projects ?? []).filter(p => !parseStoreUrl(this._repoUrl(p)) && !this._belled.has(p.repo)),
      readTip: p => readBranchTip({ url: this._repoUrl(p), branch: p.branch ?? 'dev', sshKeyPath: p.sshKeyPath, claims: true }),
      onChange: async ({ repo, sha, before }) => {
        if (!before) return; // everything was looked at when starting
        if (before.split(' ')[0] !== sha.split(' ')[0]) this.nudgePeersFn?.(repo, { direct: false });
        await this.evaluateReliably(repo, { source: 'lookout' });
      },
    });
    this.lookout.start();
  }

  reloadTrigger() {
    if (this.trigger) {
      try { this.trigger.stop(); } catch { /* ignore */ }
    }
    this.trigger = this._buildTrigger();
    this.trigger.start();
    this._startLookout();
    this._emit('trigger_reloaded', { mode: this.config.trigger?.mode ?? 'direct' });
  }

  // Adds what is missing to the project itself (a commit on its working branch), so only when somebody asked for it.
  // `mergeBy`: who tests and merges finished work, "computer" (this one) or "github". Left out, the project keeps what it has.
  async prepareProject({ repo, branch = '', taskSource = '', replace = false, mergeBy = '' } = {}) {
    if (mergeBy && !['computer', 'github'].includes(mergeBy)) throw new Error('合并方式只能选这台电脑（computer）或 GitHub（github）');
    const slug = normalizeRepoSlug(repo);
    const known = (this.config.projects ?? []).find(p => p.repo === slug);
    const at = this.codeUrl(slug);
    if (parseStoreUrl(at) && mergeBy === 'github') throw new Error('这个项目没存在 GitHub 上，只能由电脑来合并');
    const out = await prepareProject({
      repo: slug, url: at, sshKeyPath: known?.sshKeyPath ?? null,
      branch: String(branch || known?.branch || 'dev').trim(), taskSource: taskSource || 'markdown-plan', replace: replace === true,
      mergeBy, computer: this.config.pc, prefer: parseStoreUrl(at) ? 'computer' : this.config.setup?.merge ?? 'computer',
    });
    this._rememberMergeFor(slug, { ...out, url: at });
    this._writeAudit({ event: 'project_prepared', repo: slug, branch: out.branch, files: out.files });
    if (known) await this.evaluateRepo(slug).catch(() => {});
    if (this._started) this.mergeDesk.check(slug, { now: true }).catch(() => {});
    return out;
  }

  // A project can live on another computer only and still have its work merged here.
  _rememberMergeFor(repo, { branch, mergeBy, mergeComputer, url = null }) {
    const rest = (this.config.mergeFor ?? []).filter(m => m.repo !== repo);
    const here = mergeBy === 'computer' && mergeComputer === this.config.pc;
    if (!here && rest.length === (this.config.mergeFor ?? []).length) return;
    this.config.mergeFor = here ? [...rest, { repo, branch, ...(url ? { url } : {}) }] : rest;
    this.saveConfig();
  }

  saveTeamTemplate(input) {
    const { template } = this._commitConfig(next => ({ template: applyTeamTemplate(next, input) }));
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return { template, teamTemplates: this.getSanitizedConfig().teamTemplates };
  }

  // Where this computer gets a project from: another address (one of the person's own computers) or null for GitHub.
  async setProjectStore(repo, { url = null, entry = null } = {}) {
    const slug = normalizeRepoSlug(repo);
    if (url && !parseStoreUrl(url)) throw new Error('存放地址不对');
    if (entry) this.codeStore.learn(entry);
    this._commitConfig(next => {
      for (const p of [...(next.projects ?? []), ...(next.mergeFor ?? [])]) {
        if (p.repo !== slug) continue;
        if (url) p.url = url; else delete p.url;
      }
      // Also for a project this computer is given later.
      next.where = { ...next.where, [slug]: url ?? undefined };
    });
    this._evalErrors.delete(slug);
    this.codeStore.sync();
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    this._writeAudit({ event: 'project_store', repo: slug, store: url ? storeName(parseStoreUrl(url).id) : 'GitHub' });
    if (this._started) this.evaluateRepo(slug).catch(() => {});
    return { ok: true };
  }

  // null: it is on GitHub.
  codeUrl(repo) {
    return (this.config.projects ?? []).find(p => p.repo === repo)?.url ?? this.config.where?.[repo] ?? this.codeStore.urlOf(repo);
  }

  async upsertProject(input = {}) {
    input = { ...input, url: this.codeUrl(String(input.repo ?? '').trim()) };
    const knownClis = this.adapters?.size > 0 ? [...this.adapters.keys()] : null;
    const prevMap = new Map((this.config.projects ?? []).map(p => [p.repo, { branch: p.branch ?? 'dev', url: p.url ?? '' }]));
    const { project } = this._commitConfig(next => applyProjectUpsert(next, { ...input, knownClis }));
    const { repo } = project;
    this.codeStore.sync();
    if ((this._started || this.trigger) && (this.config.trigger?.mode ?? 'direct') !== 'bell-sse') {
      this.reloadTrigger();
    }
    this._emit('config_updated', { config: this.getSanitizedConfig() });

    const prev = prevMap.get(repo);
    const sameHealthySource = Boolean(prev && prev.branch === (project.branch ?? 'dev') && prev.url === (project.url ?? '') && !this._evalErrors?.has(repo));
    if (sameHealthySource && input.waitForSync !== true) {
      this.evaluateRepo(repo).catch(() => {});
      return { project, syncError: null };
    }

    let syncError = null;
    try {
      const out = await this.evaluateRepo(repo);
      const hit = out?.decisions?.find(d => d.repo === repo && d.error);
      if (hit) syncError = hit.error;
    } catch (err) {
      syncError = err?.message ?? String(err);
    }
    return { project, syncError };
  }

  removeProject(repoInput, { operator = '', reason = '', source = 'ui' } = {}) {
    const raw = String(repoInput ?? '').trim();
    if (!raw) throw new Error('缺少要移除的仓库名');
    let target = raw;
    try { target = normalizeRepoSlug(raw); } catch { /* allow exact fallback */ }
    const doing = [...this.activeRuns.values()].filter(r => r.repo === target).flatMap(r => (Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task]));
    if (doing.length) throw new Error(`正在做 #${doing.join('、#')}，等做完再移除`);
    if (!Array.isArray(this.config.projects)) this.config.projects = [];
    const roles = this.config.projects.filter(p => p.repo === target).flatMap(p => (p.roles ?? []).map(r => r.id));
    this.config.projects = this.config.projects.filter(p => p.repo !== target && p.repo !== raw);
    this.tasksCache = this.tasksCache.filter(t => t.repo !== target && t.repo !== raw);
    this._evalErrors.delete(target);
    if (!this.config.ui?.peers?.length) delete this.config.mergeFor;
    this.activeClaims = this.activeClaims.filter(c => c.repo !== target && c.repo !== raw);
    this.saveConfig();
    this._writeAudit({
      event: 'project_remove',
      repo: target,
      ...(operator ? { operator: String(operator).trim() } : {}),
      ...(reason ? { reason: String(reason).trim() } : {}),
      source,
    });
    if ((this._started || this.trigger) && (this.config.trigger?.mode ?? 'direct') !== 'bell-sse') {
      this.reloadTrigger();
    }
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    this._emit('tasks', { tasks: this.tasksCache, claims: this.activeClaims, conflicts: this.conflicts });
    return { removed: target, roles };
  }

  // Drops the local copy of a removed project's code. Folders the user chose themselves are never touched.
  cleanProjectFiles(repo, roleIds = []) {
    const dirOf = (r, id) => path.join(this.workspacesDir, `${r.replace(/[^a-zA-Z0-9._-]/g, '_')}-${id}`);
    const inUse = new Set((this.config.projects ?? []).flatMap(p => (p.roles ?? []).map(r => dirOf(p.repo, r.id))));
    const mine = [...roleIds, 'intervene'].map(id => dirOf(repo, id)).filter(d => !inUse.has(d));
    const waitScan = this._scanQuotaWaits();
    if (waitScan.corrupted.length > 0) {
      return { freedMb: 0, note: '有损坏的等待记录，为保护现场暂不清理代码副本' };
    }
    const touchesProtected = mine.some(d => {
      try { return waitScan.protectedRealDirs.has(fs.realpathSync.native(d)); } catch { return waitScan.protectedRealDirs.has(path.resolve(d)); }
    }) || waitScan.waits.some(w => w.repo === repo);
    if (touchesProtected) {
      return { freedMb: 0, note: '还有等待额度恢复的未完成改动，代码副本先留着' };
    }
    if (readJsonSafe(this.queueFile, []).some?.(q => mine.includes(q.workspaceDir))) return { freedMb: 0, note: '还有做完的成果没交上去，代码副本先留着' };
    let bytes = 0;
    for (const d of [path.join(this.mirrorsDir, `${repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.git`), ...mine]) {
      if (!fs.existsSync(d)) continue;
      bytes += dirSizeBytes(d);
      fs.rmSync(d, { recursive: true, force: true });
    }
    return { freedMb: Math.round(bytes / 1048576) };
  }

  // Safely release a task claim, refusing stale SHAs and verifying owner on quota_wait claims.
  // Local quota-wait markers are finished ONLY after conditional remote release succeeds.
  async releaseTaskClaim({ repo, task, expectedSha = null, reconcileLocal = false, operator = '', reason = '', source = 'ui' } = {}) {
    const taskId = Number(task);
    if (!repo || !Number.isInteger(taskId) || taskId <= 0) {
      const err = new Error('缺少有效的 repo 或 task');
      err.statusCode = 400;
      throw err;
    }
    const project = (this.config.projects ?? []).find(p => p.repo === repo);
    const safeName = repo.replace(/[^a-zA-Z0-9._-]/g, '_') + '.git';
    const mirrorPath = path.join(this.mirrorsDir, safeName);
    const waitScan = this._scanQuotaWaits();
    const localWait = waitScan.waits.find(w => w.repo === repo && Number(w.task) === taskId) ?? null;

    if (fs.existsSync(mirrorPath)) {
      const live = await readClaim(mirrorPath, taskId, { sshKeyPath: project?.sshKeyPath });
      if (live.exists) {
        if (live.claim?.status === 'quota_wait') {
          if (!expectedSha || expectedSha !== live.sha) {
            const err = new Error('任务等待记录已变化，请刷新后再放开');
            err.statusCode = 409;
            throw err;
          }
          if (localWait && (live.claim.pc !== this.config.pc || live.claim.role !== localWait.role || live.claim.runId !== localWait.runId)) {
            const err = new Error('远端等待记录不属于当前本机等待任务，已拒绝放开');
            err.statusCode = 409;
            throw err;
          }
          await releaseClaim(mirrorPath, taskId, { sshKeyPath: project?.sshKeyPath, expectedSha: live.sha });
          if (localWait && live.claim.runId === localWait.runId) {
            finishQuotaWait(this.dataDir, localWait);
          }
        } else if (reconcileLocal && localWait && live.claim?.runId !== localWait.runId) {
          finishQuotaWait(this.dataDir, localWait);
        } else {
          const seen = this.activeClaims?.find(c => c.repo === repo && c.task === taskId);
          const targetSha = expectedSha ?? seen?.sha;
          if (!targetSha || targetSha !== live.sha) {
            const err = new Error('任务占用已变化，请刷新后再放开');
            err.statusCode = 409;
            throw err;
          }
          await releaseClaim(mirrorPath, taskId, { sshKeyPath: project?.sshKeyPath, expectedSha: targetSha });
        }
      } else if (reconcileLocal && localWait) {
        finishQuotaWait(this.dataDir, localWait);
      }
    } else if (reconcileLocal && localWait) {
      finishQuotaWait(this.dataDir, localWait);
    }

    this._writeAudit({
      event: 'release_claim',
      repo,
      task: taskId,
      ...(reconcileLocal ? { reconcileLocal: true } : {}),
      ...(operator ? { operator } : {}),
      ...(reason ? { reason } : {}),
      source,
    });
    await this.evaluateRepo(repo);
    return { ok: true };
  }

  // A later validation or disk failure must not activate half of an update.
  _commitConfig(update) {
    const next = structuredClone(this.config);
    const result = update(next);
    if (this.configPath) writeJsonAtomic(this.configPath, next);
    for (const key of Object.keys(this.config)) if (!Object.hasOwn(next, key)) delete this.config[key];
    Object.assign(this.config, next);
    return result;
  }

  updateRelay(input = {}) {
    this._commitConfig(next => applyRelayUpdate(next, input));
    if (this._started || this.trigger) {
      this.reloadTrigger();
    }
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    return this.getSanitizedConfig();
  }

  _resolveCustomAdaptersDir() {
    const rel = this.config.customAdaptersDir || './my-adapters';
    return path.isAbsolute(rel) ? rel : path.resolve(this.baseDir, rel);
  }

  saveWebhookAdapter(...args) { return cliOps.saveWebhookAdapter(this, ...args); }

  async saveCustomAdapter(input = {}) {
    const spec = buildCustomAdapterSpec(input);
    if (!this.config.customAdaptersDir) {
      this.config.customAdaptersDir = './my-adapters';
      this.saveConfig();
    }
    const dir = this._resolveCustomAdaptersDir();
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, `${spec.name}.json`), spec);
    clearSmokeRecord(this.dataDir, spec.name);
    const report = await this.refreshDoctor();
    return { adapter: spec, doctor: report };
  }

  async removeCustomAdapter(name) {
    const cleanName = String(name ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
      throw new Error('非法的 CLI 标识名');
    }
    const file = path.join(this._resolveCustomAdaptersDir(), `${cleanName}.json`);
    // A web address and its key are useless without the entry, so they go with it.
    if (readJsonSafe(file, {})?.protocol === 'webhook') deleteCliEnvEntry(this.dataDir, cleanName);
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    clearSmokeRecord(this.dataDir, cleanName);
    const report = await this.refreshDoctor();
    return { removed: cleanName, doctor: report };
  }

  async setCliDisabled(name, disabled, { operator = '', reason = '', source = 'ui' } = {}) {
    const cleanName = String(name ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
      throw new Error('非法的 CLI 标识名');
    }
    const set = new Set(this.config.disabledClis ?? []);
    if (disabled) set.add(cleanName);
    else set.delete(cleanName);
    this.config.disabledClis = [...set].sort();
    this.saveConfig();
    this._writeAudit({
      event: disabled ? 'cli_disable' : 'cli_enable',
      cli: cleanName,
      disabled: Boolean(disabled),
      ...(operator ? { operator: String(operator).trim() } : {}),
      ...(reason ? { reason: String(reason).trim() } : {}),
      source,
    });
    this._emit('config_updated', { config: this.getSanitizedConfig() });
    const report = await this.refreshDoctor();
    return { disabledClis: this.config.disabledClis, doctor: report };
  }

  async interveneTask({
    repo,
    taskId,
    roleId = '',
    cli = '',
    model = '',
    effort = '',
    instruction = '',
    forceRelease = false,
    dryRun = false,
    operator = '',
    reason = '',
    source = 'api',
  } = {}) {
    const cleanOperator = String(operator ?? '').trim();
    const cleanReason = String(reason ?? '').trim();
    const cleanRepo = String(repo ?? '').trim();
    const numId = Number(taskId);
    if (!cleanRepo || !Number.isInteger(numId) || numId <= 0) {
      throw new Error('请提供有效的 repo 和数字 task ID');
    }
    const project = (this.config.projects ?? []).find(p => p.repo === cleanRepo);
    if (!project) {
      throw new Error(`本机未接入项目：${cleanRepo}`);
    }
    const inspected = await this.inspectRepo(project);
    const task = (inspected.parsed?.tasks ?? []).find(t => Number(t.id) === numId);
    if (!task) {
      throw new Error(`在 ${cleanRepo} 的任务列表中未找到任务 #${numId}`);
    }

    const cleanRoleId = String(roleId ?? '').trim();
    const baseRole = (cleanRoleId && (project.roles ?? []).find(r => r.id === cleanRoleId))
      ?? (project.roles ?? [])[0]
      ?? { id: cleanRoleId || 'intervene', cli: String(cli ?? '').trim() };
    const effectiveRole = {
      ...baseRole,
      ...(cleanRoleId ? { id: cleanRoleId } : {}),
      ...(cli && String(cli).trim() ? { cli: String(cli).trim() } : {}),
      ...(model && String(model).trim() ? { model: String(model).trim() } : {}),
      ...(effort ? { effort: normalizeEffort(effort, { strict: true }) } : {}),
    };
    if (effectiveRole.cli !== baseRole.cli) {
      delete effectiveRole.accountId;
      delete effectiveRole.cliHome;
      if (!String(model ?? '').trim()) delete effectiveRole.model;
      if (!effort) delete effectiveRole.effort;
    }
    if (!effectiveRole.cli) {
      throw new Error('请选择用于介入执行的 CLI 工具');
    }
    assertCliEnabled(this.config, effectiveRole.cli, '执行任务介入');

    if (this.adapters.size === 0) await this.refreshDoctor();
    const adapter = this.adapters.get(effectiveRole.cli);
    if (!adapter) {
      throw new Error(`未找到 CLI 适配器：${effectiveRole.cli}`);
    }
    const detected = adapter.detect();
    if (!detected?.installed || !detected.bin) {
      throw new Error(`${adapter.displayName || effectiveRole.cli} 尚未安装或不可用`);
    }

    const demand = mergeResourceDemands(
      effectiveRole.slots,
      effectiveRole.heavy ? { heavy: Math.max(1, Number(effectiveRole.slots?.heavy ?? 1)) } : null,
      task.slots
    );
    if (!this._canFitSlots(demand)) {
      this._writeAudit({ event: 'intervene', outcome: 'slots_full', repo: project.repo, task: task.id, role: effectiveRole.id, cli: adapter.name, source });
      const err = new Error('这台电脑手上的任务已经满了，等做完一个再来');
      err.statusCode = 409;
      throw err;
    }

    if (!this._hasCapabilities(effectiveRole, task)) {
      const capCheck = hasRequiredCapabilities([...(effectiveRole.needs ?? []), ...(task.needs ?? [])], this._availableCapabilities());
      const missing = capCheck.missing;
      this._writeAudit({ event: 'intervene', outcome: 'missing_capabilities', repo: project.repo, task: task.id, role: effectiveRole.id, cli: adapter.name, missing, source });
      const err = new Error(`本机缺少该角色或任务所需能力：${missing.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }

    if (this._roleBusy(project.repo, effectiveRole.id)) {
      const err = new Error(`${effectiveRole.id} 正在做别的任务，等它交完再来，或换一个岗位`);
      err.statusCode = 409;
      throw err;
    }

    if (this._isProtectedRoleOrWorkspace(project, effectiveRole)) {
      const err = new Error(`${effectiveRole.id} 的工作区有等待额度恢复的未完成改动，不能直接覆盖，请先处理等待记录`);
      err.statusCode = 409;
      throw err;
    }

    const maxConc = Number(adapter.maxConcurrent);
    if (Number.isInteger(maxConc) && maxConc > 0) {
      const cliInUse = [...this.activeRuns.values()].filter(r => r?.cli === adapter.name).length;
      if (cliInUse >= maxConc) {
        this._writeAudit({ event: 'intervene', outcome: 'cli_busy', repo: project.repo, task: task.id, role: effectiveRole.id, cli: adapter.name, maxConcurrent: maxConc, source });
        const err = new Error(`${adapter.displayName || adapter.name} 同时只能开 ${maxConc} 个，等它做完，或换一个 AI 工具`);
        err.statusCode = 409;
        throw err;
      }
    }

    const cleanInstruction = String(instruction ?? '').trim();
    const existingClaim = (inspected.claims ?? []).find(c => Number(c.task) === task.id) ?? null;
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        repo: project.repo,
        task: task.id,
        title: task.title,
        role: effectiveRole.id,
        cli: adapter.name,
        model: effectiveRole.model ?? 'default',
        instruction: cleanInstruction,
        canFitSlots: true,
        hasCapabilities: true,
        existingClaim,
      };
    }

    const runId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    const minEpoch = forceRelease && existingClaim ? Number(existingClaim.epoch ?? 0) + 1 : 1;
    if (forceRelease && existingClaim) {
      if (!existingClaim.sha) throw new Error('还没确认谁在执行，请刷新再试');
      await releaseClaim(inspected.mirrorPath, task.id, { sshKeyPath: project.sshKeyPath, expectedSha: existingClaim.sha });
      this._writeAudit({
        event: 'intervene_force_release',
        repo: project.repo,
        task: task.id,
        previousHolder: existingClaim?.pc ?? null,
        previousRole: existingClaim?.role ?? null,
        previousEpoch: existingClaim?.epoch ?? null,
        ...(cleanOperator ? { operator: cleanOperator } : {}),
        ...(cleanReason ? { reason: cleanReason } : {}),
        source,
      });
    }

    const claimRes = await tryClaim(inspected.mirrorPath, task.id, {
      role: effectiveRole.id,
      pc: this.config.pc,
      runId,
      leaseMinutes: this.config.leaseMinutes ?? 20,
      sshKeyPath: project.sshKeyPath,
      minEpoch,
    });
    if (!claimRes.acquired) {
      this._writeAudit({
        event: 'intervene',
        outcome: 'claim_rejected',
        reason: claimRes.reason,
        holder: claimRes.claim?.pc ?? null,
        repo: project.repo,
        task: task.id,
        role: effectiveRole.id,
        cli: adapter.name,
        ...(cleanOperator ? { operator: cleanOperator } : {}),
        source,
      });
      const detail = claimRes.reason === 'active_lease'
        ? `#${task.id} 正由 ${claimRes.claim?.role || '别的岗位'}@${claimRes.claim?.pc || '别的电脑'} 在做；要马上换人，请勾选“有电脑正在做也马上换人”`
        : claimRes.reason === 'waiting_merge' ? `#${task.id} 已经做完交上来了，正等着合并；真要重做，请勾选“有电脑正在做也马上换人”`
        : `任务 #${task.id} 抢锁冲突（${claimRes.reason}），请稍后重试`;
      const err = new Error(detail);
      err.statusCode = 409;
      throw err;
    }

    this._writeAudit({
      event: 'intervene',
      outcome: 'dispatched',
      runId,
      epoch: claimRes.epoch,
      repo: project.repo,
      task: task.id,
      role: effectiveRole.id,
      cli: adapter.name,
      forceRelease: Boolean(forceRelease),
      ...(cleanOperator ? { operator: cleanOperator } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
      source,
    });
    this.activeRuns.set(runId, {
      runId,
      pending: true,
      repo: project.repo,
      task: task.id,
      epoch: claimRes.epoch,
      role: effectiveRole.id,
      cli: adapter.name,
      slots: demand,
      startedAt: formatUtcIso(),
      kill: null,
    });
    this._executeTask(
      project,
      effectiveRole,
      {
        ...task,
        ...(model && String(model).trim() ? { model: String(model).trim(), modelCli: adapter.name }
          : effectiveRole.cli !== baseRole.cli && !task.modelCli ? { model: undefined, effort: undefined } : {}),
        ...(effort ? { effort: effectiveRole.effort } : {}),
      },
      inspected.mirrorPath,
      inspected.source,
      { adapter, bin: detected.bin },
      { intervention: cleanInstruction, preAcquiredClaim: claimRes, runId }
    ).catch(err => this._onDispatchError(project.repo, task.id, runId, err));

    return {
      ok: true,
      dispatched: true,
      runId,
      epoch: claimRes.epoch,
      repo: project.repo,
      task: task.id,
      title: task.title,
      role: effectiveRole.id,
      cli: adapter.name,
      model: effectiveRole.model ?? 'default',
    };
  }

  getEnvironmentStatus() { return cliOps.getEnvironmentStatus(this); }
  startEnvInstall(...args) { return cliOps.startEnvInstall(this, ...args); }
  getPlugins() { return cliOps.getPlugins(this); }
  setPluginOptions(...args) { return cliOps.setPluginOptions(this, ...args); }
  applyPlugin(...args) { return cliOps.applyPlugin(this, ...args); }
  importPlugin(...args) { return cliOps.importPlugin(this, ...args); }
  removePlugin(...args) { return cliOps.removePlugin(this, ...args); }
  setExtension(...args) { return cliOps.setExtension(this, ...args); }
  startCliInstall(...args) { return cliOps.startCliInstall(this, ...args); }
  startSelfCheck(...args) { return cliOps.startSelfCheck(this, ...args); }
  _drainSelfCheck(...args) { return cliOps.drainSelfCheck(this, ...args); }

  getProblemContext({ status = {}, version = '', runId = '' } = {}) {
    return problemContext({ doctor: this.doctorReport, status, version, dataDir: this.dataDir, runtimeDir: this.runtimeDir, runId: String(runId) });
  }

  // Starts at most one diagnosis at a time. `none` tells the asking computer to try another one.
  startDiagnosis(problem = {}, { diagnose = runDiagnosis } = {}) {
    if (this._diagnosis?.state === 'running') return { none: true, reason: '正在查另一个问题' };
    const names = pickDiagnosers({
      doctor: this.doctorReport, selfChecks: loadSelfChecks(this.dataDir),
      busy: [...this.activeRuns.values()].map(r => r.cli), exclude: String(problem.cli ?? ''), untested: problem.untested === true,
    }).filter(n => !(problem.tried ?? []).includes(`${this.config.pc}:${n}`));
    if (!names.length) return { none: true, reason: '没有能用的 AI' };
    const [cli] = names;
    const job = { id: crypto.randomBytes(6).toString('hex'), cli, pc: this.config.pc, state: 'running' };
    this._diagnosis = job;
    this._writeAudit({ event: 'diagnose', cli, error: String(problem.error ?? '').slice(0, 200) });
    job.done = (async () => {
      try {
        const account = this.accountManager.resolveAccount(cli, {});
        job.result = await diagnose(cli, problem, this.config, {
          baseDir: this.baseDir, dataDir: this.dataDir, accountId: account.id, cliHome: account.cliHome, accountsRoot: account.accountsRoot,
        });
        job.state = 'done';
      } catch (err) {
        job.error = err?.message ?? '没查成';
        job.state = 'failed';
      }
    })();
    return this.getDiagnosis(job.id);
  }

  getDiagnosis(id) {
    const job = this._diagnosis;
    if (!job || job.id !== id) return null;
    const { done: _done, ...view } = job;
    return view;
  }

  smokeTestCli(...args) { return cliOps.testCli(this, ...args); }
  prepareCli(...args) { return cliOps.prepareCli(this, ...args); }
  startCliLogin(...args) { return cliOps.login(this, ...args); }
  getCliLoginStatus() { return cliOps.loginStatus(this); }
  cancelCliLogin() { return cliOps.cancelLogin(); }
  saveCliEnv(...args) { return cliOps.storeCliEnv(this, ...args); }

  async start() {
    this._started = true;
    await this.refreshDoctor();
    this.trigger = this._buildTrigger();
    this.trigger.start();
    this._startLookout();
    this.signinService.start();
    this.mergeDesk.start();
    this.codeStore.start();
    const docTimer = setInterval(() => this.refreshDoctor().catch(() => {}), 60 * 60_000);
    docTimer.unref?.();
    this._docTimer = docTimer;
    // Periodic unattended disk & log maintenance (every 12h + 30s post-boot).
    const doMaint = () => {
      const waitScan = this._scanQuotaWaits();
      const activeRunIds = new Set([...this.activeRuns.keys(), ...waitScan.protectedRunIds]);
      const runningWorkspaceNames = new Set(waitScan.protectedWorkspaceNames);
      for (const r of this.activeRuns.values()) {
        if (r?.repo && r?.role) {
          runningWorkspaceNames.add(`${String(r.repo).replace(/[^a-zA-Z0-9._-]/g, '_')}-${r.role}`);
        }
      }
      for (const q of readJsonSafe(this.queueFile, []) ?? []) {
        if (q?.workspaceDir) runningWorkspaceNames.add(path.basename(String(q.workspaceDir)));
      }
      runMaintenance({
        dataDir: this.dataDir,
        activeRunIds,
        activeWorkspaceNames: waitScan.corrupted.length > 0 ? null : expectedWorkspaceNames(this.config),
        runningWorkspaceNames,
      }).catch(() => {});
    };
    this._maintTimer = setInterval(doMaint, 12 * 60 * 60_000);
    this._maintTimer.unref?.();
    this._maintBootTimer = setTimeout(() => { if (this._started) doMaint(); }, 30_000);
    this._maintBootTimer.unref?.();
    // Non-blocking initial sync so the Control UI board populates immediately after startup/restart.
    setTimeout(() => {
      if (this._started && (this.config.projects ?? []).length > 0) {
        this.evaluateRepo(null).catch(() => {});
      }
    }, 1500).unref?.();
    setTimeout(() => { if (this._started) this.refreshQuotas().catch(() => {}); }, 8000).unref?.();
    setTimeout(() => { if (this._started) this.refreshCliInfo().catch(() => {}); }, 20_000).unref?.();
    this._scheduleNextQuotaWait();
    // Keep live quotas and expired reset windows fresh every 5 minutes (model info still self-gates to 24h).
    this._quotaTimer = setInterval(() => {
      this.refreshQuotas().catch(() => {}).then(() => this.refreshCliInfo()).catch(() => {});
    }, 5 * 60_000);
    this._quotaTimer.unref?.();
  }

  stop() {
    this._started = false;
    clearInterval(this._docTimer);
    clearInterval(this._maintTimer);
    clearInterval(this._quotaTimer);
    clearTimeout(this._maintBootTimer);
    clearTimeout(this._quotaWaitTimer);
    this._quotaWaitTimer = null;
    this.signinService?.stop();
    this.mergeDesk.stop();
    this.codeStore.stop();
    this.trigger?.stop();
    this.lookout?.stop();
    for (const run of this.activeRuns.values()) run.kill?.();
  }
}
