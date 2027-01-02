// Zero-dependency local/Tailscale Control UI HTTP + SSE server.
// Default bind: 127.0.0.1:4310 (NEVER expose write-capable UI to the public internet).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAgentIntegrations } from '../lib/agent-setup.mjs';
import { normalizeRepoSlug, resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { githubDetourEnv, releaseClaim } from '../lib/git-engine.mjs';
import { getGithubStatus, createGithubRepo, listGithubRepos, loginWithToken, logoutGithub, resolveActiveGithubToken, startGhDeviceLogin } from '../lib/github-auth.mjs';
import { expectedWorkspaceNames, runMaintenance } from '../lib/maintenance.mjs';
import { scrubKeys } from '../lib/feedback.mjs';
import { scanProtectedQuotaWaits } from '../lib/quota-dispatch.mjs';
import { getAutoStartStatus, installAutoStart, uninstallAutoStart } from '../lib/platform.mjs';
import { listRolePresets } from '../lib/roles.mjs';
import { readJsonSafe } from '../lib/state.mjs';
import { dispatchPlanTask, reviewPlanTask, reviewPlanTasksBatch } from '../lib/tasks-cli.mjs';
import { decryptTunnelPayload, encryptTunnelPayload } from '../lib/tunnel-crypto.mjs';
import { applyUpgrade, checkForUpdate, getRepoVersion } from '../lib/upgrade.mjs';
import { countTasks } from '../lib/scheduler.mjs';
import { isForeignPage, isLocalRequest } from './request-guard.mjs';
import { extensionFile } from '../lib/extensions.mjs';
import { langOf } from '../lib/lang.mjs';
import { handleSigninRoutes, signinInstalled } from '../lib/signin.mjs';
import { handleGithubRoutes } from './github-routes.mjs';
import { handleToolRoutes } from './tools-routes.mjs';
import { handleTaskRoutes } from './tasks-routes.mjs';
import { handlePeerRoutes, nudgePeers, rereadOnTaskChange } from './peers-routes.mjs';
import { handleProjectRoutes } from './projects-routes.mjs';
import { handleStoreRoutes } from './store-routes.mjs';
import { handleAccountRoutes } from './accounts-routes.mjs';
import { handleAdviceRoutes, startAdviceLoop } from './advice-routes.mjs';
import { handleGoalRoutes } from './goal-routes.mjs';
import { handleInsightRoutes, invalidateStatsCache } from './insight-routes.mjs';
import { handleFeedbackRoutes } from './feedback-routes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_INDEX = path.join(HERE, 'web', 'index.html');
const WEB_STYLE = path.join(HERE, 'web', 'style.css');
const WEB_APP_JS = path.join(HERE, 'web', 'app.js');
const WEB_PLUGINS_JS = path.join(HERE, 'web', 'plugins-view.js');
const WEB_QUOTA_JS = path.join(HERE, 'web', 'quota-view.js');
const WEB_VIEWS = Object.fromEntries([
  'i18n-en.js', 'i18n-en-text.js', 'i18n.js', 'cli-view.js', 'model-view.js', 'team-view.js', 'changes-view.js', 'goal-view.js', 'bot-view.js', 'deps-view.js', 'stats-view.js', 'memory-view.js',
  'console-state.js', 'board-view.js', 'task-view.js', 'project-view.js', 'peers-view.js',
  'transfer-view.js', 'audit-view.js', 'account-settings.js', 'fleet-sync.js',
].map(f => [`/${f}`, path.join(HERE, 'web', f)]));
const WEB_PLAIN_JS = path.join(HERE, 'web', 'plain.js');
const WEB_ACCOUNT_JS = path.join(HERE, 'web', 'account-view.js');
const WEB_SIGNIN_JS = (signinInstalled ? [extensionFile('signin', 'i18n-en.js'), extensionFile('signin', 'view.js')] : [path.join(HERE, 'web', 'signin-none.js')]).filter(Boolean);
// Kept from the start: once the extension is removed, this process still runs the old one until it is restarted.
const signinJs = WEB_SIGNIN_JS.map(f => fs.readFileSync(f, 'utf8')).join('\n');
const WEB_FEEDBACK_JS = path.join(HERE, 'web', 'feedback.js');
const WEB_GUIDE = path.join(HERE, 'web', 'guide.html');
const WEB_GUIDE_JS = path.join(HERE, 'web', 'guide.js');

function timingSafeMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readRawBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8').on('data', d => {
      raw += d;
      if (raw.length > 256 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

export function summarizeAuditEntries(entries = []) {
  const counts = {};
  const summarized = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const event = String(e.event ?? 'unknown');
    counts[event] = (counts[event] || 0) + 1;
    const row = { ts: e.ts ?? '', event };
    for (const k of ['repo', 'task', 'role', 'cli', 'result', 'verdict', 'outcome']) {
      if (e[k] !== undefined && e[k] !== null && e[k] !== '') row[k] = e[k];
    }
    if (e.error !== undefined && e.error !== null && String(e.error).trim() !== '') {
      row.error = scrubKeys(String(e.error)).slice(0, 200);
    }
    summarized.push(row);
  }
  return { count: summarized.length, counts, entries: summarized };
}

export function createUiServer({
  runner,
  port = 4310,
  host = '127.0.0.1',
  configPath = null,
  repoRoot = null,
  entryScript = null,
  onRestart = null,
  autoStartApi = null,
  githubApi = null,
  dispatchTaskFn = dispatchPlanTask,
  reviewTaskFn = reviewPlanTask,
  reviewTasksBatchFn = reviewPlanTasksBatch,
  verifyRepoFn = null, // ({ repo, branch }) => reason it cannot be used, or ''
  setupAgentFn = setupAgentIntegrations,
  requireAuthForAll = false,
} = {}) {
  const working = new Set();
  const inFlight = new Set();
  let stopAdvice;
  if (runner) runner.nudgePeersFn = (repo, { direct = true } = {}) => nudgePeers(runner, repo, { direct }).catch(() => {});
  // Files can be newer than the running program: an update whose restart never arrived.
  if (runner && repoRoot) {
    const started = getRepoVersion(repoRoot).sha;
    let seen = { at: Date.now(), sha: started };
    runner.newerInstalledFn = () => {
      if (Date.now() - seen.at > 30_000) seen = { at: Date.now(), sha: getRepoVersion(repoRoot).sha };
      return Boolean(started && seen.sha && seen.sha !== started);
    };
  }
  const resolvedEntry = entryScript ?? (repoRoot ? path.join(repoRoot, 'bin', 'agent-fleet.mjs') : null);
  const autoStart = autoStartApi ?? {
    getStatus: getAutoStartStatus,
    install: installAutoStart,
    uninstall: uninstallAutoStart,
  };
  const dataDir = runner?.dataDir ?? path.join(os.homedir(), '.agent-fleet-data');
  const github = githubApi ?? {
    getStatus: opts => getGithubStatus({ dataDir, force: Boolean(opts?.force) }),
    startDeviceLogin: async opts => startGhDeviceLogin({ ...opts, env: await githubDetourEnv() }),
    loginWithToken: token => loginWithToken(token, { dataDir }),
    logout: () => logoutGithub({ dataDir }),
    listRepos: () => listGithubRepos({ dataDir }),
    createRepo: name => createGithubRepo(name, { dataDir }),
    resolveToken: () => resolveActiveGithubToken({ dataDir }),
  };
  const serverStartedAt = Date.now();
  const sseClients = new Set();
  const ghState = { loggedIn: null, username: null };

  const broadcast = evt => {
    const frame = `event: update\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) res.write(frame);
    }
  };

  if (runner) {
    const orig = runner.onEvent;
    runner.onEvent = evt => {
      orig?.(evt);
      if (evt.type === 'tasks' || evt.type === 'run_end' || evt.type === 'accounts_updated') {
        invalidateStatsCache(runner);
      }
      broadcast(evt);
      if (evt.type === 'tasks' && sseClients.size) rereadOnTaskChange(runner, broadcast);
    };
  }

  const buildStatusPayload = () => {
    const snap = runner?.getSnapshot?.() ?? {
      pc: 'local',
      paused: false,
      triggerMode: 'direct',
      triggerState: 'IDLE',
      activeRuns: [],
      activeClaims: [],
      conflicts: [],
      tasks: [],
      doctor: null,
      signin: null,
    };
    const signinSummary = runner?.getSigninSummary?.() ?? snap.signin ?? null;
    const signinAlerts = runner?.getSigninStatus?.()?.alerts ?? [];
    return {
      pc: snap.pc,
      nodeRole: snap.nodeRole ?? 'standalone',
      paused: snap.paused,
      triggerMode: snap.triggerMode,
      triggerState: snap.triggerState,
      relayBaseUrl: snap.relayBaseUrl ?? '',
      capabilities: snap.capabilities ?? runner?.config?.capabilities ?? ['code'],
      slots: snap.slots ?? runner?.config?.slots ?? { total: 2 },
      projects: snap.projects ?? [],
      activeRuns: snap.activeRuns,
      activeClaims: snap.activeClaims,
      quotaWaits: snap.quotaWaits ?? [],
      recentEvents: snap.recentEvents ?? [],
      memory: snap.memory ?? {},
      conflicts: snap.conflicts,
      alerts: [...(snap.alerts ?? []), ...(snap.doctor?.alerts ?? []), ...signinAlerts],
      signin: signinSummary,
      accounts: runner?.getAccountsSummary?.() ?? snap.accounts ?? null,
      counts: countTasks(snap.tasks, snap.activeRuns),
      updatedAt: new Date().toISOString(),
    };
  };

  const buildTasksPayload = () => {
    const snap = runner?.getSnapshot?.() ?? { tasks: [] };
    return { tasks: snap.tasks };
  };

  const buildConfigPayload = () => {
    const cfg = runner?.getSanitizedConfig?.() ?? {
      pc: 'local',
      configPath: configPath ?? null,
      trigger: { mode: 'direct', baseUrl: '', hasToken: false, pollIntervalMs: 60_000 },
      projects: [],
      capabilities: ['code'],
      slots: { total: 2 },
    };
    return {
      ...cfg,
      version: repoRoot ? getRepoVersion(repoRoot) : { isGit: false, branch: null, sha: null },
      autoStart: autoStart.getStatus(),
      canRestart: Boolean(onRestart),
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname;
      const isTunnel = req.headers['x-af-tunnel'] === '1';
      const loopback = isLocalRequest(req) && !requireAuthForAll && !isTunnel;
      // Other sites must not put the console in a frame and have the person click through it.
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Git asking for a project that is kept on one of the person's computers. It has a key of its own.
      if (route.startsWith('/git/') && runner?.codeStore) return await runner.codeStore.handle(req, res, url);

      // Non-loopback requests must present Bearer accessToken (except minimal /healthz).
      if (!loopback) {
        if (route === '/healthz' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, startedAt: serverStartedAt });
        }
        const authHdr = String(req.headers.authorization ?? '');
        const token = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
        const expected = runner?.config?.ui?.accessToken ?? '';
        if (!expected || !timingSafeMatch(token, expected)) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid or missing access token' });
        }
      } else if (route.startsWith('/api/') && isForeignPage(req)) {
        return sendJson(res, 403, { error: '这个请求来自别的网页，已拦下。请在控制台页面里操作' });
      }

      if (route === '/' && req.method === 'GET') {
        const html = fs.readFileSync(WEB_INDEX, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }

      if (route === '/style.css' && req.method === 'GET') {
        const css = fs.readFileSync(WEB_STYLE, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(css);
      }

      if (route === '/app.js' && req.method === 'GET') {
        const js = fs.readFileSync(WEB_APP_JS, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      if (route === '/feedback.js' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(WEB_FEEDBACK_JS, 'utf8'));
      }

      if (route === '/plain.js' && req.method === 'GET') {
        const js = fs.readFileSync(WEB_PLAIN_JS, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      if (route === '/account-view.js' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(WEB_ACCOUNT_JS, 'utf8'));
      }

      if (route === '/signin-view.js' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(signinJs);
      }

      if (route === '/plugins-view.js' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(WEB_PLUGINS_JS, 'utf8'));
      }

      if (Object.hasOwn(WEB_VIEWS, route) && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        const start = route === '/i18n-en.js' ? `window.FleetLang = '${langOf(runner?.config)}';\n` : '';
        return res.end(start + fs.readFileSync(WEB_VIEWS[route], 'utf8'));
      }

      if (route === '/quota-view.js' && req.method === 'GET') {
        const js = fs.readFileSync(WEB_QUOTA_JS, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      if (route === '/guide' && req.method === 'GET') {
        const html = fs.readFileSync(WEB_GUIDE, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }

      if (route === '/guide.js' && req.method === 'GET') {
        const js = fs.readFileSync(WEB_GUIDE_JS, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      if (route === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, pc: runner?.config?.pc ?? 'local', startedAt: serverStartedAt });
      }

      if (await handleStoreRoutes(req, res, url, route, { loopback, runner, port: server.address()?.port ?? port, sendJson, readJsonBody })) return;

      if (await handleProjectRoutes(req, res, url, route, { loopback, runner, port: server.address()?.port ?? port, sendJson, readJsonBody, verifyRepoFn })) return;

      if (await handleFeedbackRoutes(req, res, url, route, {
        loopback, inFlight, runner, port: server.address()?.port ?? port, sendJson, readJsonBody,
        getStatus: () => ({ status: buildStatusPayload(), version: repoRoot ? getRepoVersion(repoRoot).sha ?? '' : '' }),
      })) return;

      if (await handleAdviceRoutes(req, res, url, route, { loopback, working, runner, port: server.address()?.port ?? port, sendJson, readJsonBody })) return;

      if (await handleGoalRoutes(req, res, url, route, { loopback, runner, port: server.address()?.port ?? port, sendJson, readJsonBody })) return;

      if (await handleInsightRoutes(req, res, url, route, { loopback, runner, port: server.address()?.port ?? port, sendJson, readJsonBody, broadcast })) return;

      if (await handlePeerRoutes(req, res, url, route, {
        loopback,
        runner,
        port: server.address()?.port ?? port,
        repoRoot,
        github,
        sendJson,
        readJsonBody,
        readRawBody,
        broadcast,
      })) {
        return;
      }

      const isWorkerNode = resolveEffectiveNodeRole(runner?.config ?? {}) === 'worker';
      if (route === '/metrics' && req.method === 'GET') {
        const snap = runner?.getSnapshot?.() ?? { activeRuns: [], tasks: [], conflicts: [] };
        if (url.searchParams.get('format') === 'json') return sendJson(res, 200, snap);
        const lines = [
          `agent_fleet_paused ${snap.paused ? 1 : 0}`,
          `agent_fleet_active_runs ${snap.activeRuns?.length ?? 0}`,
          `agent_fleet_active_claims ${snap.activeClaims?.length ?? 0}`,
          `agent_fleet_conflicts ${snap.conflicts?.length ?? 0}`,
          `agent_fleet_tasks_total ${snap.tasks?.length ?? 0}`,
        ];
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        return res.end(lines.join('\n') + '\n');
      }

      if (route === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, buildStatusPayload());
      }

      if (route === '/api/config' && req.method === 'GET') {
        return sendJson(res, 200, buildConfigPayload());
      }

      if (route === '/api/node-snapshot' && req.method === 'GET') {
        const signinFull = runner?.getSigninStatus?.() ?? null;
        return sendJson(res, 200, {
          status: buildStatusPayload(),
          tasks: buildTasksPayload().tasks,
          config: buildConfigPayload(),
          doctor: runner?.doctorReport ?? { ok: true, clis: [], alerts: [] },
          signin: signinFull,
          accounts: runner?.getAccountsSummary?.() ?? null,
        });
      }

      if (await handleAccountRoutes(req, res, url, route, { runner, loopback, sendJson, readJsonBody })) return;

      if (await handleSigninRoutes(req, res, url, route, { runner, loopback, sendJson, readJsonBody })) return;

      if (await handleGithubRoutes(req, res, url, route, { loopback, github, ghState, broadcast, dataDir, sendJson, readJsonBody })) return;

      if (route === '/api/config/project' && req.method === 'POST') {
        if (!runner?.upsertProject) return sendJson(res, 400, { error: '当前模式不支持修改项目配置' });
        const body = await readJsonBody(req);
        // Writing to the project on GitHub is asked for on the computer the person sits at, which can do it for the others.
        if (body?.prepare === true && !loopback) return sendJson(res, 403, { error: '请到主电脑上操作' });
        try {
          const known = (runner.config?.projects ?? []).some(p => p.repo === String(body?.repo ?? '').trim());
          const prepared = body?.prepare === true && runner.prepareProject ? await runner.prepareProject(body) : null;
          if (!known && !prepared && verifyRepoFn && !runner.codeUrl?.(String(body?.repo ?? '').trim())) {
            const reason = await verifyRepoFn({ repo: normalizeRepoSlug(body?.repo), branch: String(body?.branch ?? '').trim() || 'dev' });
            if (reason) return sendJson(res, 400, { error: reason });
          }
          const out = await runner.upsertProject(body);
          return sendJson(res, 200, { ok: true, ...out, ...(prepared ? { prepared } : {}) });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '保存项目失败', ...(err?.code === 'files_differ' ? { code: err.code } : {}) });
        }
      }

      if (route === '/api/config/project/prepare' && req.method === 'POST') {
        if (!loopback) return sendJson(res, 403, { error: '请到主电脑上操作' });
        if (!runner?.prepareProject) return sendJson(res, 400, { error: '当前模式不支持准备项目' });
        try {
          return sendJson(res, 200, { ok: true, ...await runner.prepareProject(await readJsonBody(req)) });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '没准备好', ...(err?.code === 'files_differ' ? { code: err.code } : {}) });
        }
      }

      if (route === '/api/config/team-template' && req.method === 'POST') {
        if (!loopback) return sendJson(res, 403, { error: '请到主电脑上操作' });
        if (!runner?.saveTeamTemplate) return sendJson(res, 400, { error: '当前模式不支持修改模板' });
        try {
          return sendJson(res, 200, { ok: true, ...runner.saveTeamTemplate(await readJsonBody(req)) });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '没保存成功' });
        }
      }

      if (route === '/api/roles' && req.method === 'GET') {
        const cfg = runner?.config ?? {};
        return sendJson(res, 200, {
          ok: true,
          nodeRole: String(cfg.nodeRole ?? 'auto'),
          effectiveNodeRole: resolveEffectiveNodeRole(cfg),
          disabledClis: Array.isArray(cfg.disabledClis) ? cfg.disabledClis : [],
          presets: listRolePresets(cfg.rolePresets),
          projects: (cfg.projects ?? []).map(p => ({
            repo: p.repo,
            displayName: p.displayName ?? '',
            branch: p.branch ?? 'dev',
            roles: p.roles ?? [],
          })),
        });
      }

      if (route === '/api/roles/presets' && req.method === 'POST') {
        if (!loopback) return sendJson(res, 403, { error: '仅允许在本机浏览器或本机 MCP 修改角色预设' });
        if (isWorkerNode) return sendJson(res, 403, { error: '这台是干活的电脑，请到主电脑上操作' });
        if (!runner?.upsertRolePreset) return sendJson(res, 400, { error: '当前模式不支持修改角色预设' });
        const body = await readJsonBody(req);
        try {
          const out = runner.upsertRolePreset(body, {
            operator: body?.operator ?? body?.dispatchedBy ?? '',
            reason: body?.reason ?? '',
            source: String(req.headers['x-af-source'] || 'ui'),
          });
          return sendJson(res, 200, { ok: true, ...out });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '保存角色预设失败' });
        }
      }

      if (route === '/api/roles/node-role' && req.method === 'POST') {
        if (!loopback) return sendJson(res, 403, { error: '只能在这台电脑上修改' });
        if (!runner?.setNodeRole) return sendJson(res, 400, { error: '现在不能修改' });
        const body = await readJsonBody(req);
        try {
          const out = runner.setNodeRole(body?.nodeRole, {
            operator: body?.operator ?? body?.dispatchedBy ?? '',
            reason: body?.reason ?? '',
            source: String(req.headers['x-af-source'] || 'ui'),
          });
          return sendJson(res, 200, { ok: true, ...out });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '没改成功' });
        }
      }

      if (route === '/api/config/project' && req.method === 'DELETE') {
        if (!runner?.removeProject) return sendJson(res, 400, { error: '当前模式不支持移除项目' });
        let repo = url.searchParams.get('repo') ?? '';
        let operator = '';
        let reason = '';
        if (!repo) {
          const body = await readJsonBody(req);
          repo = body?.repo ?? '';
          operator = String(body?.operator ?? body?.dispatchedBy ?? '').trim();
          reason = String(body?.reason ?? '').trim();
        }
        try {
          const out = runner.removeProject(repo, {
            operator,
            reason,
            source: String(req.headers['x-af-source'] || 'ui'),
          });
          const cleaned = url.searchParams.get('clean') === '1' ? runner.cleanProjectFiles?.(out.removed, out.roles) : null;
          return sendJson(res, 200, { ok: true, ...out, ...cleaned });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '移除项目失败' });
        }
      }

      if (route === '/api/config/relay' && req.method === 'POST') {
        if (!runner?.updateRelay) return sendJson(res, 400, { error: '现在不能修改' });
        const body = await readJsonBody(req);
        try {
          const cfg = runner.updateRelay(body);
          return sendJson(res, 200, { ok: true, config: cfg });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '没保存成功' });
        }
      }

      if (await handleToolRoutes(req, res, url, route, { runner, sendJson, readJsonBody, loopback })) return;

      if (route === '/api/control/autostart' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = body?.action;
        const cfgFile = configPath ?? runner?.configPath ?? null;
        try {
          if (action === 'enable') {
            if (!resolvedEntry || !cfgFile) {
              return sendJson(res, 400, { error: '未定位启动脚本或配置文件路径' });
            }
            autoStart.install(resolvedEntry, cfgFile, { startNow: false });
            return sendJson(res, 200, {
              ok: true,
              autoStart: autoStart.getStatus(),
              message: '以后开机会自动启动。想现在就关掉终端，点「转到后台运行」。',
            });
          }
          if (action === 'disable') {
            autoStart.uninstall(cfgFile);
            return sendJson(res, 200, {
              ok: true,
              autoStart: autoStart.getStatus(),
              message: '以后开机不会自动启动',
            });
          }
          return sendJson(res, 400, { error: '无效的 action，应为 enable 或 disable' });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '设置开机自启失败' });
        }
      }

      if (route === '/api/control/restart' && req.method === 'POST') {
        if (!onRestart) {
          return sendJson(res, 400, { error: '当前模式不支持远程重启，请在终端重新运行 soloyard up' });
        }
        sendJson(res, 200, { ok: true, message: '服务正在重启并切入后台，3 秒后自动刷新...' });
        setTimeout(() => { Promise.resolve(onRestart()).catch(() => {}); }, 250);
        return;
      }

      if (route === '/api/control/upgrade' && req.method === 'POST') {
        if (!repoRoot) return sendJson(res, 400, { error: '未定位安装目录' });
        const body = await readJsonBody(req);
        try {
          if (body?.checkOnly !== false) {
            return sendJson(res, 200, await checkForUpdate(repoRoot));
          }
          const out = await applyUpgrade(repoRoot, { cfgPath: configPath ?? runner?.configPath ?? null });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '检查/升级失败' });
        }
      }

      if (route === '/api/tasks' && req.method === 'GET') {
        return sendJson(res, 200, buildTasksPayload());
      }

      if (route === '/api/doctor' && req.method === 'GET') {
        if (!runner) return sendJson(res, 200, { ok: true, clis: [], alerts: [] });
        const fresh = url.searchParams.get('refresh') === '1' || !runner.doctorReport
          ? await runner.refreshDoctor()
          : runner.doctorReport;
        return sendJson(res, 200, fresh);
      }

      if (route.startsWith('/api/logs/') && req.method === 'GET') {
        const runId = path.basename(route.slice('/api/logs/'.length));
        if (!/^[a-zA-Z0-9_-]+$/.test(runId)) return sendJson(res, 400, { error: 'Invalid runId' });
        const logFile = path.join(runner?.runtimeDir ?? '', runId, 'output.log');
        const envFile = path.join(runner?.runtimeDir ?? '', runId, 'envelope.json');
        const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-20_000) : '';
        const envelope = readJsonSafe(envFile, null);
        return sendJson(res, 200, { runId, log, envelope });
      }

      if (route === '/api/artifact' && req.method === 'GET') {
        const repo = url.searchParams.get('repo') ?? '';
        const relPath = url.searchParams.get('path') ?? '';
        if (!repo || !relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
          return sendJson(res, 400, { error: 'Invalid repo or path' });
        }
        const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
        if (normalized.startsWith('../') || normalized === '..' || normalized.includes('/../')) {
          return sendJson(res, 403, { error: 'Path traversal forbidden' });
        }
        const ext = path.extname(normalized).toLowerCase();
        const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4' };
        if (!mimeMap[ext]) {
          return sendJson(res, 403, { error: 'Disallowed artifact file type' });
        }
        const project = runner?.config?.projects?.find(p => p.repo === repo);
        const safeRepo = repo.replace(/[^a-zA-Z0-9._-]/g, '_');
        const roots = [];
        for (const role of project?.roles ?? []) {
          roots.push(role.workspaceDir ?? path.join(runner?.workspacesDir ?? '', `${safeRepo}-${role.id}`));
        }
        let target = null;
        for (const root of roots) {
          if (!root) continue;
          // The real path: an AI can leave a link in its folder that points at a picture anywhere on this computer.
          let resolvedRoot, candidate;
          try {
            resolvedRoot = fs.realpathSync(root);
            candidate = fs.realpathSync(path.resolve(resolvedRoot, normalized));
          } catch { continue; }
          const rel = path.relative(resolvedRoot, candidate);
          if (rel.startsWith('..') || path.isAbsolute(rel)) return sendJson(res, 403, { error: 'Path traversal forbidden' });
          if (fs.statSync(candidate).isFile() && path.extname(candidate).toLowerCase() === ext) {
            target = candidate;
            break;
          }
        }
        if (!target) return sendJson(res, 404, { error: 'Artifact not found' });
        res.writeHead(200, { 'Content-Type': mimeMap[ext], 'Cache-Control': 'no-store' });
        return fs.createReadStream(target).pipe(res);
      }

      if (route === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(': ok\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (route === '/api/control/pause' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        runner?.setPaused(true, {
          operator: body?.operator ?? body?.dispatchedBy ?? '',
          reason: body?.reason ?? '',
          source: String(req.headers['x-af-source'] || 'ui'),
        });
        return sendJson(res, 200, { ok: true, paused: true });
      }

      if (route === '/api/control/resume' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        runner?.setPaused(false, {
          operator: body?.operator ?? body?.dispatchedBy ?? '',
          reason: body?.reason ?? '',
          source: String(req.headers['x-af-source'] || 'ui'),
        });
        // Look for work now, not at the next regular check.
        Promise.resolve(runner?.evaluateRepo?.(null)).catch(() => {});
        return sendJson(res, 200, { ok: true, paused: false });
      }

      if (route === '/api/control/resync' && req.method === 'POST') {
        const out = runner ? await runner.evaluateRepo(null) : { skipped: true };
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (await handleTaskRoutes(req, res, url, route, { runner, dataDir, isWorkerNode, dispatchTaskFn, reviewTaskFn, reviewTasksBatchFn, sendJson, readJsonBody })) return;

      if (route === '/api/agent-setup' && (req.method === 'GET' || req.method === 'POST')) {
        if (!loopback) {
          return sendJson(res, 403, { error: '仅允许在本机浏览器配置本地 AI 客户端集成' });
        }
        const root = repoRoot ?? path.resolve(HERE, '../..');
        const actualPort = server.address()?.port ?? port;
        const localUrl = `http://127.0.0.1:${actualPort}`;
        try {
          if (req.method === 'GET') {
            return sendJson(res, 200, setupAgentFn({ repoRoot: root, url: localUrl, targets: 'auto', dryRun: true }));
          }
          const body = await readJsonBody(req);
          return sendJson(res, 200, setupAgentFn({
            repoRoot: root,
            url: localUrl,
            targets: body?.targets ?? 'auto',
            dryRun: Boolean(body?.dryRun),
          }));
        } catch (err) {
          return sendJson(res, 400, { error: err?.message ?? '配置 AI 客户端失败' });
        }
      }

      if (route === '/api/control/release-claim' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.repo || !body.task) return sendJson(res, 400, { error: 'Missing repo or task' });
        const operator = String(body?.operator ?? body?.dispatchedBy ?? '').trim();
        const reason = String(body?.reason ?? '').trim();
        const source = String(req.headers['x-af-source'] || 'ui');
        if (runner?.releaseTaskClaim) {
          try {
            await runner.releaseTaskClaim({
              repo: body.repo,
              task: Number(body.task),
              expectedSha: body.expectedSha ?? null,
              reconcileLocal: Boolean(body.reconcileLocal),
              operator,
              reason,
              source,
            });
          } catch (err) {
            return sendJson(res, err?.statusCode || 400, { error: err?.message ?? '释放任务失败' });
          }
        } else if (runner) {
          const project = runner.config.projects?.find(p => p.repo === body.repo);
          const safeName = body.repo.replace(/[^a-zA-Z0-9._-]/g, '_') + '.git';
          const mirrorPath = path.join(runner.mirrorsDir, safeName);
          if (fs.existsSync(mirrorPath)) {
            const seen = runner.activeClaims?.find(c => c.repo === body.repo && c.task === Number(body.task));
            await releaseClaim(mirrorPath, Number(body.task), { sshKeyPath: project?.sshKeyPath, expectedSha: body.expectedSha ?? seen?.sha });
          }
          runner._writeAudit?.({
            event: 'release_claim',
            repo: body.repo,
            task: Number(body.task),
            ...(operator ? { operator } : {}),
            ...(reason ? { reason } : {}),
            source,
          });
          await runner.evaluateRepo(body.repo);
        }
        return sendJson(res, 200, { ok: true });
      }

      // Closes the programs that keep a task from starting here. Only the repo and task are taken from the page.
      if (route === '/api/control/close-holders' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        if (!body?.repo || !body?.task) return sendJson(res, 400, { error: '请提供 repo 和 task' });
        if (!runner?.closeHolders) return sendJson(res, 400, { error: '当前模式不支持' });
        try {
          return sendJson(res, 200, { ok: true, ...await runner.closeHolders({ repo: String(body.repo), task: Number(body.task), source: String(req.headers['x-af-source'] || 'ui') }) });
        } catch (err) {
          return sendJson(res, err?.statusCode || 500, { error: err?.message ?? '没关成' });
        }
      }

      if (route === '/api/control/intervene' && req.method === 'POST') {
        if (isWorkerNode && loopback) {
          return sendJson(res, 403, { error: '这台是干活的电脑，请到主电脑上操作' });
        }
        if (!runner?.interveneTask) return sendJson(res, 400, { error: '当前模式不支持 AI 介入接管' });
        const body = await readJsonBody(req);
        if (!body?.repo || !body?.task) {
          return sendJson(res, 400, { error: '请提供 repo 和 task' });
        }
        const source = String(req.headers['x-af-source'] || 'ui');
        const operator = String(body?.operator ?? body?.dispatchedBy ?? '').trim();
        const reason = String(body?.reason ?? '').trim();
        if (Boolean(body?.forceRelease) && source === 'mcp' && !reason) {
          return sendJson(res, 400, { error: '强制换人（forceRelease）要在 reason 里写清原因' });
        }
        try {
          const out = await runner.interveneTask({
            repo: body.repo,
            taskId: Number(body.task),
            roleId: body.roleId ?? '',
            cli: body.cli ?? '',
            model: body.model ?? '',
            effort: body.effort ?? '',
            instruction: body.instruction ?? '',
            forceRelease: Boolean(body.forceRelease),
            dryRun: Boolean(body.dryRun),
            operator,
            reason,
            source,
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, err?.statusCode || 400, { error: err?.message ?? 'AI 介入失败' });
        }
      }

      if (route === '/api/control/gc' && req.method === 'POST') {
        if (!loopback) {
          return sendJson(res, 403, { error: '仅允许在本机浏览器执行维护清理' });
        }
        const body = await readJsonBody(req);
        const maxAgeDays = body?.maxAgeDays !== undefined ? Math.max(0, Number(body.maxAgeDays)) : 14;
        const maxRuns = body?.maxRuns !== undefined ? Math.max(0, Math.floor(Number(body.maxRuns))) : 200;
        const dryRun = Boolean(body?.dryRun);
        const pruneGitMirrors = body?.pruneGitMirrors !== false;
        try {
          const waitScan = scanProtectedQuotaWaits(dataDir);
          const activeRunIds = new Set([...(runner?.activeRuns?.keys?.() ?? []), ...waitScan.protectedRunIds]);
          const runningWorkspaceNames = new Set(waitScan.protectedWorkspaceNames);
          for (const r of runner?.activeRuns?.values?.() ?? []) {
            if (r?.repo && r?.role) {
              runningWorkspaceNames.add(`${String(r.repo).replace(/[^a-zA-Z0-9._-]/g, '_')}-${r.role}`);
            }
          }
          const out = await runMaintenance({
            dataDir,
            activeRunIds,
            activeWorkspaceNames: waitScan.corrupted.length > 0 ? null : (runner?.config ? expectedWorkspaceNames(runner.config) : null),
            runningWorkspaceNames,
            maxAgeDays: Number.isFinite(maxAgeDays) ? maxAgeDays : 14,
            maxRuns: Number.isFinite(maxRuns) ? maxRuns : 200,
            pruneGitMirrors,
            dryRun,
          });
          runner?._writeAudit?.({
            event: 'maintenance_gc',
            dryRun,
            removedRuns: out.runtime.removed,
            freedBytes: out.runtime.freedBytes,
            source: String(req.headers['x-af-source'] || 'ui'),
          });
          return sendJson(res, 200, { ok: true, ...out });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message ?? '维护清理失败' });
        }
      }

      if (route === '/api/audit/summary' && req.method === 'GET') {
        const limitRaw = Math.floor(Number(url.searchParams.get('limit') ?? 50));
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(150, limitRaw) : 50;
        const auditPath = path.join(dataDir, 'audit.log');
        if (!fs.existsSync(auditPath)) {
          return sendJson(res, 200, { ok: true, count: 0, counts: {}, entries: [] });
        }
        const raw = fs.readFileSync(auditPath, 'utf8');
        const lines = raw.trim().split(/\r?\n/).filter(Boolean).slice(-limit).reverse();
        const parsed = lines.map(line => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter(Boolean);
        return sendJson(res, 200, { ok: true, ...summarizeAuditEntries(parsed) });
      }

      if (route === '/api/audit' && req.method === 'GET') {
        if (!loopback) {
          return sendJson(res, 403, { error: '仅允许在本机浏览器查看审计日志' });
        }
        const limitRaw = Math.floor(Number(url.searchParams.get('limit') ?? 100));
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, limitRaw) : 100;
        const auditPath = path.join(dataDir, 'audit.log');
        if (!fs.existsSync(auditPath)) {
          return sendJson(res, 200, { ok: true, count: 0, entries: [] });
        }
        const raw = fs.readFileSync(auditPath, 'utf8');
        const lines = raw.trim().split(/\r?\n/).filter(Boolean).slice(-limit).reverse();
        const entries = lines.map(line => {
          try { return JSON.parse(line); } catch { return { raw: line }; }
        });
        return sendJson(res, 200, { ok: true, count: entries.length, entries });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message ?? 'Internal error' });
    }
  });

  server.requestTimeout = 30 * 60_000; // a big picture may take its time

  if (runner) {
    runner.onTunnelRpc = async ({ box, sendReply }) => {
      const accessToken = runner?.config?.ui?.accessToken ?? '';
      const open = key => { try { return key ? decryptTunnelPayload(box, key) : null; } catch { return null; } };
      const decoded = open(accessToken);
      if (!decoded) {
        // The key of the projects kept here opens Git and nothing else.
        const storeKey = runner.codeStore?.mine?.key;
        const git = open(storeKey);
        if (git?.git) await sendReply(encryptTunnelPayload(await runner.codeStore.tunnel(git).catch(err => ({ error: err?.message ?? '没有成功' })), storeKey));
        return; // Wrong key or tampered ciphertext; caller times out/fails auth safely.
      }
      const compress = Boolean(decoded?.acceptGzip);
      const method = String(decoded?.method ?? 'GET').toUpperCase();
      const rawPath = String(decoded?.path ?? '');
      if (!rawPath || !(rawPath === '/healthz' || rawPath.startsWith('/api/')) || rawPath.startsWith('/api/node/')) {
        await sendReply(encryptTunnelPayload({
          status: 403,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: '不允许通过云隧道访问此路径' }),
        }, accessToken, { compress }));
        return;
      }
      const boundPort = server.address()?.port ?? port;
      try {
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          'X-AF-Tunnel': '1',
        };
        const hasBody = !['GET', 'HEAD'].includes(method) && decoded?.body !== null && decoded?.body !== undefined;
        if (hasBody && decoded?.contentType) headers['Content-Type'] = String(decoded.contentType);
        const tunnelTimeoutMs = rawPath.startsWith('/api/control/upgrade')
          ? 120_000
          : (rawPath.startsWith('/api/config/adapter/smoke') || rawPath.startsWith('/api/accounts/check') || rawPath.startsWith('/api/accounts/refresh') || rawPath === '/api/config/adapter/info' || rawPath.startsWith('/api/config/project'))
            ? 100_000
            : 30_000;
        const upstream = await fetch(`http://127.0.0.1:${boundPort}${rawPath}`, {
          method,
          headers,
          body: hasBody ? String(decoded.body) : undefined,
          signal: AbortSignal.timeout(tunnelTimeoutMs),
        });
        const text = await upstream.text();
        await sendReply(encryptTunnelPayload({
          status: upstream.status,
          contentType: upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          body: text,
        }, accessToken, { compress }));
      } catch (err) {
        await sendReply(encryptTunnelPayload({
          status: 500,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: err?.message ?? '隧道内请求执行失败' }),
        }, accessToken, { compress }));
      }
    };
  }

  return {
    server,
    startAdvice() {
      stopAdvice ??= startAdviceLoop(runner, server.address().port, { working });
    },
    listen(p = port, h = host) {
      return new Promise((resolve, reject) => {
        const onErr = err => reject(err);
        server.once('error', onErr);
        server.listen(p, h, () => {
          server.removeListener('error', onErr);
          runner?.codeStore?.setPort(server.address().port);
          resolve(server.address());
        });
      });
    },
    async close() {
      stopAdvice?.();
      for (const res of sseClients) {
        try { res.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      try { server.closeIdleConnections?.(); } catch { /* ignore */ }
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise(resolve => {
        const done = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(done, 2000);
        t.unref?.();
        server.close(done);
      });
    },
  };
}
