// Multi-node hub pairing, fleet aggregation, GitHub credential sync, and loopback proxy routes
// extracted from worker/ui/server.mjs for maintainability.
import { countTasks } from '../lib/scheduler.mjs';
import { deriveRelayBaseUrl, normalizeRepoSlug, parsePeerPairingCode, resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { listLocalNetworkUrls } from '../lib/platform.mjs';
import { relayRpc } from '../lib/relay-rpc.mjs';
import { shareStore } from './store-routes.mjs';

const repoIn = raw => { try { return String(JSON.parse(Buffer.from(raw).toString('utf8')).repo ?? '').trim(); } catch { return ''; } };
import { getRepoVersion } from '../lib/upgrade.mjs';

export const TASK_PRIORITY = { running: 5, blocked: 4, review: 3, todo: 2, done: 1 };

const PEER_TTL_MS = 10_000;
const CHANGED_WAIT_MS = 4_000;
const PEER_TIMEOUT_MS = 12_000;
const STALE_GRACE_MS = 90_000;
const COLD_WAIT_BUDGET_MS = 1_200;
const MAX_BACKOFF_MS = 30_000;

// Every computer reads the same task list, only not at the same moment. The newest reading counts, whatever it says;
// taking the “furthest” status instead kept finished tasks on “working on it” until the last computer had looked again.
// Only what a computer is doing right now, it knows better than any list.
export function mergeFleetTasks(nodes) {
  const byTask = new Map();
  for (const n of nodes) {
    for (const t of n.tasks ?? []) {
      const key = `${t.repo}:${t.id}`;
      if (!byTask.has(key)) byTask.set(key, []);
      byTask.get(key).push({ n, t });
    }
  }
  const prio = t => (TASK_PRIORITY[t.status] ?? 0) + (t.claim ? 0.5 : 0);
  return [...byTask.values()].map(all => {
    let pick = all.reduce((a, b) => {
      const newer = (b.t.planAt ?? 0) - (a.t.planAt ?? 0) || (b.t.readAt ?? 0) - (a.t.readAt ?? 0) || prio(b.t) - prio(a.t);
      return newer > 0 ? b : a;
    });
    if (['todo', 'running'].includes(pick.t.status)) {
      const own = all.find(({ n, t }) => n.online && t.status === 'running'
        && (n.status?.activeRuns?.some(r => r.repo === t.repo && (Number(r.task) === Number(t.id) || (Array.isArray(r.tasks) && r.tasks.includes(t.id))))
          // handed in, waiting to be merged or sent: until a later reading shows the claim is gone
          || (t.phase && t.claim?.pc === (n.status?.pc ?? n.name) && (pick.t.claim || (t.readAt ?? 0) >= (pick.t.readAt ?? 0)))));
      if (own) pick = own;
    }
    // Only some computers may have looked it up yet.
    const dispatchedAt = pick.t.dispatchedAt ?? all.find(x => x.t.dispatchedAt)?.t.dispatchedAt;
    // Why it could not start stays said, also when another copy of the task was picked.
    const held = pick.t.status === 'todo' ? all.find(x => x.n.online && x.t.held) : null;
    return { ...pick.t, ...(dispatchedAt ? { dispatchedAt } : {}), ...(held ? { held: { ...held.t.held, node: held.n.id } } : {}), sourceNode: pick.n.id, sourceNodeName: pick.n.name };
  });
}

// Another computer has already seen a newer list: read it here too, without waiting for a notice.
function catchUp(runner, nodes) {
  const newest = (tasks, repo) => Math.max(0, ...(tasks ?? []).filter(t => t.repo === repo).map(t => t.planAt ?? 0));
  const asked = runner._caughtUp ??= new Map();
  for (const { repo } of runner.config?.projects ?? []) {
    const theirs = Math.max(0, ...nodes.filter(n => !n.isLocal).map(n => newest(n.tasks, repo)));
    if (theirs <= newest(nodes.find(n => n.isLocal)?.tasks, repo) || asked.get(repo) === theirs) continue;
    asked.set(repo, theirs);
    runner.evaluateRepo?.(repo)?.catch?.(() => {});
  }
}

export function classifyPeerError(message) {
  const msg = String(message ?? '');
  if (/解密失败|密钥不匹配/i.test(msg)) return 'key_mismatch';
  if (/云中继|timeout|aborted|ECONNRESET|ETIMEDOUT|HTTP 502|HTTP 503|HTTP 504|传输中断|响应不完整|响应异常/i.test(msg)) return 'relay_timeout';
  if (/HTTP 401|HTTP 403|unauthorized/i.test(msg)) return 'key_mismatch';
  return 'offline';
}

const peerCaches = new WeakMap();
const newBucket = () => ({ entries: new Map(), inflight: new Map(), changed: new Map(), rereadAt: new Map(), due: new Set(), tasksSig: null });
const fallbackCache = newBucket();

function getPeerCacheBucket(runner) {
  if (!runner || typeof runner !== 'object') return fallbackCache;
  let bucket = peerCaches.get(runner);
  if (!bucket) {
    bucket = newBucket();
    peerCaches.set(runner, bucket);
  }
  return bucket;
}

export function invalidatePeerCache(runner, peerId = null) {
  const bucket = getPeerCacheBucket(runner);
  if (peerId) {
    bucket.entries.delete(peerId);
    bucket.inflight.delete(peerId);
    bucket.changed.delete(peerId);
  } else {
    bucket.entries.clear();
    bucket.inflight.clear();
    bucket.changed.clear();
  }
}

// Something was just changed on that computer: read it again. A reading already under way may be from
// before the change, so it has to finish first.
function rereadAfterChange(runner, peer, broadcast) {
  const bucket = getPeerCacheBucket(runner);
  const again = Promise.resolve(bucket.inflight.get(peer.id))
    .catch(() => {})
    .then(() => refreshPeerCached(runner, peer, broadcast))
    .catch(() => null)
    .finally(() => { if (bucket.changed.get(peer.id) === again) bucket.changed.delete(peer.id); });
  bucket.changed.set(peer.id, again);
}

// This computer heard that a task started, ended or changed hands: the others are read again now for whoever
// is looking, not when the page next asks. Only a real change counts, so the readings cannot feed themselves.
export function rereadOnTaskChange(runner, broadcast, { minMs = 3000 } = {}) {
  const bucket = getPeerCacheBucket(runner);
  const sig = JSON.stringify([
    (runner.tasksCache ?? []).map(t => [t.repo, t.id, t.status, t.note]),
    [...(runner._held?.values() ?? [])].map(h => [h.repo, h.task]),
    (runner.activeClaims ?? []).map(c => [c.repo, c.task ?? c.taskId, c.pc, c.status]),
  ]);
  if (sig === bucket.tasksSig) return;
  bucket.tasksSig = sig;
  for (const peer of runner.config?.ui?.peers ?? []) {
    if (bucket.due.has(peer.id) || bucket.entries.get(peer.id)?.node?.online === false) continue;
    bucket.due.add(peer.id);
    const wait = Math.max(0, minMs - (Date.now() - (bucket.rereadAt.get(peer.id) ?? 0)));
    setTimeout(() => {
      bucket.due.delete(peer.id);
      bucket.rereadAt.set(peer.id, Date.now());
      rereadAfterChange(runner, peer, broadcast);
    }, wait).unref?.();
  }
}

// The value of the promise, or null when it takes longer than ms.
async function within(promise, ms) {
  let timer;
  const result = await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms, null); timer.unref?.(); })]);
  clearTimeout(timer);
  return result;
}

