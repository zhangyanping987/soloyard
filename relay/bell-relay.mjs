#!/usr/bin/env node
// Zero-trust dumb relay server (bell-relay).
// Responsibilities:
//   1. Receive signed GitHub push webhooks (or minimal Actions re-notifications) via POST /gh-hook.
//   2. Persist ONLY (seq, repo, sha, ts) in SQLite WAL (or pure-JS fallback).
//   3. Broadcast SSE events to authenticated local workers with Last-Event-ID replay & RESYNC_REQUIRED.
//   4. Track post-consumption ACKs via POST /ack, retry unacked events (90s -> 3m -> 10m), expose lag on /status.
//   5. Expose /healthz and /metrics (Prometheus & JSON).
// Holds ZERO GitHub tokens, ZERO source code, ZERO task content, ZERO SSH keys.
import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRelayStore } from './store.mjs';

const MAX_REPLAY = 50;
const RETRY_DELAYS_MS = [90_000, 180_000, 600_000];
const LAG_THRESHOLD_MS = 15 * 60_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_RPC = 64;

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyHmacSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(expected, signatureHeader);
}

export function parseNodeTokens(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  const trimmed = String(raw).trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const out = {};
  for (const pair of trimmed.split(',')) {
    const idx = pair.indexOf(':');
    if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return out;
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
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
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function bearerToken(req) {
  const auth = req.headers.authorization ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function formatSseEvent(event) {
  return `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`;
}

function formatResync(latestSeq) {
  return `event: resync\ndata: ${JSON.stringify({ type: 'RESYNC_REQUIRED', latestSeq })}\n\n`;
}

export async function createRelayServer(options = {}) {
  const webhookSecret = options.webhookSecret ?? process.env.WEBHOOK_SECRET ?? '';
  const nodeTokens = parseNodeTokens(options.nodeTokens ?? process.env.NODE_TOKENS ?? '');
  const statusToken = options.statusToken ?? process.env.STATUS_TOKEN ?? '';
  const dbPath = options.dbPath ?? process.env.RELAY_DB ?? path.join(process.cwd(), 'bell-relay.db');
  // One relay serves projects that work on different branches.
  const targetBranches = String(options.targetBranch ?? process.env.TARGET_BRANCH ?? 'dev,main').split(/[,\s]+/).filter(Boolean);
  const pingIntervalMs = options.pingIntervalMs ?? 25_000;
  const retryTickMs = options.retryTickMs ?? 15_000;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const lagThresholdMs = options.lagThresholdMs ?? LAG_THRESHOLD_MS;
  const store = options.store ?? await createRelayStore(dbPath);

  const startedAt = Date.now();
  const clients = new Map(); // nodeId -> Set<res>
  const pendingRpcs = new Map(); // reqId -> { to, timer, resolve, reject }
  const heartbeats = new Map(); // nodeId -> { box, at } (opaque E2EE ciphertext only)
  const MAX_HEARTBEAT_BYTES = 64 * 1024;
  const MAX_HEARTBEATS = 128;
  const metrics = {
    webhooksReceived: 0,
    webhooksRejected: 0,
    webhooksDuplicate: 0,
    eventsEmitted: 0,
    acksReceived: 0,
    resyncsSent: 0,
    retriesSent: 0,
    rpcForwarded: 0,
    rpcCompleted: 0,
    rpcTimeouts: 0,
    heartbeatsReceived: 0,
  };

  function authNode(req, nodeId) {
    if (!nodeId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(nodeId)) return false;
    const expected = nodeTokens[nodeId];
    if (!expected) return false;
    return safeEqual(bearerToken(req), expected);
  }

  function authAnyNode(req) {
    const tok = bearerToken(req);
    if (!tok) return false;
    return Object.values(nodeTokens).some(expected => expected && safeEqual(tok, expected));
  }

  function pushToNode(nodeId, frame) {
    const set = clients.get(nodeId);
    if (!set || set.size === 0) return false;
    let delivered = false;
    for (const res of set) {
      if (!res.writableEnded) {
        res.write(frame);
        delivered = true;
      }
    }
    return delivered;
  }

  function broadcastEvent(event) {
    const frame = formatSseEvent(event);
    const now = Date.now();
    for (const [nodeId, set] of clients) {
      if (set.size > 0 && pushToNode(nodeId, frame)) {
        store.markUnacked(nodeId, now, false);
        metrics.eventsEmitted++;
      }
    }
  }

  function replayForNode(nodeId, res, afterSeq) {
    const latestSeq = store.getLatestSeq();
    const minSeq = store.getMinSeq();
    if (latestSeq <= afterSeq) return;
    const prunedGap = minSeq !== null && afterSeq > 0 && afterSeq + 1 < minSeq;
    const pending = store.getEventsAfter(afterSeq, MAX_REPLAY + 1);
    if (prunedGap || pending.length > MAX_REPLAY) {
      res.write(formatResync(latestSeq));
      store.markUnacked(nodeId, Date.now(), false);
      metrics.resyncsSent++;
      return;
    }
    for (const ev of pending) {
      res.write(formatSseEvent(ev));
      metrics.eventsEmitted++;
    }
    if (pending.length > 0) store.markUnacked(nodeId, Date.now(), false);
  }

  function buildStatus() {
    const now = Date.now();
    const latestSeq = store.getLatestSeq();
    const cursors = store.listCursors();
    const nodes = cursors.map(c => {
      const online = (clients.get(c.node_id)?.size ?? 0) > 0;
      const lagSeq = Math.max(0, latestSeq - c.ack_seq);
      const unackedMs = c.unacked_since ? now - c.unacked_since : 0;
      const lagging = lagSeq > 0 && unackedMs >= lagThresholdMs;
      return {
        nodeId: c.node_id,
        online,
        ackSeq: c.ack_seq,
        lagSeq,
        unackedMs,
        retryCount: c.retry_count,
        lagging,
        lastSeen: c.last_seen,
      };
    });
    return {
      ok: true,
      store: store.kind,
      latestSeq,
      connectedNodes: [...clients.entries()].filter(([, s]) => s.size > 0).length,
      uptimeSec: Math.round((now - startedAt) / 1000),
      nodes,
      metrics,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname;

      if (route === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, store: store.kind, latestSeq: store.getLatestSeq() });
      }

      if (route === '/metrics' && req.method === 'GET') {
        if (!statusToken || !safeEqual(bearerToken(req), statusToken)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        const status = buildStatus();
        if (url.searchParams.get('format') === 'json') return sendJson(res, 200, status);
        const lines = [
          '# HELP bell_relay_latest_seq Latest event sequence number',
          '# TYPE bell_relay_latest_seq gauge',
          `bell_relay_latest_seq ${status.latestSeq}`,
          '# HELP bell_relay_connected_nodes Number of connected SSE worker nodes',
          '# TYPE bell_relay_connected_nodes gauge',
          `bell_relay_connected_nodes ${status.connectedNodes}`,
          '# HELP bell_relay_webhooks_total Total accepted webhooks',
          '# TYPE bell_relay_webhooks_total counter',
          `bell_relay_webhooks_total ${metrics.webhooksReceived}`,
          '# HELP bell_relay_webhooks_rejected_total Total rejected webhooks',
          '# TYPE bell_relay_webhooks_rejected_total counter',
          `bell_relay_webhooks_rejected_total ${metrics.webhooksRejected}`,
          '# HELP bell_relay_acks_total Total post-consumption ACKs received',
          '# TYPE bell_relay_acks_total counter',
          `bell_relay_acks_total ${metrics.acksReceived}`,
          '# HELP bell_relay_resyncs_total Total RESYNC_REQUIRED frames emitted',
          '# TYPE bell_relay_resyncs_total counter',
          `bell_relay_resyncs_total ${metrics.resyncsSent}`,
          '# HELP bell_relay_rpc_forwarded_total Total E2E encrypted RPC requests forwarded',
          '# TYPE bell_relay_rpc_forwarded_total counter',
          `bell_relay_rpc_forwarded_total ${metrics.rpcForwarded}`,
          '# HELP bell_relay_rpc_completed_total Total E2E encrypted RPC replies delivered',
          '# TYPE bell_relay_rpc_completed_total counter',
          `bell_relay_rpc_completed_total ${metrics.rpcCompleted}`,
          '# HELP bell_relay_rpc_timeouts_total Total E2E encrypted RPC requests timed out',
          '# TYPE bell_relay_rpc_timeouts_total counter',
          `bell_relay_rpc_timeouts_total ${metrics.rpcTimeouts}`,
        ];
        for (const n of status.nodes) {
          lines.push(`bell_relay_node_lag_seq{node="${n.nodeId}"} ${n.lagSeq}`);
          lines.push(`bell_relay_node_online{node="${n.nodeId}"} ${n.online ? 1 : 0}`);
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        return res.end(lines.join('\n') + '\n');
      }

      if (route === '/status' && req.method === 'GET') {
        if (!statusToken || !safeEqual(bearerToken(req), statusToken)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        return sendJson(res, 200, buildStatus());
      }

      if (route === '/gh-hook' && req.method === 'POST') {
        const raw = await readRawBody(req);
        const sig = req.headers['x-hub-signature-256'];
        if (!verifyHmacSignature(raw, sig, webhookSecret)) {
          metrics.webhooksRejected++;
          return sendJson(res, 403, { error: 'Invalid signature' });
        }
        const deliveryId = String(req.headers['x-github-delivery'] ?? '').trim();
        if (deliveryId && store.hasDelivery(deliveryId)) {
          metrics.webhooksDuplicate++;
          return sendJson(res, 200, { ok: true, duplicate: true, reason: 'delivery' });
        }
        let payload;
        try {
          payload = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }

        // Accept either native GitHub push webhook OR minimal signed { repo, sha } re-notification
        let repo = '';
        let sha = '';
        if (payload.repository?.full_name || payload.repository?.name) {
          const ref = String(payload.ref ?? '');
          if (ref && !targetBranches.some(b => ref === `refs/heads/${b}`)) {
            if (deliveryId) store.recordDelivery(deliveryId);
            return sendJson(res, 200, { ok: true, ignored: true, reason: `ref:${ref}` });
          }
          repo = String(payload.repository.full_name || payload.repository.name);
          sha = String(payload.after ?? '');
        } else if (typeof payload.repo === 'string' && typeof payload.sha === 'string') {
          repo = payload.repo;
          sha = payload.sha;
        }
        if (!repo || !sha || /^0+$/.test(sha)) {
          return sendJson(res, 200, { ok: true, ignored: true, reason: 'no_repo_or_sha' });
        }
        if (deliveryId) store.recordDelivery(deliveryId);
        const { event, duplicate } = store.appendEvent(repo, sha);
        metrics.webhooksReceived++;
        if (duplicate) {
          metrics.webhooksDuplicate++;
          return sendJson(res, 200, { ok: true, duplicate: true, seq: event.seq });
        }
        broadcastEvent(event);
        return sendJson(res, 202, { ok: true, duplicate: false, seq: event.seq });
      }

      if (route === '/events' && req.method === 'GET') {
        const nodeId = url.searchParams.get('node') ?? '';
        if (!authNode(req, nodeId)) {
          return sendJson(res, 401, { error: 'Unauthorized node' });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        store.touchNode(nodeId);
        if (!clients.has(nodeId)) clients.set(nodeId, new Set());
        clients.get(nodeId).add(res);

        const headerId = req.headers['last-event-id'];
        const cur = store.getCursor(nodeId);
        const afterSeq = headerId != null && /^\d+$/.test(String(headerId))
          ? Math.max(Number(headerId), cur.ack_seq)
          : cur.ack_seq;
        replayForNode(nodeId, res, afterSeq);

        const cleanup = () => {
          const set = clients.get(nodeId);
          if (set) {
            set.delete(res);
            if (set.size === 0) {
              clients.delete(nodeId);
              for (const [reqId, entry] of pendingRpcs) {
                if (entry.to === nodeId) {
                  clearTimeout(entry.timer);
                  pendingRpcs.delete(reqId);
                  entry.reject(Object.assign(new Error('Target node disconnected'), { status: 502 }));
                }
              }
            }
          }
        };
        req.on('close', cleanup);
        req.on('error', cleanup);
        return;
      }

      if (route === '/ack' && req.method === 'POST') {
        const raw = await readRawBody(req, 64 * 1024);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        const nodeId = String(body.node_id ?? body.nodeId ?? '').trim();
        const seq = Number(body.seq);
        if (!authNode(req, nodeId)) {
          return sendJson(res, 401, { error: 'Unauthorized node' });
        }
        if (!Number.isInteger(seq) || seq < 0) {
          return sendJson(res, 400, { error: 'Invalid seq' });
        }
        const updated = store.ackNode(nodeId, seq);
        metrics.acksReceived++;
        return sendJson(res, 200, { ok: true, ackSeq: updated.ack_seq });
      }

      if (route === '/rpc' && req.method === 'POST') {
        const raw = await readRawBody(req, MAX_BODY_BYTES);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        const from = String(body?.from ?? '').trim();
        const to = String(body?.to ?? '').trim();
        const box = body?.box;
        if (!authNode(req, from)) {
          return sendJson(res, 401, { error: 'Unauthorized node' });
        }
        if (!to || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(to) || !box || typeof box !== 'object') {
          return sendJson(res, 400, { error: 'Invalid RPC request payload' });
        }
        if ((clients.get(to)?.size ?? 0) === 0) {
          return sendJson(res, 502, { error: `Target node "${to}" is offline on relay` });
        }
        if (pendingRpcs.size >= MAX_PENDING_RPC) {
          return sendJson(res, 429, { error: 'Relay RPC queue full' });
        }
        const reqId = typeof body?.reqId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(body.reqId)
          ? body.reqId
          : crypto.randomUUID();
        if (pendingRpcs.has(reqId)) {
          return sendJson(res, 409, { error: 'Duplicate reqId' });
        }
        const timeoutMs = Math.min(115_000, Math.max(1000, Number(body?.timeoutMs ?? 20_000) || 20_000));
        const frame = `event: rpc\ndata: ${JSON.stringify({ reqId, from, box })}\n\n`;

        const replyBox = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingRpcs.delete(reqId);
            metrics.rpcTimeouts++;
            reject(Object.assign(new Error('Target node RPC timeout'), { status: 504 }));
          }, timeoutMs);
          timer.unref?.();
          pendingRpcs.set(reqId, { to, timer, resolve, reject });
          if (!pushToNode(to, frame)) {
            clearTimeout(timer);
            pendingRpcs.delete(reqId);
            reject(Object.assign(new Error(`Target node "${to}" is offline on relay`), { status: 502 }));
            return;
          }
          metrics.rpcForwarded++;
        });
        return sendJson(res, 200, { ok: true, reqId, box: replyBox });
      }

      if (route === '/rpc-reply' && req.method === 'POST') {
        const raw = await readRawBody(req, MAX_BODY_BYTES);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        const nodeId = String(body?.node_id ?? body?.nodeId ?? '').trim();
        const reqId = String(body?.reqId ?? '').trim();
        const box = body?.box;
        if (!authNode(req, nodeId)) {
          return sendJson(res, 401, { error: 'Unauthorized node' });
        }
        if (!reqId || !box || typeof box !== 'object') {
          return sendJson(res, 400, { error: 'Invalid RPC reply payload' });
        }
        const entry = pendingRpcs.get(reqId);
        if (!entry) {
          return sendJson(res, 404, { error: 'RPC request not found or expired' });
        }
        if (entry.to !== nodeId) {
          return sendJson(res, 403, { error: 'RPC reply node mismatch' });
        }
        clearTimeout(entry.timer);
        pendingRpcs.delete(reqId);
        metrics.rpcCompleted++;
        entry.resolve(box);
        return sendJson(res, 200, { ok: true });
      }

      if (route === '/heartbeat' && req.method === 'POST') {
        const raw = await readRawBody(req, MAX_HEARTBEAT_BYTES);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        const nodeId = String(body?.node_id ?? body?.nodeId ?? '').trim();
        const box = body?.box;
        if (!authNode(req, nodeId)) {
          return sendJson(res, 401, { error: 'Unauthorized node' });
        }
        if (!box || typeof box !== 'object') {
          return sendJson(res, 400, { error: 'Invalid heartbeat payload' });
        }
        if (!heartbeats.has(nodeId) && heartbeats.size >= MAX_HEARTBEATS) {
          const oldestKey = heartbeats.keys().next().value;
          if (oldestKey !== undefined) heartbeats.delete(oldestKey);
        }
        const at = Date.now();
        heartbeats.set(nodeId, { box, at });
        metrics.heartbeatsReceived++;
        return sendJson(res, 200, { ok: true, at });
      }

      if (route === '/heartbeat' && req.method === 'GET') {
        if (!authAnyNode(req)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        const nodeId = String(url.searchParams.get('node') ?? '').trim();
        if (!nodeId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(nodeId)) {
          return sendJson(res, 400, { error: 'Invalid node id' });
        }
        const entry = heartbeats.get(nodeId);
        if (!entry) {
          return sendJson(res, 404, { ok: false, error: 'no_heartbeat' });
        }
        return sendJson(res, 200, { ok: true, node: nodeId, box: entry.box, at: entry.at });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err?.status ?? 500;
      if (!res.headersSent) sendJson(res, status, { error: err?.message ?? 'Internal error' });
    }
  });

  const pingTimer = setInterval(() => {
    for (const set of clients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.write(': ping\n\n');
      }
    }
  }, pingIntervalMs);
  pingTimer.unref();

  const retryTimer = setInterval(() => {
    const now = Date.now();
    const latestSeq = store.getLatestSeq();
    for (const [nodeId, set] of clients) {
      if (set.size === 0) continue;
      const cur = store.getCursor(nodeId);
      if (cur.ack_seq >= latestSeq) continue;
      const delay = retryDelaysMs[Math.min(cur.retry_count, retryDelaysMs.length - 1)];
      if (!cur.unacked_since || now - cur.unacked_since < delay) continue;
      const pending = store.getEventsAfter(cur.ack_seq, MAX_REPLAY + 1);
      if (pending.length > MAX_REPLAY) {
        pushToNode(nodeId, formatResync(latestSeq));
        metrics.resyncsSent++;
      } else {
        for (const ev of pending) pushToNode(nodeId, formatSseEvent(ev));
      }
      store.markUnacked(nodeId, now, true);
      metrics.retriesSent++;
    }
  }, retryTickMs);
  retryTimer.unref();

  const pruneTimer = setInterval(() => store.prune(), 6 * 60 * 60_000);
  pruneTimer.unref();

  return {
    server,
    store,
    buildStatus,
    listen(port = Number(process.env.RELAY_PORT ?? 8787), host = process.env.RELAY_HOST ?? '127.0.0.1') {
      return new Promise(resolve => server.listen(port, host, () => resolve(server.address())));
    },
    async close() {
      clearInterval(pingTimer);
      clearInterval(retryTimer);
      clearInterval(pruneTimer);
      for (const [reqId, entry] of pendingRpcs) {
        clearTimeout(entry.timer);
        entry.reject(Object.assign(new Error('Relay shutting down'), { status: 503 }));
        pendingRpcs.delete(reqId);
      }
      for (const set of clients.values()) {
        for (const res of set) {
          try { res.end(); } catch { /* already closed */ }
        }
      }
      clients.clear();
      await new Promise(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const relay = await createRelayServer();
  const addr = await relay.listen();
  console.log(`bell-relay listening on http://${addr.address}:${addr.port} (store: ${relay.store.kind})`);
}
