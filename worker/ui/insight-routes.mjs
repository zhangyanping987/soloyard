// How each AI does across all computers, and what each project has settled on.
import path from 'node:path';
import fs from 'node:fs';
import { buildBatchReport, listBatchReports, saveBatchReport } from '../lib/batch-report.mjs';
import { sanitizeAutoDecision } from '../lib/auto-router.mjs';
import { resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { changeMemory, loadMemory, memoryCounts, readLocalMirrorMemory, saveMemoryChange, saveMemoryChangesBatch } from '../lib/memory.mjs';
import { sendWebhookNotification } from '../lib/notify.mjs';
import { buildRecords, filterRecords, readArchive, readRuns, summarize } from '../lib/stats.mjs';
import { annotateTimings, deviceUsage } from '../lib/stats-timing.mjs';
import { ask, nodeClient } from './projects-routes.mjs';

const KEEP_MS = 60_000;
const MEMORY_TTL_MS = 60_000;
const PEER_STATS_TIMEOUT_MS = 6_000;
const SHOW = 300;
const DAY = 86_400_000;
const gathered = new WeakMap();
const gatherInFlight = new WeakMap();
const memoryCache = new WeakMap();
const memoryInFlight = new WeakMap();

export function invalidateStatsCache(runner) {
  if (runner) gathered.delete(runner);
}
const memoryWriteQueues = new WeakMap();
const MEMORY_FLUSH_DEBOUNCE_MS = 400;

function getMemQueues(runner) {
  let m = memoryWriteQueues.get(runner);
  if (!m) { m = new Map(); memoryWriteQueues.set(runner, m); }
  return m;
}

function ensureMemQueue(runner, cacheKey) {
  const queues = getMemQueues(runner);
  let q = queues.get(cacheKey);
  if (!q) {
    q = { pending: [], failed: [], timer: null, flushing: false, syncError: '' };
    queues.set(cacheKey, q);
  }
  return q;
}

function hasPendingOrFailed(runner, cacheKey) {
  const q = getMemQueues(runner).get(cacheKey);
  return Boolean(q && (q.pending.length > 0 || q.flushing || q.failed.length > 0));
}

function scheduleMemoryFlush(runner, cacheKey, where, delayMs = MEMORY_FLUSH_DEBOUNCE_MS, broadcast = null) {
  const q = ensureMemQueue(runner, cacheKey);
  if (q.timer) clearTimeout(q.timer);
  q.timer = setTimeout(() => {
    q.timer = null;
    flushMemoryQueue(runner, cacheKey, where, broadcast).catch(() => {});
  }, delayMs);
  q.timer.unref?.();
}

async function flushMemoryQueue(runner, cacheKey, where, broadcast = null) {
  const q = ensureMemQueue(runner, cacheKey);
  if (q.flushing || q.pending.length === 0) return;
  q.flushing = true;
  const batch = q.pending.splice(0, q.pending.length);
  try {
    const authoritative = await saveMemoryChangesBatch({ ...where, changes: batch });
    if (q.pending.length > 0) {
      let merged = authoritative;
      for (const item of q.pending) {
        try { merged = changeMemory(merged, item.change, { by: item.by, newId: item.newId }); } catch { /* keep last valid */ }
      }
      const counts = memoryCounts(merged);
      getMemMap(runner).set(cacheKey, { mem: merged, at: Date.now(), pendingSync: true, syncError: '' });
      runner._memory?.set(where.repo, counts);
      q.syncError = '';
      broadcast?.({ type: 'memory_updated', repo: where.repo, branch: where.branch, counts, pendingSync: true });
      scheduleMemoryFlush(runner, cacheKey, where, 100, broadcast);
    } else {
      const counts = memoryCounts(authoritative);
      getMemMap(runner).set(cacheKey, { mem: authoritative, at: Date.now(), pendingSync: false, syncError: '' });
      runner._memory?.set(where.repo, counts);
      q.syncError = '';
      broadcast?.({ type: 'memory_updated', repo: where.repo, branch: where.branch, counts, pendingSync: false });
      runner.evaluateRepo?.(where.repo)?.catch?.(() => {});
    }
  } catch (err) {
    // New writes can depend on the failed batch. Retry them together, in order.
    q.failed.push(...batch, ...q.pending.splice(0));
    clearTimeout(q.timer);
    q.timer = null;
    q.syncError = err?.message ?? '同步失败';
    const cur = getMemMap(runner).get(cacheKey);
    if (cur) {
      getMemMap(runner).set(cacheKey, { ...cur, at: Date.now(), pendingSync: false, syncError: q.syncError });
      broadcast?.({ type: 'memory_updated', repo: where.repo, branch: where.branch, counts: memoryCounts(cur.mem), pendingSync: false, syncError: q.syncError });
    }
  } finally {
    q.flushing = false;
    if (q.pending.length > 0 && !q.timer) {
      scheduleMemoryFlush(runner, cacheKey, where, 100, broadcast);
    }
  }
}

function withTimeout(promise, ms, msg = 'timeout') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(msg)), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function getMemMap(runner) {
  let m = memoryCache.get(runner);
  if (!m) { m = new Map(); memoryCache.set(runner, m); }
  return m;
}