export function isRelayPeerUrl(url) {
  return /^relay:\/\//i.test(String(url ?? '').trim());
}

export async function callPeerTransport(runner, peer, subPath, {
  method = 'GET',
  body = null,
  rawBody = null,
  contentType = null,
  timeoutMs = 15_000,
} = {}) {
  if (!peer?.url || !peer?.token) {
    throw new Error('配对码不完整，请重新复制');
  }
  const bodyStr = rawBody !== null && rawBody !== undefined
    ? Buffer.from(rawBody).toString('utf8')
    : (body !== null && body !== undefined ? JSON.stringify(body) : null);
  const effectiveContentType = contentType || (bodyStr !== null ? 'application/json' : null);

  if (isRelayPeerUrl(peer.url)) {
    const targetNode = String(peer.url).trim().slice(8);
    const reply = await relayRpc(runner, targetNode, peer.token, { method, path: subPath, body: bodyStr, contentType: effectiveContentType }, timeoutMs);
    return {
      status: Number(reply?.status ?? 502),
      contentType: String(reply?.contentType ?? 'application/json; charset=utf-8'),
      bodyBuffer: Buffer.from(String(reply?.body ?? ''), 'utf8'),
    };
  }

  // A paired service on localhost is still a peer, never the local operator.
  const headers = { Authorization: `Bearer ${peer.token}`, 'X-AF-Tunnel': '1' };
  if (effectiveContentType) headers['Content-Type'] = effectiveContentType;
  const res = await fetch(`${peer.url}${subPath}`, {
    method,
    headers,
    body: !['GET', 'HEAD'].includes(method) && bodyStr !== null ? bodyStr : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bodyBuffer = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/json; charset=utf-8',
    bodyBuffer,
  };
}

async function fetchPeerJson(runner, peer, subPath, timeoutMs = 4500) {
  const res = await callPeerTransport(runner, peer, subPath, { method: 'GET', timeoutMs });
  const text = res.bodyBuffer.toString('utf8');
  if (res.status < 200 || res.status >= 300) {
    let errMsg = `HTTP ${res.status}`;
    try { const j = JSON.parse(text); if (j?.error) errMsg = j.error; } catch { /* ignore */ }
    throw new Error(errMsg);
  }
  return text ? JSON.parse(text) : {};
}

export function buildPairingPayload(runner, hostPort) {
  const ui = runner?.config?.ui ?? {};
  const enabled = (ui.host ?? '127.0.0.1') !== '127.0.0.1';
  const port = Number(hostPort ?? ui.port ?? 4310);
  const pc = runner?.config?.pc ?? 'node';
  const token = ui.accessToken ?? '';
  const relayBase = deriveRelayBaseUrl(runner?.config?.trigger);
  const relayConnected = runner?.config?.trigger?.mode === 'bell-sse' && Boolean(relayBase);
  const relayCode = relayConnected && token
    ? `fleet-peer://relay://${encodeURIComponent(pc)}#${token}#${encodeURIComponent(pc)}`
    : '';
  const lanUrls = listLocalNetworkUrls(port);
  const pairingCodes = enabled && token
    ? lanUrls.map(u => ({
        ...u,
        code: `fleet-peer://${u.url}#${token}#${encodeURIComponent(pc)}`,
      }))
    : [];
  return {
    enabled,
    lanEnabled: enabled,
    host: ui.host ?? '127.0.0.1',
    port,
    hasToken: Boolean(token),
    relayConnected,
    relayBaseUrl: relayBase,
    relayCode,
    lanUrls,
    pairingCodes,
  };
}

async function fetchSinglePeerNode(runner, peer) {
  const t0 = Date.now();
  let st = null;
  let tk = null;
  let cfg = null;
  let dc = null;
  let signin = null;
  try {
    const snap = await fetchPeerJson(runner, peer, '/api/node-snapshot', PEER_TIMEOUT_MS);
    st = snap?.status ?? null;
    tk = Array.isArray(snap?.tasks) ? { tasks: snap.tasks } : (snap?.tasks ?? { tasks: [] });
    cfg = snap?.config ?? null;
    dc = snap?.doctor ?? null;
    signin = snap?.signin ?? st?.signin ?? null;
  } catch (err) {
    const msg = String(err?.message ?? '');
    if (/HTTP 404|Not found/i.test(msg)) {
      [st, tk, cfg, dc] = await Promise.all([
        fetchPeerJson(runner, peer, '/api/status', PEER_TIMEOUT_MS),
        fetchPeerJson(runner, peer, '/api/tasks', PEER_TIMEOUT_MS),
        fetchPeerJson(runner, peer, '/api/config', PEER_TIMEOUT_MS).catch(() => null),
        fetchPeerJson(runner, peer, '/api/doctor', PEER_TIMEOUT_MS).catch(() => null),
      ]);
      signin = st?.signin ?? null;
    } else {
      throw err;
    }
  }
  const rttMs = Math.max(0, Date.now() - t0);
  return {
    id: peer.id,
    name: peer.name || st?.pc || peer.id,
    isLocal: false,
    online: true,
    stale: false,
    pending: false,
    disconnectKind: null,
    rttMs,
    lastSeenAt: new Date().toISOString(),
    url: peer.url,
    status: st,
    version: cfg?.version ?? { sha: null },
    doctor: dc,
    signin,
    accounts: st?.accounts ?? null,
    cliScores: st?.cliScores ?? {},
    projects: cfg?.projects ?? st?.projects ?? [],
    tasks: tk?.tasks ?? [],
    alerts: st?.alerts ?? dc?.alerts ?? [],
    conflicts: st?.conflicts ?? [],
  };
}

// Keep the last known projects and tasks, so a computer dropping off does not look like "nothing to do".
function makeOfflinePeerNode(peer, error, { pending = false, lastGood = null, disconnectKind = 'offline' } = {}) {
  const seen = lastGood ? new Date(lastGood.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const name = peer.name || peer.id;
  const isRelay = /^relay:\/\//i.test(String(peer?.url ?? ''));
  const alert = disconnectKind === 'key_mismatch'
    ? {
        level: 'bad',
        code: 'peer_key_mismatch',
        conclusion: isRelay ? `${name} 访问密钥不匹配，云隧道解密失败` : `${name} 访问密钥不匹配（认证被拒）`,
        action: `请在 ${name} 重新复制最新配对码，在「多机管理」里更新该节点`,
      }
    : disconnectKind === 'relay_timeout'
      ? {
          level: 'bad',
          code: 'node_offline',
          conclusion: `${name} 中继响应超时${seen ? `，任务显示的是 ${seen} 的情况` : ''}`,
          action: '云端中继或网络短暂波动，稍后会自动重连；若持续超时请检查目标节点网络与服务',
        }
      : {
          level: 'bad',
          code: 'node_offline',
          conclusion: `连不上 ${name}，它的任务显示的是 ${seen} 的情况`,
          action: '看看那台电脑是不是关机、睡眠或断网了；恢复后会自动更新',
        };
  return {
    id: peer.id,
    name,
    isLocal: false,
    online: false,
    stale: false,
    pending,
    disconnectKind: pending ? null : disconnectKind,
    lastSeenAt: lastGood?.node?.lastSeenAt ?? (lastGood ? new Date(lastGood.at).toISOString() : null),
    url: peer.url,
    error,
    status: null,
    version: null,
    doctor: null,
    signin: null,
    accounts: null,
    cliScores: lastGood?.node?.cliScores ?? {},
    projects: lastGood?.node.projects ?? [],
    tasks: lastGood?.node.tasks ?? [],
    alerts: (lastGood || disconnectKind === 'key_mismatch') ? [alert] : [],
    conflicts: [],
  };
}

export function refreshPeerCached(runner, peer, broadcast, {
  fetchNodeFn = fetchSinglePeerNode,
  nowFn = () => Date.now(),
  graceMs = STALE_GRACE_MS,
} = {}) {
  const bucket = getPeerCacheBucket(runner);
  const existingPromise = bucket.inflight.get(peer.id);
  if (existingPromise) return existingPromise;
  const p = fetchNodeFn(runner, peer)
    .then(node => {
      const now = nowFn();
      bucket.entries.set(peer.id, {
        node,
        lastGood: { node, at: now },
        fetchedAt: now,
        failCount: 0,
        nextRetryAt: 0,
      });
      broadcast?.({ type: 'fleet_updated', peerId: peer.id });
      return node;
    })
    .catch(err => {
      const now = nowFn();
      const prev = bucket.entries.get(peer.id);
      const failCount = (prev?.failCount ?? 0) + 1;
      const errMsg = err?.message ?? '离线';
      const disconnectKind = classifyPeerError(errMsg);
      if (disconnectKind !== 'key_mismatch' && prev?.lastGood && (now - prev.lastGood.at) < graceMs && failCount < 2) {
        const staleNode = {
          ...prev.lastGood.node,
          online: true,
          stale: true,
          rttMs: prev.lastGood.node.rttMs ?? null,
          lastSeenAt: prev.lastGood.node.lastSeenAt ?? new Date(prev.lastGood.at).toISOString(),
          disconnectKind,
          lastError: errMsg,
        };
        bucket.entries.set(peer.id, {
          node: staleNode,
          lastGood: prev.lastGood,
          fetchedAt: now,
          failCount,
          nextRetryAt: now + 5_000,
        });
        broadcast?.({ type: 'fleet_updated', peerId: peer.id });
        return staleNode;
      }
      const backoffMs = Math.min(MAX_BACKOFF_MS, 10_000 * failCount);
      const offlineNode = makeOfflinePeerNode(peer, errMsg, { lastGood: prev?.lastGood, disconnectKind });
      bucket.entries.set(peer.id, {
        node: offlineNode,
        lastGood: prev?.lastGood,
        fetchedAt: now,
        failCount,
        nextRetryAt: now + backoffMs,
      });
      broadcast?.({ type: 'fleet_updated', peerId: peer.id });
      return offlineNode;
    })
    .finally(() => {
      bucket.inflight.delete(peer.id);
    });
  bucket.inflight.set(peer.id, p);
  return p;
}

// Every project with its roles, across this computer and the paired ones. `complete` is false when a
// computer has never answered, so callers know the list may be missing something.
export async function listFleetProjects(runner, { waitMs = 6000 } = {}) {
  const projects = (runner?.config?.projects ?? []).map(p => ({ ...p, nodeId: 'local', nodeName: runner.config.pc ?? 'local' }));
  const peers = runner?.config?.ui?.peers ?? [];
  const bucket = getPeerCacheBucket(runner);
  await Promise.all(peers.filter(p => !bucket.entries.get(p.id)?.lastGood).map(p => Promise.race([
    refreshPeerCached(runner, p),
    new Promise(resolve => { setTimeout(resolve, waitMs).unref?.(); }),
  ])));
  let complete = true;
  for (const peer of peers) {
    const node = bucket.entries.get(peer.id)?.lastGood?.node;
    if (!node) { complete = false; continue; }
    for (const p of node.projects ?? []) projects.push({ ...p, nodeId: peer.id, nodeName: node.name });
  }
  return { projects, complete, nodeNames: [runner?.config?.pc, ...peers.flatMap(p => [p.id, p.name])].filter(Boolean) };
}

// Have the computers that work on a repository look at its task table now instead of waiting for the bell.
// direct: only those reached without a cloud server, which rings its own bell on every push.
export async function nudgePeers(runner, repo, { direct = false } = {}) {
  const { projects } = await listFleetProjects(runner, { waitMs: 5000 });
  const ids = new Set(projects.filter(p => p.repo === repo && p.nodeId !== 'local').map(p => p.nodeId));
  await Promise.all([...ids].map(async id => {
    const peer = runner?.getPeerWithSecret?.(id);
    if (peer && !(direct && isRelayPeerUrl(peer.url))) await callPeerTransport(runner, peer, '/api/control/resync', { method: 'POST', timeoutMs: 25_000 }).catch(() => {});
  }));
}

// Never mutate cached snapshots: the warning must disappear when a peer goes offline or changes its URL.
export function qualifyPeerAlert(alert, node) {
  const nodeId = node?.id ?? alert?.nodeId;
  const nodeName = node?.name ?? alert?.nodeName;
  let conclusion = alert?.conclusion;
  if (nodeId && nodeId !== 'local' && nodeName && typeof conclusion === 'string') {
    conclusion = conclusion.replace(/^(本机|这台电脑)/, `${nodeName} `);
  }
  return { ...alert, conclusion, nodeId, nodeName };
}

export function withWebhookAlerts(nodes) {
  const groups = new Map();
  for (const node of nodes) {
    if (!node.online) continue;
    for (const cli of node.doctor?.clis ?? []) {
      if (cli.disabled || cli.protocol !== 'webhook' || !/^[a-f0-9]{24}$/.test(cli.webhookHash ?? '')) continue;
      if (!groups.has(cli.webhookHash)) groups.set(cli.webhookHash, []);
      groups.get(cli.webhookHash).push({ node, name: cli.name });
    }
  }
  const warnings = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const places = group.map(({ node, name }) => node.name + ' / ' + name).join('、');
    for (const node of new Set(group.map(item => item.node))) {
      if (!warnings.has(node)) warnings.set(node, []);
      warnings.get(node).push({
        level: 'warn', code: 'webhook_duplicate',
        conclusion: '同一个 Bot 网址重复接入，可能同时收到多份任务：' + places,
        action: '在“AI 工具”中只保留一处启用，优先选实际干活的电脑',
      });
    }
  }
  return nodes.map(n => {
    const extra = warnings.get(n);
    if (!extra) return n;
    return { ...n, alerts: [...(n.alerts ?? []), ...extra],
      doctor: { ...n.doctor, alerts: [...(n.doctor.alerts ?? []), ...extra] } };
  });
}

export async function handlePeerRoutes(req, res, url, route, {
  loopback,
  runner,
  port,
  repoRoot,
  github,
  sendJson,
  readJsonBody,
  readRawBody,
  broadcast = null,
}) {
  // Remote-access & peer management APIs are strictly loopback-only.
  if (route === '/api/remote-access' && req.method === 'GET') {
    if (!loopback) return sendJson(res, 403, { error: '仅允许在本机浏览器管理远程访问设置' }), true;
    sendJson(res, 200, buildPairingPayload(runner, port));
    return true;
  }

  if (route === '/api/remote-access' && req.method === 'POST') {
    if (!loopback) return sendJson(res, 403, { error: '仅允许在本机浏览器管理远程访问设置' }), true;
    if (!runner?.setRemoteAccess) return sendJson(res, 400, { error: '当前模式不支持修改远程访问' }), true;
    const body = await readJsonBody(req);
    try {
      const relayOnly = Boolean(body?.relayOnly);
      runner.setRemoteAccess({ enabled: Boolean(body?.enabled), rotateToken: Boolean(body?.rotateToken), relayOnly });
      sendJson(res, 200, { ok: true, needsRestart: !relayOnly, ...buildPairingPayload(runner, port) });
    } catch (err) {
      sendJson(res, 400, { error: err?.message ?? '修改远程访问失败' });
    }
    return true;
  }

  if (route === '/api/peers' && req.method === 'POST') {
    if (!loopback) return sendJson(res, 403, { error: '只能在这台电脑自己的浏览器里添加电脑' }), true;
    if (!runner?.upsertPeer) return sendJson(res, 400, { error: '现在不能添加电脑' }), true;
    const body = await readJsonBody(req);
    try {
      let targetUrl = String(body?.url ?? '').trim().replace(/\/+$/, '');
      let targetToken = String(body?.token ?? '').trim();
      let targetName = String(body?.name ?? '').trim();
      if (body?.pairingCode && String(body.pairingCode).trim()) {
        const parsed = parsePeerPairingCode(body.pairingCode);
        targetUrl = parsed.url;
        if (parsed.token) targetToken = parsed.token;
        if (!targetName && parsed.name) targetName = parsed.name;
      }
      const isRelay = isRelayPeerUrl(targetUrl);
      if (!isRelay && !/^https?:\/\//i.test(targetUrl)) {
        sendJson(res, 400, { error: '请粘贴完整的配对码' });
        return true;
      }
      if (!targetToken) {
        const existing = (runner.config?.ui?.peers ?? []).find(p => p.url === targetUrl || p.id === body?.id);
        targetToken = existing?.token ?? '';
      }
      if (!targetToken) {
        sendJson(res, 400, { error: '配对码不完整，请重新复制' });
        return true;
      }
      let remoteStatus;
      try {
        const probe = await callPeerTransport(runner, { url: targetUrl, token: targetToken }, '/api/status', { method: 'GET', timeoutMs: isRelay ? 12_000 : 5000 });
        if (probe.status === 401) {
          sendJson(res, 400, { error: '访问密钥不正确，请重新从对方电脑复制最新配对码' });
          return true;
        }
        if (probe.status < 200 || probe.status >= 300) {
          sendJson(res, 400, { error: `那台电脑回应不正常（HTTP ${probe.status}）` });
          return true;
        }
        remoteStatus = JSON.parse(probe.bodyBuffer.toString('utf8') || '{}');
      } catch (err) {
        const hint = isRelay
          ? `连不上那台电脑，确认它开着、并且连的是同一个云服务器：${err?.message ?? '连接失败'}`
          : `连不上 ${targetUrl}。看看那台电脑开着没有、两台是不是连着同一个路由器；Windows 弹出防火墙提示时要点“允许”。那台电脑有几个配对码的，换一个试试`;
        sendJson(res, 400, { error: hint });
        return true;
      }
      const peer = runner.upsertPeer({
        id: body?.id,
        name: targetName || remoteStatus?.pc || '',
        url: targetUrl,
        token: targetToken,
      });
      invalidatePeerCache(runner, peer?.id);
      let githubAutoSynced = false;
      try {
        const localGh = await github.resolveToken?.();
        if (localGh?.token) {
          const ghCheck = await callPeerTransport(runner, peer, '/api/github/status', { method: 'GET', timeoutMs: 4500 });
          const ghData = ghCheck.status >= 200 && ghCheck.status < 300
            ? JSON.parse(ghCheck.bodyBuffer.toString('utf8') || '{}')
            : null;
          if (ghData && !ghData.loggedIn) {
            const syncRes = await callPeerTransport(runner, peer, '/api/github/login/token', {
              method: 'POST',
              body: { token: localGh.token },
              timeoutMs: 12_000,
            });
            githubAutoSynced = syncRes.status >= 200 && syncRes.status < 300;
          }
        }
      } catch { /* non-blocking best-effort auto-sync */ }
      broadcast?.({ type: 'fleet_updated', peerId: peer?.id });
      sendJson(res, 200, { ok: true, peer, remoteStatus, githubAutoSynced });
    } catch (err) {
      sendJson(res, 400, { error: err?.message ?? '没连上' });
    }
    return true;
  }

  if (route === '/api/peers' && req.method === 'DELETE') {
    if (!loopback) return sendJson(res, 403, { error: '只能在这台电脑自己的浏览器里移除' }), true;
    if (!runner?.removePeer) return sendJson(res, 400, { error: '现在不能移除' }), true;
    let id = url.searchParams.get('id') ?? '';
    if (!id) {
      const body = await readJsonBody(req);
      id = body?.id ?? '';
    }
    try {
      const removed = runner.removePeer(id);
      invalidatePeerCache(runner, id);
      sendJson(res, 200, { ok: true, ...removed });
    } catch (err) {
      sendJson(res, 400, { error: err?.message ?? '没移除成功' });
    }
    return true;
  }

  if (route === '/api/peers/sync-github' && req.method === 'POST') {
    if (!loopback) return sendJson(res, 403, { error: '只能在这台电脑自己的浏览器里同步' }), true;
    if (resolveEffectiveNodeRole(runner?.config ?? {}) === 'worker') {
      return sendJson(res, 403, { error: '这台是干活的电脑，请到主电脑上操作' }), true;
    }
    const body = await readJsonBody(req);
    const peerId = String(body?.peerId ?? '').trim();
    const local = await github.resolveToken?.();
    if (!local?.token) {
      sendJson(res, 400, { error: '本机尚未登录 GitHub，无法同步' });
      return true;
    }
    const allPeers = Array.isArray(runner?.config?.ui?.peers) ? runner.config.ui.peers : [];
    if (!peerId || peerId.toUpperCase() === 'ALL') {
      const results = await Promise.all(allPeers.map(async peer => {
        try {
          const r = await callPeerTransport(runner, peer, '/api/github/login/token', {
            method: 'POST',
            body: { token: local.token },
            timeoutMs: 12_000,
          });
          const data = JSON.parse(r.bodyBuffer.toString('utf8') || '{}');
          if (r.status < 200 || r.status >= 300) {
            return { peerId: peer.id, peerName: peer.name, ok: false, error: data.error || `HTTP ${r.status}` };
          }
          return { peerId: peer.id, peerName: peer.name, ok: true, username: data.username ?? null };
        } catch (err) {
          return { peerId: peer.id, peerName: peer.name, ok: false, error: err?.message ?? '连接失败' };
        }
      }));
      invalidatePeerCache(runner);
      broadcast?.({ type: 'auth_updated', target: 'peers_github' });
      sendJson(res, 200, {
        ok: true,
        total: allPeers.length,
        synced: results.filter(r => r.ok).length,
        results,
      });
      return true;
    }
    const peer = allPeers.find(p => p.id === peerId);
    if (!peer) return sendJson(res, 404, { error: '没有这台电脑' }), true;
    try {
      const r = await callPeerTransport(runner, peer, '/api/github/login/token', {
        method: 'POST',
        body: { token: local.token },
        timeoutMs: 12_000,
      });
      const data = JSON.parse(r.bodyBuffer.toString('utf8') || '{}');
      if (r.status < 200 || r.status >= 300) {
        sendJson(res, 400, { error: data.error || `那台电脑返回 HTTP ${r.status}` });
        return true;
      }
      invalidatePeerCache(runner, peer.id);
      broadcast?.({ type: 'auth_updated', target: 'peers_github', peerId: peer.id });
      sendJson(res, 200, {
        ok: true,
        peerId: peer.id,
        peerName: peer.name,
        username: data.username ?? null,
      });
    } catch (err) {
      sendJson(res, 400, { error: `同步到 ${peer.name} 失败：${err?.message ?? '连接失败'}` });
    }
    return true;
  }

  if (route === '/api/peers/sync-projects' && req.method === 'POST') {
    if (!loopback) return sendJson(res, 403, { error: '只能在这台电脑自己的浏览器里同步' }), true;
    if (resolveEffectiveNodeRole(runner?.config ?? {}) === 'worker') {
      return sendJson(res, 403, { error: '这台是干活的电脑，请到主电脑上操作' }), true;
    }
    const body = await readJsonBody(req);
    const hubProjects = Array.isArray(runner?.config?.projects) ? runner.config.projects : [];
    let sourceProjects = hubProjects;
    if (body?.repo && String(body.repo).trim()) {
      let targetRepo = String(body.repo).trim();
      try { targetRepo = normalizeRepoSlug(targetRepo); } catch { /* fall back to raw match */ }
      sourceProjects = hubProjects.filter(p => p.repo === targetRepo || p.repo === String(body.repo).trim());
      if (sourceProjects.length === 0) {
        sendJson(res, 404, { error: `这里还没有这个项目：${body.repo}` });
        return true;
      }
    }
    if (sourceProjects.length === 0) {
      sendJson(res, 200, { ok: true, projectsCount: 0, peersTotal: 0, peersOk: 0, results: [] });
      return true;
    }

    const allPeers = Array.isArray(runner?.config?.ui?.peers) ? runner.config.ui.peers : [];
    let targetPeers = allPeers;
    if (body?.peerId && String(body.peerId).trim()) {
      const pid = String(body.peerId).trim();
      targetPeers = allPeers.filter(p => p.id === pid);
      if (targetPeers.length === 0) {
        sendJson(res, 404, { error: `没有这台电脑：${pid}` });
        return true;
      }
    } else if (Array.isArray(body?.peerIds) && body.peerIds.length > 0) {
      const idSet = new Set(body.peerIds.map(x => String(x ?? '').trim()).filter(Boolean));
      targetPeers = allPeers.filter(p => idSet.has(p.id));
    }

    const results = await Promise.all(targetPeers.map(async peer => {
      try {
        const peerCfg = await fetchPeerJson(runner, peer, '/api/config', 8000);
        const peerProjects = Array.isArray(peerCfg?.projects) ? peerCfg.projects : [];
        const projResults = await Promise.all(sourceProjects.map(async hubProj => {
          const existing = peerProjects.find(p => p.repo === hubProj.repo);
          const preservedRoles = Array.isArray(existing?.roles) ? existing.roles : [];
          const expectedUrl = runner.codeStore?.urlOf?.(hubProj.repo);
          const unchanged = Boolean(
            body?.force !== true
            && existing
            && (existing.displayName ?? '') === (hubProj.displayName ?? '')
            && (existing.branch ?? 'dev') === (hubProj.branch ?? 'dev')
            && (existing.taskSource ?? 'markdown-plan') === (hubProj.taskSource ?? 'markdown-plan')
            && (!expectedUrl || existing.url === expectedUrl)
          );
          if (unchanged) {
            return {
              repo: hubProj.repo,
              action: 'unchanged',
              preservedRoles: preservedRoles.length,
              ok: true,
            };
          }
          try {
            await shareStore(runner, port, hubProj.repo, peer.id);
            const r = await callPeerTransport(runner, peer, '/api/config/project', {
              method: 'POST',
              body: {
                repo: hubProj.repo,
                displayName: hubProj.displayName ?? '',
                branch: hubProj.branch ?? 'dev',
                taskSource: hubProj.taskSource ?? 'markdown-plan',
                roles: preservedRoles,
              },
              timeoutMs: 25_000,
            });
            const data = JSON.parse(r.bodyBuffer.toString('utf8') || '{}');
            if (r.status < 200 || r.status >= 300) {
              return {
                repo: hubProj.repo,
                action: existing ? 'updated' : 'created',
                preservedRoles: preservedRoles.length,
                ok: false,
                error: data.error || `HTTP ${r.status}`,
              };
            }
            return {
              repo: hubProj.repo,
              action: existing ? 'updated' : 'created',
              preservedRoles: preservedRoles.length,
              ok: true,
            };
          } catch (err) {
            return {
              repo: hubProj.repo,
              action: existing ? 'updated' : 'created',
              preservedRoles: preservedRoles.length,
              ok: false,
              error: err?.message ?? '请求失败',
            };
          }
        }));
        if (projResults.some(p => p.ok && p.action !== 'unchanged')) {
          rereadAfterChange(runner, peer, broadcast);
        }
        return {
          peerId: peer.id,
          peerName: peer.name,
          ok: projResults.every(p => p.ok),
          projects: projResults,
          ...(projResults.every(p => p.ok) ? {} : {
            error: `${peer.name} 上没加成功：${projResults.filter(p => !p.ok).map(p => `${sourceProjects.find(s => s.repo === p.repo)?.displayName || p.repo}（${p.error}）`).join('；')}`,
          }),
        };
      } catch (err) {
        return {
          peerId: peer.id,
          peerName: peer.name,
          ok: false,
          projects: [],
          error: `连不上 ${peer.name}：${err?.message ?? '连接失败'}`,
        };
      }
    }));

    const peersOk = results.filter(r => r.ok).length;
    runner?._writeAudit?.({
      event: 'peers_sync_projects',
      repo: body?.repo ? String(body.repo).trim() : '*',
      projectsCount: sourceProjects.length,
      peersTotal: targetPeers.length,
      peersOk,
      source: String(req.headers['x-af-source'] || 'ui'),
    });
    sendJson(res, 200, {
      ok: true,
      projectsCount: sourceProjects.length,
      peersTotal: targetPeers.length,
      peersOk,
      results,
    });
    return true;
  }

  if (route === '/api/fleet/overview' && req.method === 'GET') {
    const localSnap = runner?.getSnapshot?.() ?? {
      pc: 'local', paused: false, triggerMode: 'direct', triggerState: 'IDLE',
      activeRuns: [], activeClaims: [], conflicts: [], tasks: [], doctor: null, projects: [],
    };
    const localCfg = runner?.getSanitizedConfig?.() ?? { pc: localSnap.pc, projects: [] };
    const localNode = {
      id: 'local',
      name: localSnap.pc ?? 'local',
      isLocal: true,
      online: true,
      url: '',
      status: {
        pc: localSnap.pc,
        paused: localSnap.paused,
        triggerMode: localSnap.triggerMode,
        triggerState: localSnap.triggerState,
        recentEvents: localSnap.recentEvents ?? [],
        memory: localSnap.memory ?? {},
        activeRuns: localSnap.activeRuns,
        capabilities: localSnap.capabilities,
        slots: localSnap.slots,
        counts: countTasks(localSnap.tasks, localSnap.activeRuns),
      },
      version: repoRoot ? getRepoVersion(repoRoot) : { isGit: false, sha: null },
      doctor: localSnap.doctor,
      signin: runner?.getSigninStatus?.() ?? localSnap.signin ?? null,
      accounts: runner?.getAccountsSummary?.() ?? localSnap.accounts ?? null,
      cliScores: localSnap.cliScores ?? {},
      projects: localCfg.projects ?? [],
      tasks: localSnap.tasks,
      alerts: [...(localSnap.alerts ?? []), ...(localSnap.doctor?.alerts ?? [])],
      conflicts: localSnap.conflicts ?? [],
    };

    const peers = runner?.config?.ui?.peers ?? [];
    const fresh = url.searchParams.get('fresh') === '1';
    const bucket = getPeerCacheBucket(runner);
    const now = Date.now();
    const peerResults = await Promise.all(
      peers.map(async peer => {
        // What we remember from before a change is no longer true, so wait a moment for the new reading.
        const changed = bucket.changed.get(peer.id);
        const before = bucket.entries.get(peer.id);
        if (changed && before) return (await within(changed, CHANGED_WAIT_MS)) ?? before.node;
        if (fresh) {
          return await refreshPeerCached(runner, peer, broadcast);
        }
        const entry = bucket.entries.get(peer.id);
        if (entry) {
          const isStale = (now - entry.fetchedAt) >= PEER_TTL_MS;
          if (isStale && now >= entry.nextRetryAt) {
            refreshPeerCached(runner, peer, broadcast).catch(() => {});
          }
          return entry.node;
        }
        const node = await within(refreshPeerCached(runner, peer, broadcast), COLD_WAIT_BUDGET_MS);
        return node ?? makeOfflinePeerNode(peer, '连接探测中...', { pending: true });
      })
    );

    const nodes = withWebhookAlerts([localNode, ...peerResults]);
    if (runner) catchUp(runner, nodes);
    const alerts = [];
    const conflicts = [];
    for (const n of nodes) {
      for (const a of n.alerts ?? []) {
        alerts.push(qualifyPeerAlert(a, n));
      }
      for (const c of n.conflicts ?? []) {
        conflicts.push({ ...c, nodeId: n.id, nodeName: n.name });
      }
    }
    const mergedTasks = mergeFleetTasks(nodes);
    const counts = {
      nodesTotal: nodes.length,
      nodesOnline: nodes.filter(n => n.online).length,
      ...countTasks(mergedTasks, nodes.flatMap(n => n.status?.activeRuns ?? [])),
    };
    sendJson(res, 200, {
      nodes: nodes.map(({ tasks: _t, alerts: _a, conflicts: _c, ...rest }) => rest),
      tasks: mergedTasks,
      alerts,
      conflicts,
      counts,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  if (route.startsWith('/api/node/')) {
    if (!loopback) return sendJson(res, 403, { error: '不能通过这台电脑再转到别的电脑' }), true;
    const rest = route.slice('/api/node/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return sendJson(res, 400, { error: '地址不对' }), true;
    const peerId = decodeURIComponent(rest.slice(0, slashIdx));
    const subPath = rest.slice(slashIdx);
    if (
      !(subPath === '/healthz' || subPath.startsWith('/api/')) ||
      subPath.startsWith('/api/node/') ||
      subPath.startsWith('/api/peers') ||
      subPath.startsWith('/api/remote-access') ||
      subPath.startsWith('/api/store/') || // answers with a key, which no page may see
      subPath.startsWith('/api/fleet/')
    ) {
      sendJson(res, 403, { error: '不允许代理此路径' });
      return true;
    }
    const peer = runner?.getPeerWithSecret?.(peerId);
    if (!peer) return sendJson(res, 404, { error: `没有这台电脑：${peerId}` }), true;
    try {
      const targetPath = `${subPath}${url.search}`;
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const rawBody = hasBody ? await readRawBody(req) : null;
      if (subPath === '/api/config/project' && req.method === 'POST') await shareStore(runner, port, repoIn(rawBody), peerId);
      const timeoutMs = subPath.startsWith('/api/control/upgrade')
        ? 120_000
        : (subPath.startsWith('/api/config/adapter/smoke') || subPath.startsWith('/api/accounts/check') || subPath === '/api/config/adapter/info' || subPath.startsWith('/api/config/project') || subPath === '/api/accounts/refresh')
          ? 100_000
          : 20_000;
      const upstream = await callPeerTransport(runner, peer, targetPath, {
        method: req.method,
        rawBody: hasBody && rawBody?.length ? rawBody : null,
        contentType: hasBody ? (req.headers['content-type'] ?? 'application/json') : null,
        timeoutMs,
      });
      if (hasBody && upstream.status < 400) rereadAfterChange(runner, peer, broadcast);
      res.writeHead(upstream.status, {
        'Content-Type': upstream.contentType,
        'Cache-Control': 'no-store',
      });
      res.end(upstream.bodyBuffer);
    } catch (err) {
      sendJson(res, 502, { error: `连不上 ${peer.name}：${err?.message ?? '网络错误'}` });
    }
    return true;
  }

  return false;
}
