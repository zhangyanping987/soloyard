// Keeps projects on the person's own computer instead of on GitHub, and gets them from the computer that has them.
//
// config.stores: [{ id, key, name, mine?, node?, urls? }]. The one marked `mine` is this computer's own; its bare
// repositories are under <dataDir>/repos/<owner>/<name>.git. All Git traffic goes through the console's /git/<id>/ address:
// served here when it is ours, otherwise handed on, straight over the local network or in encrypted pieces through the
// cloud server, which can neither read nor keep any of it.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseStoreUrl, storeUrl, useStores } from './code-link.mjs';
import { checkRepoReachable, explainGitError, githubDetourEnv, gitExecAsync, listActiveClaims, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { listLocalNetworkUrls } from './platform.mjs';
import { prepareProject } from './project-ready.mjs';
import { relayRpc } from './relay-rpc.mjs';

const REPO = /^\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/.+)$/;
const OID = /^[0-9a-f]{64}$/;
const PIECE = 700 * 1024; // the cloud server takes 2 MB at a time; encrypting and encoding makes a piece about 1.8 times as big
const HOLD_MS = 25_000;
const HOUR = 60 * 60_000;
const NOT_KEPT = /^refs\/heads\/(task|blocked|late)\//; // work in progress is not worth a backup
const badName = repo => repo.split('/').some(s => /^\.+$/.test(s) || /\.(git|lock)$/i.test(s));
const same = (a, b) => { const [x, y] = [a, b].map(v => crypto.createHash('sha256').update(String(v ?? '')).digest()); return crypto.timingSafeEqual(x, y); };
const proof = (key, nonce) => crypto.createHmac('sha256', key).update(`fleet-store:${nonce}`).digest('hex');
const nap = ms => new Promise(r => { setTimeout(r, ms).unref?.(); });
const oneLine = err => String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 300);

export class CodeStore {
  constructor(runner, { relay = relayRpc, onChange = null, holdMs = HOLD_MS } = {}) {
    Object.assign(this, { runner, relay, onChange, holdMs });
    this.root = path.join(runner.dataDir, 'repos');
    this.boot = crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.changes = []; // { seq, repo }
    this.waiting = new Set();
    this.heads = new Map(); // repo -> branches as last seen
    this.ways = new Map(); // store id -> { base | relay, until }
    this.sessions = new Map(); // requests that arrive in pieces
    this.jobs = new Map(); // repo -> { step, ok, error }
    this.loops = new Map(); // store id -> { stop }
    this.port = runner.config.ui?.port ?? 4310;
    this.sync();
  }

  get stores() { return this.runner.config.stores ?? []; }
  get mine() { return this.stores.find(s => s.mine) ?? null; }

  sync() { useStores(this.stores, this.port); if (this.started) this._watch(); }
  setPort(port) { this.port = port; this.sync(); }

  _save(change) { this.runner._commitConfig(next => { next.stores = change(next.stores ?? []); }); this.sync(); }

  // This computer's own place, made the first time a project is to be kept here.
  open() {
    if (!this.mine) this._save(list => [...list, { id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(24).toString('base64url'), name: this.runner.config.pc ?? os.hostname(), mine: true }]);
    return this.mine;
  }

  _urls() {
    const host = this.runner.config.ui?.host ?? '127.0.0.1';
    return ['127.0.0.1', 'localhost', '::1'].includes(host) ? [] : listLocalNetworkUrls(this.port).map(u => u.url);
  }

  // What another computer needs to use this one. Holds the key: only ever goes to a paired computer.
  entry() {
    const s = this.open();
    return { id: s.id, key: s.key, name: this.runner.config.pc ?? s.name, node: this.runner.config.pc, urls: this._urls() };
  }

  learn(entry) {
    if (!entry?.id || !/^[A-Za-z0-9._-]+$/.test(entry.id) || String(entry.key ?? '').length < 16) throw new Error('存放电脑的信息不完整，重新操作一次');
    if (this.mine?.id === entry.id) return;
    const clean = { id: entry.id, key: String(entry.key), name: String(entry.name ?? '').slice(0, 60), node: String(entry.node ?? ''), urls: (entry.urls ?? []).filter(u => /^http:\/\/[^/\s]+$/.test(u)).slice(0, 12) };
    this.ways.delete(entry.id);
    this._save(list => [...list.filter(s => s.id !== entry.id), clean]);
  }