function getMemFlight(runner) {
  let m = memoryInFlight.get(runner);
  if (!m) { m = new Map(); memoryInFlight.set(runner, m); }
  return m;
}

function refreshMemoryBg(runner, cacheKey, where, loadFn, mirrorPath = '', broadcast = null) {
  if (hasPendingOrFailed(runner, cacheKey)) return Promise.resolve(null);
  const flight = getMemFlight(runner);
  if (flight.has(cacheKey)) return flight.get(cacheKey);
  const useMirror = Boolean(mirrorPath && fs.existsSync(mirrorPath) && loadFn === loadMemory);
  const p = (useMirror
    ? (async () => {
        runner.evaluateRepo?.(where.repo)?.catch?.(() => {});
        return await readLocalMirrorMemory(mirrorPath, where.branch);
      })()
    : Promise.resolve(loadFn(where))
  )
    .then(mem => {
      if (!mem || hasPendingOrFailed(runner, cacheKey)) return null;
      const prev = runner._memory?.get(where.repo);
      const counts = memoryCounts(mem);
      getMemMap(runner).set(cacheKey, { mem, at: Date.now(), pendingSync: false, syncError: '' });
      runner._memory?.set(where.repo, counts);
      if (!prev || prev.waiting !== counts.waiting || prev.active !== counts.active || prev.enabled !== counts.enabled) {
        broadcast?.({ type: 'memory_updated', repo: where.repo, branch: where.branch, counts, pendingSync: false });
      }
      return mem;
    })
    .catch(() => null)
    .finally(() => { flight.delete(cacheKey); });
  flight.set(cacheKey, p);
  return p;
}

async function ownRecords(runner) {
  const archived = [];
  for (const p of runner.config?.projects ?? []) {
    const mirrorPath = path.join(runner.mirrorsDir ?? '', `${p.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.git`);
    if (runner.mirrorsDir && fs.existsSync(mirrorPath)) archived.push(...await readArchive({ mirrorPath, branch: p.branch ?? 'dev', repo: p.repo, sshKeyPath: p.sshKeyPath ?? null }));
  }
  const activity = { events: [] };
  return { pc: runner.config?.pc ?? 'local', activity, runs: readRuns(runner.dataDir, { activity, active: new Set(runner.activeRuns?.keys?.() ?? []) }), archived };
}

