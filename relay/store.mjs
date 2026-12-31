// Persistence store for bell-relay:
// - Uses Node 22.5+ built-in `node:sqlite` (WAL mode) when available (zero npm deps).
// - Automatically falls back to pure-JS append-only JSONL + atomic snapshot on Node 18.15-22.4.
// Stores ONLY (seq, repo, sha, ts), delivery dedup IDs, and node ACK cursors.
// NEVER stores source code, task content, commit messages, or GitHub tokens.
import fs from 'node:fs';
import path from 'node:path';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function writeAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

class SqliteStore {
  constructor(DatabaseSync, dbPath) {
    this.kind = 'sqlite';
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        seq  INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        sha  TEXT NOT NULL,
        ts   INTEGER NOT NULL,
        UNIQUE(repo, sha)
      );
      CREATE TABLE IF NOT EXISTS cursors (
        node_id       TEXT PRIMARY KEY,
        ack_seq       INTEGER NOT NULL DEFAULT 0,
        unacked_since INTEGER,
        retry_count   INTEGER NOT NULL DEFAULT 0,
        last_seen     INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL
      );
    `);
  }

  hasDelivery(id) {
    if (!id) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM deliveries WHERE id = ?').get(id));
  }

  recordDelivery(id, ts = Date.now()) {
    if (!id) return;
    this.db.prepare('INSERT OR IGNORE INTO deliveries (id, ts) VALUES (?, ?)').run(id, ts);
  }

  appendEvent(repo, sha, ts = Date.now()) {
    const existing = this.db.prepare('SELECT seq, repo, sha, ts FROM events WHERE repo = ? AND sha = ?').get(repo, sha);
    if (existing) return { event: existing, duplicate: true };
    const info = this.db.prepare('INSERT INTO events (repo, sha, ts) VALUES (?, ?, ?)').run(repo, sha, ts);
    const seq = Number(info.lastInsertRowid);
    return { event: { seq, repo, sha, ts }, duplicate: false };
  }

  getLatestSeq() {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS latest FROM events').get();
    return Number(row?.latest ?? 0);
  }

  getMinSeq() {
    const row = this.db.prepare('SELECT MIN(seq) AS minSeq FROM events').get();
    return row?.minSeq == null ? null : Number(row.minSeq);
  }

  getEventsAfter(afterSeq, limit = 51) {
    return this.db
      .prepare('SELECT seq, repo, sha, ts FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(afterSeq, limit)
      .map(r => ({ seq: Number(r.seq), repo: r.repo, sha: r.sha, ts: Number(r.ts) }));
  }

  getCursor(nodeId) {
    const row = this.db.prepare('SELECT * FROM cursors WHERE node_id = ?').get(nodeId);
    if (!row) return { node_id: nodeId, ack_seq: 0, unacked_since: null, retry_count: 0, last_seen: 0 };
    return {
      node_id: row.node_id,
      ack_seq: Number(row.ack_seq),
      unacked_since: row.unacked_since == null ? null : Number(row.unacked_since),
      retry_count: Number(row.retry_count),
      last_seen: Number(row.last_seen),
    };
  }

  touchNode(nodeId, ts = Date.now()) {
    this.db.prepare(`
      INSERT INTO cursors (node_id, ack_seq, unacked_since, retry_count, last_seen)
      VALUES (?, 0, NULL, 0, ?)
      ON CONFLICT(node_id) DO UPDATE SET last_seen = excluded.last_seen
    `).run(nodeId, ts);
  }

  markUnacked(nodeId, ts = Date.now(), incrementRetry = false) {
    const cur = this.getCursor(nodeId);
    const unackedSince = cur.unacked_since ?? ts;
    const retryCount = incrementRetry ? cur.retry_count + 1 : cur.retry_count;
    this.db.prepare(`
      INSERT INTO cursors (node_id, ack_seq, unacked_since, retry_count, last_seen)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        unacked_since = excluded.unacked_since,
        retry_count = excluded.retry_count,
        last_seen = excluded.last_seen
    `).run(nodeId, cur.ack_seq, unackedSince, retryCount, ts);
  }

  ackNode(nodeId, seq, ts = Date.now()) {
    const cur = this.getCursor(nodeId);
    const nextAck = Math.max(cur.ack_seq, Number(seq));
    const latest = this.getLatestSeq();
    const fullyCaughtUp = nextAck >= latest;
    this.db.prepare(`
      INSERT INTO cursors (node_id, ack_seq, unacked_since, retry_count, last_seen)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        ack_seq = excluded.ack_seq,
        unacked_since = excluded.unacked_since,
        retry_count = excluded.retry_count,
        last_seen = excluded.last_seen
    `).run(nodeId, nextAck, fullyCaughtUp ? null : cur.unacked_since, fullyCaughtUp ? 0 : cur.retry_count, ts);
    return this.getCursor(nodeId);
  }

  listCursors() {
    return this.db.prepare('SELECT * FROM cursors ORDER BY node_id ASC').all().map(row => ({
      node_id: row.node_id,
      ack_seq: Number(row.ack_seq),
      unacked_since: row.unacked_since == null ? null : Number(row.unacked_since),
      retry_count: Number(row.retry_count),
      last_seen: Number(row.last_seen),
    }));
  }

  prune(now = Date.now(), maxAgeMs = SEVEN_DAYS_MS) {
    const cutoff = now - maxAgeMs;
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM deliveries WHERE ts < ?').run(cutoff);
  }

  close() {
    this.db.close();
  }
}

class JsonWalStore {
  constructor(dbPath) {
    this.kind = 'json-wal';
    this.filePath = dbPath === ':memory:' ? null : dbPath.replace(/\.db$/i, '') + '.state.json';
    this.seq = 0;
    this.events = [];
    this.eventIndex = new Map();
    this.cursors = new Map();
    this.deliveries = new Map();
    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.seq = Number(raw.seq ?? 0);
        this.events = Array.isArray(raw.events) ? raw.events : [];
        for (const e of this.events) this.eventIndex.set(`${e.repo}\0${e.sha}`, e);
        for (const [k, v] of Object.entries(raw.cursors ?? {})) this.cursors.set(k, v);
        for (const [k, v] of Object.entries(raw.deliveries ?? {})) this.deliveries.set(k, v);
      } catch {
        // Start clean on corrupt snapshot
      }
    }
  }

  _persist() {
    if (!this.filePath) return;
    writeAtomic(this.filePath, JSON.stringify({
      seq: this.seq,
      events: this.events,
      cursors: Object.fromEntries(this.cursors),
      deliveries: Object.fromEntries(this.deliveries),
    }));
  }

  hasDelivery(id) {
    return Boolean(id && this.deliveries.has(id));
  }

  recordDelivery(id, ts = Date.now()) {
    if (!id) return;
    this.deliveries.set(id, ts);
    this._persist();
  }

  appendEvent(repo, sha, ts = Date.now()) {
    const key = `${repo}\0${sha}`;
    const existing = this.eventIndex.get(key);
    if (existing) return { event: existing, duplicate: true };
    const event = { seq: ++this.seq, repo, sha, ts };
    this.events.push(event);
    this.eventIndex.set(key, event);
    this._persist();
    return { event, duplicate: false };
  }

  getLatestSeq() {
    return this.seq;
  }

  getMinSeq() {
    return this.events.length ? this.events[0].seq : null;
  }

  getEventsAfter(afterSeq, limit = 51) {
    return this.events.filter(e => e.seq > afterSeq).slice(0, limit);
  }

  getCursor(nodeId) {
    return this.cursors.get(nodeId) ?? { node_id: nodeId, ack_seq: 0, unacked_since: null, retry_count: 0, last_seen: 0 };
  }

  touchNode(nodeId, ts = Date.now()) {
    const cur = this.getCursor(nodeId);
    this.cursors.set(nodeId, { ...cur, last_seen: ts });
    this._persist();
  }

  markUnacked(nodeId, ts = Date.now(), incrementRetry = false) {
    const cur = this.getCursor(nodeId);
    this.cursors.set(nodeId, {
      ...cur,
      unacked_since: cur.unacked_since ?? ts,
      retry_count: incrementRetry ? cur.retry_count + 1 : cur.retry_count,
      last_seen: ts,
    });
    this._persist();
  }

  ackNode(nodeId, seq, ts = Date.now()) {
    const cur = this.getCursor(nodeId);
    const nextAck = Math.max(cur.ack_seq, Number(seq));
    const caughtUp = nextAck >= this.getLatestSeq();
    const updated = {
      node_id: nodeId,
      ack_seq: nextAck,
      unacked_since: caughtUp ? null : cur.unacked_since,
      retry_count: caughtUp ? 0 : cur.retry_count,
      last_seen: ts,
    };
    this.cursors.set(nodeId, updated);
    this._persist();
    return updated;
  }

  listCursors() {
    return [...this.cursors.values()].sort((a, b) => a.node_id.localeCompare(b.node_id));
  }

  prune(now = Date.now(), maxAgeMs = SEVEN_DAYS_MS) {
    const cutoff = now - maxAgeMs;
    this.events = this.events.filter(e => e.ts >= cutoff);
    this.eventIndex = new Map(this.events.map(e => [`${e.repo}\0${e.sha}`, e]));
    for (const [k, ts] of this.deliveries) {
      if (ts < cutoff) this.deliveries.delete(k);
    }
    this._persist();
  }

  close() {}
}

export async function createRelayStore(dbPath = './bell-relay.db', { forceFallback = false } = {}) {
  if (!forceFallback) {
    try {
      const mod = await import('node:sqlite');
      if (mod?.DatabaseSync) return new SqliteStore(mod.DatabaseSync, dbPath);
    } catch {
      // Node < 22.5: fall back cleanly to pure JS store
    }
  }
  return new JsonWalStore(dbPath);
}