  dir(repo) {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || badName(repo)) throw new Error('项目名不对');
    return path.join(this.root, ...`${repo}.git`.split('/'));
  }

  has(repo) { const d = this.dir(repo); return fs.existsSync(path.join(d, 'HEAD')) && !fs.existsSync(path.join(d, 'moved-away')); }

  // --- answering Git ---

  async handle(req, res, url) {
    const say = (status, text) => { req.resume(); res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text); };
    const m = /^\/git\/([A-Za-z0-9._-]+)(\/.*)$/.exec(url.pathname);
    const store = m && this.stores.find(s => s.id === m[1]);
    if (!store) return say(404, 'Not found');
    const rest = m[2];
    if (store.mine && rest === '/_hello') {
      const nonce = url.searchParams.get('n') ?? '';
      if (!/^[0-9a-f]{32}$/.test(nonce)) return say(400, 'Bad request');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ proof: proof(store.key, nonce) }));
    }
    if (!same(req.headers.authorization, `Bearer ${store.key}`)) return say(401, 'Unauthorized');
    if (!store.mine) {
      if (req.headers['x-af-via']) return say(508, 'Loop');
      return await this._forward(store, req, res, `${rest}${url.search}`);
    }
    if (rest === '/_wait') return await this._hold(url.searchParams.get('since'), req, res);
    if (rest === '/_info') {
      const repo = url.searchParams.get('repo') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ name: this.runner.config.pc, urls: this._urls(), ...(repo ? { has: this.has(repo), backup: this.has(repo) ? await this.backupState(repo) : null } : {}) }));
    }
    const g = REPO.exec(rest);
    if (!g || badName(g[1])) return say(404, 'Not found');
    if (!this.has(g[1])) return say(404, 'Not found');
    if (g[2].startsWith('info/lfs/')) return await this._lfs(g[1], g[2].slice(9), req, res);
    return await this._git(g[1], g[2], url, req, res);
  }

  async _git(repo, what, url, req, res) {
    const writes = what === 'git-receive-pack';
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const h = req.headers;
    const child = spawn('git', ['http-backend'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...env, GIT_PROJECT_ROOT: this.root, PATH_INFO: `/${repo}.git/${what}`, GIT_HTTP_EXPORT_ALL: '1', REQUEST_METHOD: req.method, QUERY_STRING: url.search.slice(1),
        REMOTE_ADDR: '127.0.0.1', REMOTE_USER: 'soloyard', GIT_COMMITTER_NAME: 'soloyard', GIT_COMMITTER_EMAIL: 'soloyard@local',
        ...(h['content-type'] ? { CONTENT_TYPE: h['content-type'] } : {}), ...(h['content-length'] ? { CONTENT_LENGTH: h['content-length'] } : {}),
        ...(h['content-encoding'] ? { HTTP_CONTENT_ENCODING: h['content-encoding'] } : {}), ...(h['git-protocol'] ? { GIT_PROTOCOL: h['git-protocol'] } : {}),
      },
    });
    child.stderr.resume();
    child.stdin.on('error', () => {}); // it may answer without having read everything
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on('data', chunk => {
      if (started) { if (!res.write(chunk)) { child.stdout.pause(); res.once('drain', () => child.stdout.resume()); } return; }
      head = Buffer.concat([head, chunk]);
      const at = /\r?\n\r?\n/.exec(head.toString('latin1'));
      if (!at) return;
      const headers = {};
      let status = 200;
      for (const line of head.toString('latin1').slice(0, at.index).split(/\r?\n/)) {
        const [, k, v] = /^([^:]+):\s*(.*)$/.exec(line) ?? [];
        if (k?.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 500; else if (k) headers[k] = v;
      }
      started = true;
      res.writeHead(status, headers);
      const body = head.subarray(at.index + at[0].length);
      if (body.length) res.write(body);
    });
    res.on('close', () => { if (!res.writableFinished && !writes) child.kill(); });
    await new Promise(done => {
      child.on('error', () => { if (!started) res.writeHead(500); started = true; done(); });
      child.on('close', () => { if (!started) res.writeHead(500); done(); });
    });
    // Everyone else hears of it before the one who sent it goes on.
    if (writes) await this.noteChange(repo);
    res.end();
  }

  // Git LFS: pictures and other big files, by the hash of what is in them.
  async _lfs(repo, what, req, res) {
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/vnd.git-lfs+json' }); res.end(JSON.stringify(obj)); };
    const file = oid => path.join(this.dir(repo), 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
    const via = String(req.headers['x-af-base'] ?? '');
    const base = /^http:\/\/127\.0\.0\.1:\d+\/git\/[A-Za-z0-9._-]+$/.test(via) ? via : `http://127.0.0.1:${this.port}/git/${this.mine.id}`;
    if (what === 'objects/batch' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 8 << 20) return json(413, { message: 'Too large' }); }
      let ask;
      try { ask = JSON.parse(raw); } catch { return json(400, { message: 'Invalid JSON' }); }
      const up = ask.operation === 'upload';
      return json(200, {
        transfer: 'basic',
        objects: (ask.objects ?? []).filter(o => OID.test(o?.oid)).map(o => {
          const there = fs.existsSync(file(o.oid));
          if (up && there) return { oid: o.oid, size: o.size };
          if (!up && !there) return { oid: o.oid, size: o.size, error: { code: 404, message: 'Not here' } };
          return { oid: o.oid, size: o.size, authenticated: true, actions: { [up ? 'upload' : 'download']: { href: `${base}/${repo}.git/info/lfs/objects/${o.oid}`, header: { Authorization: `Bearer ${this.mine.key}` } } } };
        }),
      });
    }
    const oid = /^objects\/([0-9a-f]{64})$/.exec(what)?.[1];
    if (oid && req.method === 'GET') {
      let size;
      try { size = fs.statSync(file(oid)).size; } catch { return json(404, { message: 'Not here' }); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
      return await pipeline(fs.createReadStream(file(oid)), res).catch(() => {});
    }
    if (oid && req.method === 'PUT') {
      const tmp = path.join(this.dir(repo), 'lfs', `in-${crypto.randomUUID()}`);
      fs.mkdirSync(path.dirname(tmp), { recursive: true });
      const hash = crypto.createHash('sha256');
      try {
        await pipeline(req, async function* (src) { for await (const c of src) { hash.update(c); yield c; } }, fs.createWriteStream(tmp));
        if (hash.digest('hex') !== oid) return json(422, { message: 'The content does not match its name' });
        fs.mkdirSync(path.dirname(file(oid)), { recursive: true });
        fs.renameSync(tmp, file(oid));
        return json(200, {});
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    req.resume();
    return json(404, { message: 'Not found' }); // file locks: not needed, a task is only ever done by one
  }

  // --- letting the others know ---

  async noteChange(repo) {
    const list = (what, format) => gitExecAsync(this.dir(repo), ['for-each-ref', `--format=${format}`, what]).catch(() => '');
    // Who works on what shows at once; that a claim was renewed is nothing to look at.
    const now = (await Promise.all([list('refs/heads', '%(objectname) %(refname)'), list('refs/claims', '%(refname)')])).join('');
    if (this.heads.get(repo) === now) return;
    this.heads.set(repo, now);
    this.seq += 1;
    this.changes = [...this.changes.filter(c => c.repo !== repo), { seq: this.seq, repo }];
    for (const w of [...this.waiting]) w();
    this._changed([repo]);
  }

  _changed(repos) { for (const repo of repos) Promise.resolve(this.onChange?.(repo)).catch(() => {}); }

  async _hold(since, req, res) {
    const [boot, n] = String(since ?? '').split('.');
    const known = boot === this.boot ? Number(n) : null;
    const news = () => this.changes.filter(c => c.seq > known).map(c => c.repo);
    if (known !== null && !news().length) {
      await new Promise(done => {
        const wake = () => { clearTimeout(t); this.waiting.delete(wake); done(); };
        const t = setTimeout(wake, this.holdMs);
        t.unref?.();
        this.waiting.add(wake);
        res.on('close', wake);
      });
    }
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ now: `${this.boot}.${this.seq}`, ...(known === null ? { all: true } : { repos: news() }), name: this.runner.config.pc, urls: this._urls() }));
  }

  start() {
    this.started = true;
    this._watch();
    const later = () => { for (const repo of this.kept()) this.backup(repo, { ifDue: true }).catch(() => {}); };
    this.backupTimer = setInterval(later, 10 * 60_000);
    this.backupTimer.unref?.();
  }

  stop() {
    this.started = false;
    clearInterval(this.backupTimer);
    for (const l of this.loops.values()) l.stop();
    this.loops.clear();
    for (const w of [...this.waiting]) w();
    for (const s of this.sessions.values()) this._endSession(s);
  }

  _usedStores() {
    const { projects = [], mergeFor = [] } = this.runner.config;
    return new Set([...projects, ...mergeFor].map(p => parseStoreUrl(p.url)?.id).filter(id => id && id !== this.mine?.id));
  }

  // One open question per store: "anything new?" The answer comes the moment there is.
  _watch() {
    const used = this._usedStores();
    for (const [id, l] of this.loops) if (!used.has(id)) { l.stop(); this.loops.delete(id); }
    for (const id of used) {
      if (this.loops.has(id)) continue;
      let on = true;
      const abort = new AbortController();
      this.loops.set(id, { stop: () => { on = false; abort.abort(); } });
      (async () => {
        let since = '';
        let wait = 5_000;
        while (on) {
          try {
            const got = await this.ask(id, `/_wait?since=${since}`, { signal: abort.signal, timeoutMs: this.holdMs + 60_000 });
            if (!on) return;
            wait = 5_000;
            this._noteUrls(id, got);
            const { projects = [], mergeFor = [] } = this.runner.config;
            const used = [...new Set([...projects, ...mergeFor].filter(p => parseStoreUrl(p.url)?.id === id).map(p => p.repo))];
            this._changed(got.all ? used : (got.repos ?? []).filter(r => used.includes(r)));
            since = got.now;
          } catch {
            if (!on) return;
            await nap(wait);
            wait = Math.min(60_000, wait * 2);
          }
        }
      })();
    }
  }

  _noteUrls(id, { urls, name }) {
    const s = this.stores.find(x => x.id === id);
    if (!s || s.mine || !Array.isArray(urls) || (JSON.stringify(urls) === JSON.stringify(s.urls) && (!name || name === s.name))) return;
    this._save(list => list.map(x => (x.id === id ? { ...x, urls, ...(name ? { name, node: name } : {}) } : x)));
  }

  // Asks a store something, over this computer's own console like Git does.
  async ask(id, rest, { signal = null, timeoutMs = 20_000 } = {}) {
    const store = this.stores.find(s => s.id === id);
    if (!store) throw new Error('这台电脑还不认识存放代码的那台电脑');
    const stop = AbortSignal.timeout(timeoutMs);
    const res = await fetch(`http://127.0.0.1:${this.port}/git/${id}${rest}`, {
      headers: { Authorization: `Bearer ${store.key}` }, signal: signal && AbortSignal.any ? AbortSignal.any([signal, stop]) : signal ?? stop,
    });
    if (!res.ok) { await res.text().catch(() => ''); throw new Error(`连不上存代码的电脑 ${store.name || ''}`.trim()); }
    return res.json();
  }

  // --- reaching a store on another computer ---

  async _way(store, { fresh = false } = {}) {
    const known = this.ways.get(store.id);
    if (!fresh && known && Date.now() < known.until) return known;
    const nonce = crypto.randomBytes(16).toString('hex');
    const want = proof(store.key, nonce);
    // Somebody else may have that address by now, so it has to prove itself before it gets to see the key.
    const direct = await Promise.any((store.urls ?? []).map(async base => {
      const res = await fetch(`${base}/git/${store.id}/_hello?n=${nonce}`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
      if (!same((await res.json()).proof, want)) throw new Error('someone else');
      return base;
    })).catch(() => null);
    const way = { ...(direct ? { base: direct } : { relay: true }), until: Date.now() + (direct ? 5 : 2) * 60_000 };
    this.ways.set(store.id, way);
    return way;
  }

  async _forward(store, req, res, rest) {
    const lost = err => {
      this.ways.delete(store.id);
      if (res.headersSent) return res.destroy();
      req.resume();
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`连不上存代码的电脑 ${store.name}：${oneLine(err)}`);
    };
    const headers = { Authorization: `Bearer ${store.key}`, 'X-AF-Via': '1', 'X-AF-Base': `http://127.0.0.1:${this.port}/git/${store.id}` };
    for (const k of ['content-type', 'content-length', 'content-encoding', 'accept', 'accept-encoding', 'git-protocol']) if (req.headers[k]) headers[k] = req.headers[k];
    try {
      const way = await this._way(store);
      if (way.relay) return await this._inPieces(store, req, res, rest, headers);
      await new Promise((resolve, reject) => {
        const out = http.request(`${way.base}/git/${store.id}${rest}`, { method: req.method, headers }, back => {
          res.writeHead(back.statusCode, Object.fromEntries(Object.entries(back.headers).filter(([k]) => !['connection', 'keep-alive', 'transfer-encoding'].includes(k))));
          pipeline(back, res).then(resolve, reject);
        });
        out.setTimeout(20 * 60_000, () => out.destroy(new Error('没有响应')));
        out.on('error', reject);
        res.on('close', () => { if (!res.writableFinished) out.destroy(); });
        req.pipe(out);
      });
    } catch (err) { lost(err); }
  }

  // Through the cloud server: the request goes over in pieces, then the answer comes back in pieces.
  async _inPieces(store, req, res, rest, headers) {
    const id = crypto.randomUUID();
    const send = async msg => {
      for (let i = 0; ; i += 1) {
        try {
          const out = await this.relay(this.runner, store.node, store.key, { git: 1, id, ...msg }, 45_000);
          if (out?.error) throw Object.assign(new Error(out.error), { final: true });
          return out;
        } catch (err) { if (i >= 2 || err.final || res.destroyed) throw err; await nap(1000 * (i + 1)); }
      }
    };
    let seq = 0;
    let first = null; // the answer to the last piece already holds the beginning of the reply
    let held = [];
    let size = 0;
    const flush = async last => {
      const data = Buffer.concat(held);
      held = []; size = 0;
      for (let at = 0; at === 0 || at < data.length; at += PIECE) {
        const end = at + PIECE >= data.length;
        first = await send({ seq, method: req.method, path: rest, headers, data: data.subarray(at, at + PIECE).toString('base64'), last: last && end });
        seq += 1;
      }
    };
    for await (const c of req) { held.push(c); size += c.length; if (size >= PIECE) await flush(false); }
    await flush(true);
    for (let offset = 0; ;) {
      const got = first ?? await send({ offset });
      first = null;
      if (got.status && !res.headersSent) res.writeHead(got.status, got.headers ?? {});
      const data = Buffer.from(got.data ?? '', 'base64');
      offset += data.length;
      if (data.length && !res.write(data)) await new Promise(r => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
      if (res.destroyed) return;
      if (got.done) { if (got.broken) throw new Error('传到一半断了'); return res.end(); }
    }
  }

  // The other end of _inPieces. `msg` was encrypted with our key, so whoever sent it may use this store.
  async tunnel(msg) {
    if (!this.mine) return { error: '这台电脑没有存放代码' };
    let s = this.sessions.get(msg.id);
    if (!s) {
      if (msg.seq !== 0 || !/^[0-9a-f-]{36}$/.test(msg.id)) return { error: '传到一半断了，会自动重来' };
      if ([...this.sessions.values()].filter(x => !x.given).length >= 32) return { error: '同时来取代码的太多，稍后会自动再试' };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-git-'));
      s = { id: msg.id, dir, next: 0, size: 0, wake: new Set() };
      this.sessions.set(msg.id, s);
    }
    clearTimeout(s.timer);
    s.timer = setTimeout(() => this._endSession(s), 10 * 60_000);
    s.timer.unref?.();
    if (msg.seq !== undefined) {
      if (msg.seq > s.next) return { error: '传到一半断了，会自动重来' };
      if (msg.seq === s.next) { // otherwise asked twice, because the first answer got lost
        fs.appendFileSync(path.join(s.dir, 'in'), Buffer.from(msg.data ?? '', 'base64'));
        s.next += 1;
        if (msg.last) this._runSession(s, msg);
      }
      if (!msg.last) return { ok: true };
    }
    const offset = Number(msg.offset) || 0;
    if (s.size <= offset && !s.done) {
      await new Promise(r => { const t = setTimeout(r, 20_000); s.wake.add(() => { clearTimeout(t); r(); }); });
      s.wake.clear();
    }
    const n = Math.min(PIECE, Math.max(0, s.size - offset));
    const data = Buffer.alloc(n);
    if (n) { const fd = fs.openSync(path.join(s.dir, 'out'), 'r'); try { fs.readSync(fd, data, 0, n, offset); } finally { fs.closeSync(fd); } }
    const done = Boolean(s.done) && offset + n >= s.size;
    if (done) { s.given = true; clearTimeout(s.timer); s.timer = setTimeout(() => this._endSession(s), 60_000); s.timer.unref?.(); }
    return { status: s.status, headers: s.headers, data: data.toString('base64'), done, ...(done && s.broken ? { broken: true } : {}) };
  }

  _runSession(s, { method, path: rest, headers }) {
    const wake = () => { for (const w of [...s.wake]) w(); };
    const end = broken => { s.done = true; s.broken = broken; s.status ??= 502; wake(); };
    const inFile = path.join(s.dir, 'in');
    const outFile = path.join(s.dir, 'out');
    fs.writeFileSync(outFile, '');
    const length = fs.statSync(inFile).size;
    const clean = Object.fromEntries(Object.entries(headers ?? {}).filter(([k]) => k.toLowerCase() !== 'content-length'));
    const out = http.request(`http://127.0.0.1:${this.port}/git/${this.mine.id}${String(rest).startsWith('/') ? rest : `/${rest}`}`, {
      method, headers: { ...clean, Authorization: `Bearer ${this.mine.key}`, 'X-AF-Via': '1', ...(length ? { 'Content-Length': length } : {}) },
    }, back => {
      s.status = back.statusCode;
      s.headers = Object.fromEntries(Object.entries(back.headers).filter(([k]) => ['content-type', 'content-length', 'cache-control'].includes(k)));
      back.on('data', c => { fs.appendFileSync(outFile, c); s.size += c.length; wake(); });
      back.on('end', () => end(false));
      back.on('error', () => end(true));
    });
    s.req = out;
    out.on('error', () => { if (!s.done) end(true); });
    fs.createReadStream(inFile).pipe(out);
  }

  _endSession(s) {
    clearTimeout(s.timer);
    this.sessions.delete(s.id);
    s.req?.destroy();
    for (const w of [...s.wake]) w();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // --- keeping a project here ---

  kept() {
    const out = [];
    for (const owner of fs.existsSync(this.root) ? fs.readdirSync(this.root) : []) {
      const at = path.join(this.root, owner);
      if (!fs.statSync(at).isDirectory()) continue;
      for (const f of fs.readdirSync(at)) if (f.endsWith('.git') && this.has(`${owner}/${f.slice(0, -4)}`)) out.push(`${owner}/${f.slice(0, -4)}`);
    }
    return out;
  }

  async _init(dir, { backup = '' } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    await gitExecAsync(dir, ['init', '-q', '--bare', '.']);
    for (const [k, v] of [['http.receivepack', 'true'], ['uploadpack.allowFilter', 'true'], ['uploadpack.allowAnySHA1InWant', 'true'], ['receive.denyDeleteCurrent', 'ignore'], ['core.hooksPath', '/dev/null'], ['core.longpaths', 'true'], ['transfer.hideRefs', 'refs/seed'], ['receive.hideRefs', 'refs/late'], ['uploadpack.hideRefs', 'refs/late'], ...(backup ? [['fleet.backup', backup]] : [])]) {
      await gitExecAsync(dir, ['config', k, v]);
    }
  }

  // A new project that needs no GitHub account at all: empty, or with what is in a folder on this computer.
  async create(name, { folder = '' } = {}) {
    const clean = String(name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(clean) || badName(clean)) throw new Error('项目名只能用英文、数字和短横线，例如 my-shop；中文名在下面另外填');
    const repo = `local/${clean}`;
    if (fs.existsSync(this.dir(repo))) throw new Error(`这台电脑上已经有叫 ${clean} 的项目了，换个名字`);
    this.open();
    const dir = this.dir(repo);
    const from = String(folder ?? '').trim();
    if (from && !(path.isAbsolute(from) && fs.existsSync(from) && fs.statSync(from).isDirectory())) throw new Error('没有这个文件夹，要写完整的路径');
    try {
      await this._init(dir);
      if (from) await this._takeFolder(dir, from);
      await gitExecAsync(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    } catch (err) { fs.rmSync(dir, { recursive: true, force: true }); throw err; }
    return { repo, url: storeUrl(this.mine.id, repo) };
  }

  // The folder itself is only read. One that is under Git brings its history along.
  async _takeFolder(dir, from) {
    if (fs.existsSync(path.join(from, '.git'))) {
      await gitExecAsync(dir, ['fetch', '-q', '--no-tags', from, '+HEAD:refs/heads/main'], { timeoutMs: 10 * 60_000 })
        .catch(err => { throw Object.assign(new Error('fetch', { cause: err }), { plain: '没读到这个文件夹里的 Git 记录，先在里面提交一次' }); });
      if (await gitExecAsync(dir, ['grep', '-l', 'filter=lfs', 'refs/heads/main', '--', '.gitattributes']).then(Boolean, () => false)) this._seedLfs(path.join(from, '.git', 'lfs', 'objects'), path.join(dir, 'lfs', 'objects'));
      return;
    }
    const work = [`--git-dir=${dir}`, `--work-tree=${from}`, '-c', 'core.bare=false', '-c', 'core.safecrlf=false'];
    const skip = ['node_modules', '.venv', 'venv', '__pycache__', '.env', '.env.*', '*.pem', '*.key'].flatMap(n => [`:(exclude,glob)**/${n}`, `:(exclude,glob)**/${n}/**`]);
    await gitExecAsync(from, [...work, 'add', '-A', '--', '.', ...skip], { timeoutMs: 10 * 60_000 });
    await gitExecAsync(from, [...work, '-c', 'user.name=soloyard', '-c', 'user.email=soloyard@local', 'commit', '-q', '-m', 'import'], { timeoutMs: 5 * 60_000 });
    const made = (await gitExecAsync(dir, ['rev-parse', 'HEAD'])).trim();
    await gitExecAsync(dir, ['update-ref', 'refs/heads/main', made]);
    fs.rmSync(path.join(dir, 'index'), { force: true });
  }

  // What another computer needs to reach the store at this address.
  entryFor(url) {
    const at = parseStoreUrl(url);
    if (at && at.id === this.mine?.id) return this.entry();
    const s = at && this.stores.find(x => x.id === at.id);
    return s ? { id: s.id, key: s.key, name: s.name, node: s.node, urls: s.urls } : null;
  }

  // The project's address when it is kept here; null when it is not.
  urlOf(repo) { try { return this.mine && this.has(repo) ? storeUrl(this.mine.id, repo) : null; } catch { return null; } }

  // Long work runs on its own; `jobs` tells how far it is.
  begin(repo, fn) {
    const cur = this.jobs.get(repo);
    if (cur && !cur.done) throw new Error('这个项目正在搬，等它弄完');
    const job = { step: '开始', at: Date.now(), done: false };
    this.jobs.set(repo, job);
    fn(text => { job.step = text; }).then(out => Object.assign(job, { done: true, ok: true, ...out }), err => Object.assign(job, { done: true, ok: false, error: err?.plain ?? explainGitError(err, { repo }) }));
    return job;
  }

  _net(dir, url, args, { timeoutMs = 30 * 60_000, sshKeyPath = null, lfs = false } = {}) {
    return runWithNetworkFallbackAsync(async extra => gitExecAsync(dir, args, { env: { ...sshEnv(sshKeyPath), ...extra, ...(lfs && url.startsWith('https://') ? await githubDetourEnv() : {}), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs }), url);
  }

  // Brings everything here, next to where it is now. Nothing changes for the project yet.
  async copy(repo, from, { backup = '', step = () => {} } = {}) {
    const dir = this.dir(repo);
    if (this.has(repo)) throw Object.assign(new Error('already here'), { plain: '这个项目已经存在这台电脑上了' });
    this.open();
    const tmp = `${dir}.new`;
    fs.rmSync(tmp, { recursive: true, force: true });
    await this._init(tmp, { backup });
    step('正在复制代码和任务表');
    await gitExecAsync(tmp, ['remote', 'add', 'origin', from]);
    // What this computer already has does not need to come over the network again.
    const mirror = path.join(this.runner.mirrorsDir, `${repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.git`);
    if (fs.existsSync(path.join(mirror, 'HEAD'))) await gitExecAsync(tmp, ['fetch', '-q', mirror, '+refs/remotes/origin/*:refs/seed/*'], { timeoutMs: 10 * 60_000 }).catch(() => {});
    const main = await this._pullAll(tmp, from);
    const uses = await gitExecAsync(tmp, ['grep', '-l', 'filter=lfs', ...(await this._branches(tmp)), '--', '.gitattributes', '**/.gitattributes']).then(Boolean, () => false);
    if (uses) {
      if (!await gitExecAsync(tmp, ['lfs', 'version']).then(() => true, () => false)) throw Object.assign(new Error('no lfs'), { plain: '这个项目有图片等大文件，这台电脑还没装 Git LFS，先到安装向导里装上' });
      step('正在复制图片等大文件，可能要几分钟');
      this._seedLfs(path.join(mirror, 'lfs', 'objects'), path.join(tmp, 'lfs', 'objects'));
      try {
        await this._net(tmp, from, ['lfs', 'fetch', '--all', 'origin'], { timeoutMs: 2 * HOUR, lfs: true });
      } catch (err) {
        if (/quota|budget|over its data/i.test(`${err?.stderr} ${err?.message}`)) throw Object.assign(new Error('lfs quota', { cause: err }), { plain: 'GitHub 不让下载大文件了：这个月的大文件流量用完了。换一台已经有这些文件的电脑来存，或者下个月再搬' });
        throw err;
      }
    }
    if (main) await gitExecAsync(tmp, ['symbolic-ref', 'HEAD', `refs/heads/${main}`]);
    fs.rmSync(dir, { recursive: true, force: true }); // only ever a copy that the project moved away from
    fs.renameSync(tmp, dir);
    fs.writeFileSync(path.join(dir, 'moved-away'), 'not in use yet\n');
    return { bytes: await gitExecAsync(dir, ['count-objects', '-v']).then(t => Number(/size-pack: (\d+)/.exec(t)?.[1] ?? 0) * 1024) };
  }

  async _branches(dir) { return (await gitExecAsync(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean); }

  _seedLfs(from, to) {
    if (!fs.existsSync(from)) return;
    for (const e of fs.readdirSync(from, { recursive: true })) {
      const src = path.join(from, String(e));
      if (!OID.test(path.basename(src)) || !fs.statSync(src).isFile()) continue;
      const dst = path.join(to, String(e));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
    }
  }

  async _pullAll(dir, from) {
    const list = (await this._net(dir, from, ['ls-remote', '--symref', from, 'HEAD', 'refs/heads/*'], { timeoutMs: 60_000 })).split('\n');
    await this._net(dir, from, ['fetch', '-q', '--prune', '--no-tags', from, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', '+refs/claims/*:refs/claims/*']);
    return list.map(l => l.match(/^ref: refs\/heads\/(\S+)\tHEAD$/)?.[1]).find(Boolean);
  }

  // A claim that ran out long ago is no reason to wait; work that is handed in but not merged is.
  async _nobodyAtWork(repo) {
    const dir = this.dir(repo);
    const claims = await listActiveClaims(dir, { repo, fetched: true });
    const waiting = (await gitExecAsync(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/task'])).split('\n').map(r => /\/(\d+)[^/]*$/.exec(r)?.[1]);
    const busy = [...new Set([...claims.map(c => c.task), ...waiting].filter(Boolean).map(n => `#${Number(n)}`))];
    if (busy.length) throw Object.assign(new Error('busy'), { plain: `${busy.join('、')} 还在做，或者做完还没合并，等它们结束再搬` });
  }

  // The last look before everybody changes over: anything new comes along, and nobody may be in the middle of something.
  async settle(repo, { branch = 'dev' } = {}) {
    const dir = this.dir(repo);
    const from = (await gitExecAsync(dir, ['config', 'remote.origin.url'])).trim();
    await this._pullAll(dir, from);
    await this._nobodyAtWork(repo);
    if (await gitExecAsync(dir, ['lfs', 'ls-files', '--all', '--long'], { timeoutMs: 60_000 }).then(t => t.trim().split('\n').some(l => OID.test(l.slice(0, 64)) && !fs.existsSync(path.join(dir, 'lfs', 'objects', l.slice(0, 2), l.slice(2, 4), l.slice(0, 64)))), () => false)) {
      await this._net(dir, from, ['lfs', 'fetch', '--all', 'origin'], { timeoutMs: HOUR, lfs: true });
    }
    const rules = JSON.parse(await gitExecAsync(dir, ['show', `refs/heads/${branch}:.agent-fleet/policy.json`]).catch(() => '{}'));
    // GitHub does not see the work any more, so one of the person's computers has to merge it.
    let merging = rules.mergeBy === 'computer' ? { branch, mergeBy: 'computer', mergeComputer: rules.mergeComputer } : null;
    if (!merging && Object.keys(rules).length) merging = await prepareProject({ repo, url: dir, branch, mergeBy: 'computer', computer: this.runner.config.pc, replace: true });
    if (merging && merging.mergeBy !== 'computer') throw Object.assign(new Error('own merging'), { plain: '这个项目用自己写的 GitHub 流程合并，搬走以后就没人合并了。先在项目设置里改成由电脑合并' });
    fs.rmSync(path.join(dir, 'moved-away'));
    const url = storeUrl(this.mine.id, repo);
    if (merging) this.runner._rememberMergeFor(repo, { ...merging, url });
    this.heads.delete(repo);
    return { url, mergeComputer: merging?.mergeComputer ?? '' };
  }

  // Somebody may have written to the old place while the computers changed over.
  async catchUp(repo) {
    const dir = this.dir(repo);
    const from = (await gitExecAsync(dir, ['config', 'remote.origin.url'])).trim();
    await this._net(dir, from, ['fetch', '-q', '--prune', '--no-tags', from, '+refs/heads/*:refs/late/*']);
    const missed = [];
    for (const line of (await gitExecAsync(dir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/late'])).split('\n').filter(Boolean)) {
      const [sha, ref] = line.split(' ');
      const name = ref.slice('refs/late/'.length);
      const ours = await gitExecAsync(dir, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]).then(t => t.trim(), () => '');
      const has = (a, b) => gitExecAsync(dir, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
      if (ours && await has(sha, ours)) continue;
      if (!ours || await has(ours, sha)) await gitExecAsync(dir, ['update-ref', `refs/heads/${name}`, sha, ...(ours ? [ours] : [])]);
      else missed.push(name);
    }
    await this.noteChange(repo);
    return { missed };
  }

  // The project lives elsewhere now. The files stay, in case somebody misses something.
  retire(repo) {
    fs.writeFileSync(path.join(this.dir(repo), 'moved-away'), `${new Date().toISOString()}\n`);
  }

  // --- a copy on GitHub, in case this computer breaks ---

  async backupState(repo) {
    const dir = this.dir(repo);
    const url = await gitExecAsync(dir, ['config', 'fleet.backup']).then(t => t.trim(), () => '');
    if (!url) return null;
    let last = {};
    try { last = JSON.parse(fs.readFileSync(path.join(dir, 'backup.json'), 'utf8')); } catch { /* never done */ }
    return { url, at: last.at ?? null, tried: last.tried ?? null, error: last.error ?? '', heads: last.heads ?? '' };
  }

  async backup(repo, { ifDue = false } = {}) {
    const dir = this.dir(repo);
    const state = await this.backupState(repo);
    if (!state) throw new Error('这个项目没有设备份的地方');
    const heads = (await gitExecAsync(dir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'])).split('\n').filter(l => l && !NOT_KEPT.test(l.split(' ')[1]));
    const digest = crypto.createHash('sha1').update(heads.join('\n')).digest('hex');
    if (ifDue && (Date.now() - (state.tried ?? 0) < HOUR || (digest === state.heads && !state.error))) return state;
    if (this.backing?.has(repo)) return state;
    (this.backing ??= new Set()).add(repo);
    const file = path.join(dir, 'backup.json');
    const save = s => fs.writeFileSync(file, JSON.stringify(s));
    try {
      const refs = heads.map(l => l.split(' ')[1]);
      if (fs.existsSync(path.join(dir, 'lfs', 'objects'))) {
        await gitExecAsync(dir, ['remote', 'set-url', 'origin', state.url]);
        await this._net(dir, state.url, ['lfs', 'push', 'origin', ...refs.filter(r => r.startsWith('refs/heads/')).map(r => r.slice(11))], { timeoutMs: HOUR, lfs: true });
      }
      await this._net(dir, state.url, ['push', '-q', '--no-verify', state.url, ...refs.map(r => `${r}:${r}`)]);
      const now = Date.now();
      save({ at: now, tried: now, heads: digest });
    } catch (err) {
      const why = /non-fast-forward|fetch first|\[rejected\]/i.test(`${err?.stderr} ${err?.message}`) ? 'GitHub 上有别处写进去的改动，没有盖掉它，这次没备份成' : explainGitError(err, { repo });
      save({ at: state.at, tried: Date.now(), error: why, heads: state.heads });
      if (!ifDue) throw Object.assign(new Error(why, { cause: err }), { plain: why });
    } finally { this.backing.delete(repo); }
    return await this.backupState(repo);
  }

  // Before a project goes back: GitHub gets everything first.
  async handBack(repo) {
    await this._nobodyAtWork(repo);
    const reason = await checkRepoReachable({ repo });
    if (reason) throw Object.assign(new Error(reason), { plain: reason });
    await this.backup(repo);
    return { url: (await this.backupState(repo)).url };
  }

  alerts() {
    const out = [];
    for (const repo of this.kept()) {
      let last;
      try { last = JSON.parse(fs.readFileSync(path.join(this.dir(repo), 'backup.json'), 'utf8')); } catch { continue; }
      if (!last.error || Date.now() - (last.at ?? last.tried) < 24 * HOUR) continue;
      out.push({
        level: 'warn', code: 'store_backup', repo, conclusion: `${repo.split('/').pop()} 超过一天没备份到 GitHub 了，代码现在只在 ${this.runner.config.pc} 上`,
        action: last.error,
      });
    }
    return out;
  }
}