async function refreshGather(runner, port) {
  const existing = gatherInFlight.get(runner);
  if (existing) return existing;
  const p = (async () => {
    const ov = await withTimeout(ask(nodeClient(runner, 'local', port), '/api/fleet/overview'), 6_000).catch(() => null);
    const missing = [];
    const parts = await Promise.all((runner.config?.ui?.peers ?? []).map(peer =>
      withTimeout(ask(nodeClient(runner, peer.id, port), '/api/stats/runs'), PEER_STATS_TIMEOUT_MS)
        .catch(err => { missing.push({ name: peer.name || peer.id, old: /Not found|404/.test(err?.message ?? '') }); return null; })
    ));
    const all = [await ownRecords(runner), ...parts.filter(Boolean)];
    const tasks = [...(ov?.tasks ?? runner.getSnapshot?.().tasks ?? []), ...all.flatMap(x => x.archived ?? [])];
    const out = { at: Date.now(), missing, ...buildRecords({ runs: all.flatMap(x => x.runs ?? []), tasks }) };
    annotateTimings({ records: out.records, tasks, sources: all, now: out.at });
    out.sources = all.map(({ pc, runs, activity }) => ({ pc, runs, activity: { firstAt: activity?.firstAt, incomplete: activity?.incomplete } }));
    gathered.set(runner, out);
    return out;
  })().finally(() => { gatherInFlight.delete(runner); });
  gatherInFlight.set(runner, p);
  return p;
}

async function gather(runner, port, fresh) {
  const old = gathered.get(runner);
  if (old && !fresh) {
    if (Date.now() - old.at >= KEEP_MS) refreshGather(runner, port).catch(() => {});
    return old;
  }
  return refreshGather(runner, port);
}

