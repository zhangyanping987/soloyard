// Zero-trust SSE trigger (bell-sse):
//   - Connects outbound to bell-relay GET /events?node=<pc> with Last-Event-ID.
//   - Debounces rapid changes per repo (default 30s).
//   - Invokes onChange(payload) and ONLY sends POST /ack AFTER onChange succeeds.
//   - Handles RESYNC_REQUIRED frames cleanly.
//   - Degrades automatically to low-frequency fallback callback after 5 min continuous disconnect,
//     switching immediately back to RELAY_CONNECTED upon reconnect.
import http from 'node:http';
import https from 'node:https';
import { readJsonSafe, writeJsonAtomic } from '../lib/state.mjs';

export class BellSseTrigger {
  constructor({
    pc,
    url,
    ackUrl,
    token,
    cursorFile,
    debounceMs = 30_000,
    degradeAfterMs = 5 * 60_000,
    degradedPollMs = 10 * 60_000,
    safetySyncMs = 5 * 60_000,
    streamIdleTimeoutMs = 90_000,
    jitterRatio = 0.25,
    onChange,
    onResync,
    onRpc,
    onStateChange,
  }) {
    this.pc = pc;
    this.url = url;
    this.ackUrl = ackUrl ?? url.replace(/\/events(\?.*)?$/, '/ack');
    this.rpcReplyUrl = url.replace(/\/events(\?.*)?$/, '/rpc-reply');
    this.heartbeatUrl = url.replace(/\/events(\?.*)?$/, '/heartbeat');
    this.token = token;
    this.cursorFile = cursorFile;
    this.debounceMs = debounceMs;
    this.degradeAfterMs = degradeAfterMs;
    this.degradedPollMs = degradedPollMs;
    this.safetySyncMs = safetySyncMs;
    this.streamIdleTimeoutMs = streamIdleTimeoutMs;
    this.jitterRatio = Math.max(0, Math.min(0.5, Number(jitterRatio ?? 0.25)));
    this.onChange = onChange;
    this.onResync = onResync;
    this.onRpc = onRpc;
    this.onStateChange = onStateChange;

    this.state = 'CONNECTING'; // CONNECTING | RELAY_CONNECTED | RELAY_DEGRADED | STOPPED
    this.lastAckSeq = Number(readJsonSafe(cursorFile, { ackSeq: 0 }).ackSeq ?? 0);
    this.disconnectedSince = Date.now();
    this.lastDataAt = Date.now();
    this.stopped = false;
    this.req = null;
    this.reconnectTimer = null;
    this.degradeTimer = null;
    this.safetyTimer = null;
    this.idleTimer = null;
    this.backoffMs = 1000;
    this.pendingByRepo = new Map(); // repo -> { timer, maxSeq, sha }
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  _saveAck(seq) {
    if (seq > this.lastAckSeq) {
      this.lastAckSeq = seq;
      if (this.cursorFile) writeJsonAtomic(this.cursorFile, { ackSeq: seq, updatedAt: new Date().toISOString() });
    }
  }

  async sendAck(seq) {
    if (!Number.isInteger(seq) || seq <= 0) return false;
    const body = JSON.stringify({ node_id: this.pc, seq });
    try {
      const target = new URL(this.ackUrl);
      const mod = target.protocol === 'https:' ? https : http;
      const ok = await new Promise(resolve => {
        const r = mod.request(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.token}`,
          },
          timeout: 15_000,
        }, res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        });
        r.on('error', () => resolve(false));
        r.on('timeout', () => { r.destroy(); resolve(false); });
        r.end(body);
      });
      if (ok) this._saveAck(seq);
      return ok;
    } catch {
      return false;
    }
  }

  async sendRpcReply(reqId, box) {
    if (!reqId || !box) return false;
    const body = JSON.stringify({ node_id: this.pc, reqId, box });
    try {
      const target = new URL(this.rpcReplyUrl);
      const mod = target.protocol === 'https:' ? https : http;
      return await new Promise(resolve => {
        const r = mod.request(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.token}`,
          },
          timeout: 15_000,
        }, res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        });
        r.on('error', () => resolve(false));
        r.on('timeout', () => { r.destroy(); resolve(false); });
        r.end(body);
      });
    } catch {
      return false;
    }
  }

  _scheduleDebounced(event) {
    const repo = event.repo;
    const existing = this.pendingByRepo.get(repo);
    if (existing) clearTimeout(existing.timer);
    const maxSeq = Math.max(existing?.maxSeq ?? 0, Number(event.seq ?? 0));
    const timer = setTimeout(async () => {
      this.pendingByRepo.delete(repo);
      try {
        await this.onChange?.({ repo, sha: event.sha, seq: maxSeq });
        await this.sendAck(maxSeq);
      } catch {
        // Do NOT ACK on failure so relay retries cleanly!
      }
    }, this.debounceMs);
    timer.unref?.();
    this.pendingByRepo.set(repo, { timer, maxSeq, sha: event.sha });
  }

  _handleSseFrame(rawFrame) {
    let eventName = 'message';
    let id = null;
    const dataLines = [];
    for (const line of rawFrame.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let data;
    try { data = JSON.parse(dataLines.join('\n')); } catch { return; }

    if (eventName === 'resync' || data?.type === 'RESYNC_REQUIRED') {
      const latestSeq = Number(data.latestSeq ?? 0);
      Promise.resolve(this.onResync?.({ latestSeq }))
        .then(() => this.sendAck(latestSeq))
        .catch(() => {});
      return;
    }
    if (eventName === 'rpc' && data?.reqId && data?.box) {
      Promise.resolve(this.onRpc?.({
        reqId: data.reqId,
        from: data.from,
        box: data.box,
        sendReply: replyBox => this.sendRpcReply(data.reqId, replyBox),
      })).catch(() => {});
      return;
    }
    if (eventName === 'change' && data?.repo && data?.sha) {
      const seq = Number(data.seq ?? id ?? 0);
      this._scheduleDebounced({ repo: data.repo, sha: data.sha, seq });
    }
  }

  _ensureDegradeLoop() {
    if (this.degradeTimer) return;
    this.degradeTimer = setInterval(() => {
      if (this.stopped || this.state === 'RELAY_CONNECTED') return;
      if (Date.now() - this.disconnectedSince >= this.degradeAfterMs) {
        this._setState('RELAY_DEGRADED');
        Promise.resolve(this.onResync?.({ reason: 'relay_degraded' })).catch(() => {});
      }
    }, Math.min(this.degradedPollMs, 60_000));
    this.degradeTimer.unref?.();
  }

  _ensureSafetyLoop() {
    if (this.safetyTimer || !(this.safetySyncMs > 0)) return;
    this.safetyTimer = setInterval(() => {
      if (this.stopped || this.state !== 'RELAY_CONNECTED') return;
      Promise.resolve(this.onResync?.({ reason: 'safety_sync' })).catch(() => {});
    }, this.safetySyncMs);
    this.safetyTimer.unref?.();
  }

  async sendHeartbeat(box) {
    if (!box || typeof box !== 'object') return false;
    const body = JSON.stringify({ node_id: this.pc, box });
    try {
      const target = new URL(this.heartbeatUrl);
      const mod = target.protocol === 'https:' ? https : http;
      return await new Promise(resolve => {
        const r = mod.request(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.token}`,
          },
          timeout: 10_000,
        }, res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        });
        r.on('error', () => resolve(false));
        r.on('timeout', () => { r.destroy(); resolve(false); });
        r.end(body);
      });
    } catch {
      return false;
    }
  }

  _ensureIdleLoop() {
    if (this.idleTimer || !(this.streamIdleTimeoutMs > 0)) return;
    const tickMs = Math.max(100, Math.min(15_000, Math.floor(this.streamIdleTimeoutMs / 3)));
    this.idleTimer = setInterval(() => {
      if (this.stopped || this.state !== 'RELAY_CONNECTED') return;
      if (Date.now() - this.lastDataAt >= this.streamIdleTimeoutMs) {
        try { this.req?.destroy(); } catch { /* ignore */ }
        this._scheduleReconnect();
      }
    }, tickMs);
    this.idleTimer.unref?.();
  }

  _computeReconnectDelay() {
    const base = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    if (this.jitterRatio <= 0) return base;
    const jitter = 1 + (Math.random() * 2 - 1) * this.jitterRatio;
    return Math.max(100, Math.round(base * jitter));
  }

  start() {
    this.stopped = false;
    this._ensureDegradeLoop();
    this._ensureSafetyLoop();
    this._ensureIdleLoop();
    this._connect();
  }

  _connect() {
    if (this.stopped) return;
    const target = new URL(this.url);
    target.searchParams.set('node', this.pc);
    const mod = target.protocol === 'https:' ? https : http;

    this.req = mod.request(target, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${this.token}`,
        ...(this.lastAckSeq > 0 ? { 'Last-Event-ID': String(this.lastAckSeq) } : {}),
      },
    }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        this._scheduleReconnect();
        return;
      }
      this.backoffMs = 1000;
      this.disconnectedSince = null;
      this.lastDataAt = Date.now();
      this._setState('RELAY_CONNECTED');
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        this.lastDataAt = Date.now();
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          this._handleSseFrame(frame);
        }
      });
      res.on('end', () => this._scheduleReconnect());
      res.on('error', () => this._scheduleReconnect());
    });
    this.req.on('error', () => this._scheduleReconnect());
    this.req.end();
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    if (this.disconnectedSince === null) this.disconnectedSince = Date.now();
    if (Date.now() - this.disconnectedSince >= this.degradeAfterMs) {
      this._setState('RELAY_DEGRADED');
    } else {
      this._setState('CONNECTING');
    }
    const wait = this._computeReconnectDelay();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this._connect(), wait);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    this._setState('STOPPED');
    clearTimeout(this.reconnectTimer);
    clearInterval(this.degradeTimer);
    this.degradeTimer = null;
    clearInterval(this.safetyTimer);
    this.safetyTimer = null;
    clearInterval(this.idleTimer);
    this.idleTimer = null;
    for (const p of this.pendingByRepo.values()) clearTimeout(p.timer);
    this.pendingByRepo.clear();
    try { this.req?.destroy(); } catch { /* ignore */ }
  }
}
