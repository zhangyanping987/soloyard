// Where a project's code and task list are kept: on GitHub, or on one of the person's own computers.
//
// /api/store/*           asked of one computer: by the person sitting at it, or by the main computer for them
// /api/projects/store    asked of the main computer: moves a project and changes every computer over
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseStoreUrl } from '../lib/code-link.mjs';
import { normalizeRepoSlug, resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { explainGitError, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from '../lib/git-engine.mjs';
import { invalidatePeerCache } from './peers-routes.mjs';
import { ask, nodeClient } from './projects-routes.mjs';

const nap = ms => new Promise(r => { setTimeout(r, ms).unref?.(); });
const plain = err => err?.plain ?? err?.message ?? '没有成功';
const matches = (a, b) => { const [x, y] = [a, b].map(v => crypto.createHash('sha256').update(String(v ?? '')).digest()); return crypto.timingSafeEqual(x, y); };

// The same calls for this computer and for the others. Keys only travel between paired computers, never to a page.
function storeOn(runner, id, port) {
  const node = nodeClient(runner, id, port);
  const store = runner.codeStore;
  if (node.id === 'local') {
    return {
      ...node,
      state: repo => stateOf(runner, repo),
      entry: async () => store.entry(),
      point: (repo, to) => runner.setProjectStore(repo, to),
      begin: async (what, body) => { startJob(runner, what, body); },
    };
  }
  const call = async (sub, body) => {
    const { status, data } = await node.raw(`/api/store/${sub}`, { method: 'POST', body });
    if (status === 404) throw new Error(`${node.name} 的 Soloyard 版本太旧，先升级它`);
    if (status < 200 || status >= 300) throw new Error(`${node.name}：${data?.error || `没有成功（${status}）`}`);
    return data;
  };
  return {
    ...node,
    state: repo => call('state', { repo }),
    entry: async () => (await call('entry', {})).entry,
    point: (repo, to) => call('point', { repo, ...to }),
    begin: (what, body) => call('begin', { what, ...body }),
  };
}

async function stateOf(runner, repo) {
  const store = runner.codeStore;
  const { projects = [], mergeFor = [] } = runner.config;
  return {
    ok: true,
    url: runner.codeUrl(repo),
    uses: [...projects, ...mergeFor].some(p => p.repo === repo),
    branch: projects.find(p => p.repo === repo)?.branch ?? null,
    paused: Boolean(runner.paused),
    running: (runner.getSnapshot?.().activeRuns ?? []).filter(r => r.repo === repo).flatMap(r => (Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task])),
    has: Boolean(store.urlOf(repo)),
    backup: store.urlOf(repo) ? await store.backupState(repo) : null,
    job: store.jobs.get(repo) ?? null,
  };
}

function startJob(runner, what, { repo, from, backup, branch }) {
  const store = runner.codeStore;
  const run = {
    copy: step => store.copy(repo, from, { backup, step }),
    settle: step => { step('正在核对最后的改动'); return store.settle(repo, { branch }); },
    late: () => store.catchUp(repo),
    backup: () => store.backup(repo).then(state => ({ state })),
    handBack: () => store.handBack(repo),
    retire: async () => { store.retire(repo); },
  }[what];
  if (!run) throw new Error('不认识这个操作');
  store.begin(repo, run);
}

async function finish(node, repo, what, body, step = () => {}) {
  await node.begin(what, { repo, ...body });
  let lost = 0;
  for (let wait = 300; ; wait = Math.min(3000, wait * 1.5)) {
    await nap(wait);
    let job;
    try { ({ job } = await node.state(repo)); lost = 0; } catch (err) { if (++lost > 5) throw err; continue; }
    if (!job) throw new Error(`${node.name} 中途重启了，再点一次就会接着做`);
    if (job.done && !job.ok) throw new Error(`${node.name}：${job.error}`);
    if (job.done) return job;
    step(job.step);
  }
}

const githubUrl = repo => `https://github.com/${repo}.git`;

async function lookAround(runner, port, repo) {
  const peers = runner.config.ui?.peers ?? [];
  const nodes = [storeOn(runner, 'local', port), ...peers.map(p => storeOn(runner, p.id, port))];
  const states = await Promise.all(nodes.map(n => n.state(repo).then(s => ({ node: n, ...s }), err => ({ node: n, error: plain(err) }))));
  const url = states.find(s => s.uses && s.url)?.url ?? states.find(s => s.url)?.url ?? null;
  return { states, url, holder: url ? states.find(s => s.has) ?? null : null };
}

const sum = (states, url) => ({
  now: url ? 'computer' : 'github',
  computers: states.map(s => ({ id: s.node.id, name: s.node.name, online: !s.error, ...(s.error ? { error: s.error } : {}), here: Boolean(url && s.has), running: s.running ?? [] })),
});

async function moveStore(runner, port, repo, to, step) {
  const { states, url, holder } = await lookAround(runner, port, repo);
  // A computer that misses the change would go on taking tasks from the old place, and do them a second time.
  const away = states.filter(s => s.error);
  if (away.length) throw new Error(`${away.map(s => s.error).join('；')}。所有电脑都连得上才能搬，免得有的还在用旧的那份`);
  const running = states.filter(s => s.running.length);
  if (running.length) throw new Error(`${running.map(s => `${s.node.name} 正在做 #${s.running.join('、#')}`).join('，')}，等做完再搬`);
  const back = to === 'github';
  if (back && !url) throw new Error('这个项目本来就在 GitHub 上');
  if (back && !holder) throw new Error('没找到存着这个项目的电脑');
  const target = back ? null : states.find(s => s.node.id === to);
  if (!back && !target) throw new Error('没有这台电脑');
  if (!back && target.has) throw new Error(`这个项目已经存在 ${target.node.name} 上了`);
  const branch = states.find(s => s.branch)?.branch ?? 'dev';

  const stopped = [];
  const change = async (next, entry) => {
    const done = [];
    try {
      for (const s of states) { await s.node.point(repo, { url: next, entry }); done.push(s); }
    } catch (err) {
      const again = url ? { url, entry: holder ? await holder.node.entry().catch(() => null) : null } : { url: null };
      await Promise.all(done.map(s => s.node.point(repo, again).catch(() => {})));
      throw err;
    }
  };
  try {
    if (!back) {
      const from = url ?? githubUrl(repo);
      if (url && holder) await target.node.point(repo, { url, entry: await holder.node.entry() });
      await finish(target.node, repo, 'copy', { from, backup: url ? holder?.backup?.url ?? '' : from }, step);
    }
    step('正在让所有电脑停一下，换到新地方');
    for (const s of states.filter(x => !x.paused)) { await ask(s.node, '/api/control/pause', { method: 'POST', body: {} }); stopped.push(s); }
    const late = (await Promise.all(states.map(s => s.node.state(repo)))).flatMap(s => s.running);
    if (late.length) throw new Error(`刚接了 #${late.join('、#')}，等做完再点一次就行`);
    if (back) {
      await finish(holder.node, repo, 'handBack', {}, step);
      await change(null, null);
      await finish(holder.node, repo, 'retire', {});
    } else {
      const { url: next } = await finish(target.node, repo, 'settle', { branch }, step);
      try {
        await change(next, await target.node.entry());
      } catch (err) { await finish(target.node, repo, 'retire', {}).catch(() => {}); throw err; }
      const { missed } = await finish(target.node, repo, 'late', {}).catch(err => ({ missed: [plain(err)] }));
      if (holder) await finish(holder.node, repo, 'retire', {}).catch(() => {});
      if (missed?.length) return { note: `搬的时候原来那边又有了新改动，没能自动接过来：${missed.join('、')}` };
    }
  } finally {
    await Promise.all(stopped.map(s => ask(s.node, '/api/control/resume', { method: 'POST', body: {} }).catch(() => {})));
    for (const s of states) if (s.node.id !== 'local') invalidatePeerCache(runner, s.node.id);
  }
  runner._writeAudit?.({ event: 'project_store_move', repo, from: holder?.node.name ?? 'GitHub', to: back ? 'GitHub' : target.node.name, source: 'ui' });
  return {};
}

// Every computer learns where a project is, also the ones that do not have it yet.
export async function shareStore(runner, port, repo, peerId) {
  const url = runner.codeUrl?.(repo);
  if (!url) return;
  const entry = runner.codeStore.entryFor(url);
  if (entry) await storeOn(runner, peerId, port).point(repo, { url, entry });
}

async function download(runner, repo, res) {
  const proj = (runner.config.projects ?? []).find(p => p.repo === repo);
  if (!proj) throw new Error('这台电脑没接这个项目');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-zip-'));
  const url = runner.codeUrl(repo) ?? githubUrl(repo);
  try {
    const at = path.join(dir, 'code');
    const branch = proj.branch ?? 'dev';
    await runWithNetworkFallbackAsync(extra => gitExecAsync(dir, ['clone', '-q', '--depth', '1', '--single-branch', '--branch', branch, url, at], { env: { ...sshEnv(proj.sshKeyPath), ...extra }, timeoutMs: 10 * 60_000 }), url);
    const zip = path.join(dir, 'all.zip');
    await gitExecAsync(at, ['archive', '--format=zip', '-o', zip, 'HEAD'], { timeoutMs: 10 * 60_000 });
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(zip).size, 'Content-Disposition': `attachment; filename="${repo.split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_')}.zip"` });
    await pipeline(fs.createReadStream(zip), res).catch(() => {});
  } catch (err) {
    throw new Error(explainGitError(err, { repo, branch: proj.branch ?? 'dev', url }), { cause: err });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export async function handleStoreRoutes(req, res, url, route, { loopback, runner, port, sendJson, readJsonBody }) {
  if (!/^\/api\/(store\/|projects\/(store|download)$)/.test(route) || !runner?.codeStore) return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  const store = runner.codeStore;
  try {
    if (route === '/api/projects/download' && req.method === 'GET') { await download(runner, url.searchParams.get('repo') ?? '', res); return true; }

    if (route === '/api/projects/store') {
      if (!loopback) return reply(403, { error: '请到主电脑上操作' });
      if (resolveEffectiveNodeRole(runner.config) === 'worker') return reply(403, { error: '这台是干活的电脑，请到主电脑上操作' });
      if (req.method === 'GET') {
        const repo = normalizeRepoSlug(url.searchParams.get('repo'));
        const { states, url: at, holder } = await lookAround(runner, port, repo);
        return reply(200, { ok: true, ...sum(states, at), backup: holder?.backup ? { at: holder.backup.at, error: holder.backup.error } : null, job: store.moves?.get(repo) ?? null });
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const repo = normalizeRepoSlug(body?.repo);
        store.moves ??= new Map();
        if (body.to === 'backup') {
          const { holder } = await lookAround(runner, port, repo);
          if (!holder?.backup) return reply(400, { error: '这个项目没有设备份的地方' });
          await finish(holder.node, repo, 'backup', {});
          return reply(200, { ok: true });
        }
        if ([...store.moves.values()].some(j => !j.done)) return reply(400, { error: '正在搬一个项目，等它弄完' });
        const job = { step: '正在检查每台电脑', done: false };
        store.moves.set(repo, job);
        moveStore(runner, port, repo, String(body.to ?? ''), text => { job.step = text; })
          .then(out => Object.assign(job, { done: true, ok: true, ...out }), err => Object.assign(job, { done: true, ok: false, error: plain(err) }));
        return reply(200, { ok: true });
      }
    }

    if (req.method !== 'POST') return false;
    const body = await readJsonBody(req);
    if (route === '/api/store/new') {
      if (!loopback) return reply(403, { error: '请在这台电脑自己的浏览器里新建' });
      return reply(200, { ok: true, ...await store.create(body.name, { folder: body.folder }) });
    }
    // The rest is between paired computers: it needs this computer's own key, even from a program running on it.
    if (!runner.config.ui?.accessToken || !matches(req.headers.authorization, `Bearer ${runner.config.ui.accessToken}`)) return reply(403, { error: '请到主电脑上操作' });
    if (route === '/api/store/entry') return reply(200, { ok: true, entry: store.entry() });
    const repo = normalizeRepoSlug(body.repo);
    if (route === '/api/store/state') return reply(200, await stateOf(runner, repo));
    if (route === '/api/store/point') return reply(200, await runner.setProjectStore(repo, { url: body.url ?? null, entry: body.entry ?? null }));
    if (route === '/api/store/begin') { startJob(runner, body.what, { ...body, repo }); return reply(200, { ok: true }); }
  } catch (err) {
    return reply(400, { error: plain(err) });
  }
  return false;
}