export async function handleInsightRoutes(req, res, url, route, { loopback = false, runner, port, sendJson, readJsonBody, loadFn = loadMemory, saveFn = saveMemoryChange, broadcast = null }) {
  if (!route.startsWith('/api/stats') && !route.startsWith('/api/memory') && !route.startsWith('/api/reports') && !route.startsWith('/api/routing') && route !== '/api/notify/test') return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  if (route === '/api/notify/test' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '测试推送只能在这台电脑上发起' });
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return reply(400, { error: '请求参数格式不对' });
    }
    try {
      const targetUrl = String(body?.webhookUrl ?? '').trim() || String(runner?.config?.reportPolicy?.webhookUrl ?? '').trim();
      if (!targetUrl) return reply(400, { error: '先填写推送地址' });
      const result = await sendWebhookNotification(targetUrl, {
        level: 'info',
        code: 'test_notification',
        conclusion: `Soloyard 通知测试（${runner?.config?.pc || '本机'}）`,
        action: '看到这条消息说明外部推送已连通',
      }, { allowLoopback: process.env.SOLOYARD_ALLOW_LOOPBACK_WEBHOOK === '1' });
      if (!result.ok) return reply(400, { error: result.error || '发送失败', ...result });
      return reply(200, result);
    } catch (err) {
      return reply(400, { error: err?.message ?? '推送地址不对' });
    }
  }
  if (!runner?.dataDir) return reply(400, { error: '现在用不了' });
  try {
    if (route === '/api/routing/snapshots' && req.method === 'GET') {
      const snapshots = runner.getRoutingSnapshots ? runner.getRoutingSnapshots({ forWire: true }) : [];
      return reply(200, { ok: true, pc: runner.config?.pc ?? 'local', snapshots });
    }
    if (route === '/api/routing/preview' && req.method === 'GET') {
      const repo = String(url.searchParams.get('repo') ?? '').trim();
      const taskId = Number(url.searchParams.get('task'));
      const roleId = String(url.searchParams.get('role') ?? '').trim();
      if (!repo || !Number.isInteger(taskId) || taskId <= 0) {
        return reply(400, { error: '请提供有效的 repo 和数字 task ID' });
      }
      const project = (runner.config?.projects ?? []).find(p => p.repo === repo);
      if (!project) return reply(404, { error: `未找到项目：${repo}` });
      const snap = runner.getSnapshot?.() ?? { tasks: [] };
      const task = (snap.tasks ?? []).find(t => t.repo === repo && Number(t.id) === taskId)
        ?? { id: taskId, repo, title: `#${taskId}` };
      const role = (roleId && (project.roles ?? []).find(r => r.id === roleId))
        ?? (project.roles ?? []).find(r => r.id === task.assignee)
        ?? (project.roles ?? [])[0];
      if (!role) return reply(400, { error: '该项目没有可用岗位' });
      const peerSnapshots = [];
      const peers = Array.isArray(runner.config?.ui?.peers) ? runner.config.ui.peers : [];
      if (peers.length > 0) {
        await Promise.all(peers.map(async peer => {
          try {
            const res = await ask(nodeClient(runner, peer.id, port), '/api/routing/snapshots');
            if (Array.isArray(res?.snapshots)) {
              runner.setPeerRoutingSnapshots?.(peer.id, res.snapshots);
              peerSnapshots.push(...res.snapshots);
            }
          } catch { /* ignore unreachable or older peers */ }
        }));
      }
      const decision = runner._previewAutoRouting
        ? runner._previewAutoRouting({ project, role, task, peerSnapshots, preview: true })
        : null;
      return reply(200, {
        ok: true,
        repo,
        task: taskId,
        role: role.id,
        decision: sanitizeAutoDecision(decision),
      });
    }
    if (route === '/api/reports/batch' && req.method === 'GET') {
      const repo = String(url.searchParams.get('repo') ?? '').trim() || null;
      const reports = listBatchReports(runner.dataDir, { repo, limit: 20 });
      return reply(200, { reports });
    }
    if (route === '/api/reports/batch' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const repo = String(body?.repo ?? '').trim() || null;
      const snap = runner.getSnapshot?.() ?? { tasks: [] };
      const data = await gather(runner, port, false).catch(() => ({ records: [], sources: [], missing: [], at: Date.now() }));
      const report = buildBatchReport({
        repo,
        tasks: snap.tasks ?? [],
        runs: data.records ?? [],
        deviceUsage: data.sources ? deviceUsage({ sources: data.sources, since: 0, now: data.at, missing: data.missing }) : [],
      });
      const saved = saveBatchReport(runner.dataDir, report);
      runner._writeAudit?.({ event: 'batch_report', source: String(req.headers['x-af-source'] || 'ui'), repo: report.repo, total: report.counts.total, done: report.counts.done });
      return reply(200, { report: { id: saved?.id ?? '', ...report }, reports: listBatchReports(runner.dataDir, { repo, limit: 20 }) });
    }
    if (route === '/api/stats/runs' && req.method === 'GET') return reply(200, await ownRecords(runner));

    if (route === '/api/stats' && req.method === 'GET') {
      const q = url.searchParams;
      const data = await gather(runner, port, q.get('fresh') === '1');
      const days = Math.max(0, Math.min(3650, Number(q.get('days')) || 0));
      const since = days ? data.at - days * DAY : 0;
      const want = Object.fromEntries(['cli', 'role', 'repo', 'pc', 'model'].map(k => [k, q.get(k) ?? '']));
      const by = ['cli', 'role', 'repo', 'pc', 'model'].includes(q.get('by')) ? q.get('by') : 'cli';
      const records = filterRecords(data.records, { since, ...want });
      const reviews = filterRecords(data.reviews, { since, ...want });
      const values = key => [...new Set(data.records.map(r => r[key] || ''))].sort();
      return reply(200, {
        by, at: new Date(data.at).toISOString(), missing: data.missing,
        devices: deviceUsage({ sources: data.sources, since, now: data.at, missing: data.missing }),
        rows: summarize(records, by), total: summarize(records.map(r => ({ ...r, cli: 'all' })), 'cli')[0] ?? null,
        reviews: { runs: reviews.length, failed: reviews.filter(r => r.status === 'env_error' || r.status === 'interrupted').length },
        options: { cli: values('cli'), role: values('role'), repo: values('repo'), pc: values('pc'), model: values('model') },
        records: [...records].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, SHOW), more: Math.max(0, records.length - SHOW),
      });
    }

    const change = route === '/api/memory/change' && req.method === 'POST';
    if (!change && !(route === '/api/memory' && req.method === 'GET')) return reply(404, { error: '没有这个接口' });
    const body = change ? await readJsonBody(req) : null;
    const repo = String(change ? body?.repo ?? '' : url.searchParams.get('repo') ?? '').trim();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return reply(400, { error: '缺少项目' });
    const own = (runner.config?.projects ?? []).find(p => p.repo === repo);
    const branch = own?.branch ?? (String((change ? body?.branch : url.searchParams.get('branch')) ?? '').trim() || 'dev');
    if (branch.startsWith('-')) return reply(400, { error: '分支名不对' });
    const where = { repo, url: own?.url ?? null, branch, sshKeyPath: own?.sshKeyPath ?? null, dataDir: runner.dataDir };
    const memKey = `${repo}@${branch}`;
    const mirrorPath = runner.mirrorsDir
      ? path.join(runner.mirrorsDir, `${repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.git`)
      : '';
    if (!change) {
      // Never replace a pending or failed local write with an older remote snapshot.
      const queuedSnapshot = () => {
        if (loadFn !== loadMemory || !hasPendingOrFailed(runner, memKey)) return null;
        const entry = getMemMap(runner).get(memKey);
        return entry && { ...entry.mem, pendingSync: entry.pendingSync, syncError: entry.syncError || undefined };
      };
      if (loadFn === loadMemory && (url.searchParams.get('fresh') !== '1' || hasPendingOrFailed(runner, memKey))) {
        const cached = getMemMap(runner).get(memKey);
        if (cached) {
          if (!cached.pendingSync && Date.now() - cached.at >= MEMORY_TTL_MS) {
            refreshMemoryBg(runner, memKey, where, loadFn, mirrorPath, broadcast);
          }
          return reply(200, {
            ...cached.mem,
            ...(cached.pendingSync ? { pendingSync: true } : {}),
            ...(cached.syncError ? { syncError: cached.syncError } : {}),
          });
        }
        const localMem = await readLocalMirrorMemory(mirrorPath, branch);
        const queued = queuedSnapshot();
        if (queued) return reply(200, queued);
        if (localMem) {
          getMemMap(runner).set(memKey, { mem: localMem, at: Date.now(), pendingSync: false, syncError: '' });
          runner._memory?.set(repo, memoryCounts(localMem));
          refreshMemoryBg(runner, memKey, where, loadFn, mirrorPath, broadcast);
          return reply(200, localMem);
        }
      }
      const mem = await loadFn(where);
      const queued = queuedSnapshot();
      if (queued) return reply(200, queued);
      if (loadFn === loadMemory) getMemMap(runner).set(memKey, { mem, at: Date.now(), pendingSync: false, syncError: '' });
      return reply(200, mem);
    }
    if (resolveEffectiveNodeRole(runner.config ?? {}) === 'worker') return reply(403, { error: '这台是干活的电脑，请到主电脑上操作' });
    const by = String(body?.by ?? '').trim();
    if (/^lead:/i.test(by) && by.slice(5).trim().toLowerCase() !== repo.toLowerCase()) return reply(403, { error: '项目负责人只能改自己项目的记忆' });
    const action = String(body?.action ?? '');
    if (action === 'retry_sync') {
      const q = ensureMemQueue(runner, memKey);
      const cached = getMemMap(runner).get(memKey);
      if (q.failed.length > 0) {
        q.pending = [...q.failed, ...q.pending];
        q.failed = [];
        q.syncError = '';
        if (cached) getMemMap(runner).set(memKey, { ...cached, pendingSync: true, syncError: '' });
        broadcast?.({ type: 'memory_updated', repo, branch, counts: memoryCounts(cached?.mem ?? { enabled: true, records: [] }), pendingSync: true });
        scheduleMemoryFlush(runner, memKey, where, 0, broadcast);
      }
      return reply(200, { ...(cached?.mem ?? { enabled: true, records: [] }), pendingSync: q.pending.length > 0 || q.flushing });
    }
    if (action === 'discard_failed') {
      const q = ensureMemQueue(runner, memKey);
      if (q.flushing) return reply(409, { error: '正在同步，请稍后再试' });
      q.failed = [];
      q.pending = [];
      q.syncError = '';
      if (q.timer) { clearTimeout(q.timer); q.timer = null; }
      let fresh;
      try {
        fresh = await loadFn(where);
      } catch {
        fresh = (await readLocalMirrorMemory(mirrorPath, branch)) ?? { enabled: true, records: [] };
      }
      const counts = memoryCounts(fresh);
      getMemMap(runner).set(memKey, { mem: fresh, at: Date.now(), pendingSync: false, syncError: '' });
      runner._memory?.set(repo, counts);
      runner._writeAudit?.({ event: 'memory_discard_failed', source: String(req.headers['x-af-source'] || 'ui'), repo, by: by || '用户' });
      broadcast?.({ type: 'memory_updated', repo, branch, counts, pendingSync: false });
      return reply(200, fresh);
    }
    const queue = getMemQueues(runner).get(memKey);
    if (queue?.failed.length) return reply(409, { error: '上次保存失败，请先重试同步' });
    if (body?.sync === true && hasPendingOrFailed(runner, memKey)) return reply(409, { error: '正在同步，请稍后再试' });
    const changePayload = { action, id: body?.id, text: body?.text, scope: body?.scope, source: body?.source || (action === 'add' ? '手动添加' : '') };
    if (saveFn === saveMemoryChange && body?.sync !== true) {
      const local = getMemMap(runner).get(memKey)?.mem ?? await readLocalMirrorMemory(mirrorPath, branch);
      if (getMemQueues(runner).get(memKey)?.failed.length) return reply(409, { error: '上次保存失败，请先重试同步' });
      // Another request may have populated the cache while the mirror was being read.
      const baseMem = getMemMap(runner).get(memKey)?.mem ?? local;
      if (baseMem) {
        const nextMem = changeMemory(baseMem, changePayload, { by: by || '用户' });
        const counts = memoryCounts(nextMem);
        getMemMap(runner).set(memKey, { mem: nextMem, at: Date.now(), pendingSync: true, syncError: '' });
        runner._memory?.set(repo, counts);
        runner._writeAudit?.({ event: 'memory_change', source: String(req.headers['x-af-source'] || 'ui'), repo, action, by: by || '用户' });
        broadcast?.({ type: 'memory_updated', repo, branch, counts, pendingSync: true });
        const q = ensureMemQueue(runner, memKey);
        q.syncError = '';
        const newId = action === 'add' || action === 'propose' ? nextMem.records.at(-1).id : undefined;
        q.pending.push({ by: by || '用户', change: changePayload, newId });
        scheduleMemoryFlush(runner, memKey, where, MEMORY_FLUSH_DEBOUNCE_MS, broadcast);
        return reply(200, { ...nextMem, pendingSync: true });
      }
    }
    const mem = await saveFn({ ...where, by: by || '用户', change: changePayload });
    const counts = memoryCounts(mem);
    getMemMap(runner).set(memKey, { mem, at: Date.now(), pendingSync: false, syncError: '' });
    runner._memory?.set(repo, counts);
    runner._writeAudit?.({ event: 'memory_change', source: String(req.headers['x-af-source'] || 'ui'), repo, action, by: by || '用户' });
    broadcast?.({ type: 'memory_updated', repo, branch, counts, pendingSync: false });
    return reply(200, mem);
  } catch (err) {
    return reply(400, { error: err?.message ?? '没有成功' });
  }
}
