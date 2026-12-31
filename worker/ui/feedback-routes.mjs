// Collects problems reported from the web page, has an AI on some computer look into each, and keeps the answers.
import { loadFeedback, newFeedback, saveFeedback, FIXES } from '../lib/feedback.mjs';
import { ask, nodeClient } from './projects-routes.mjs';

const POLL_MS = 4000;
const GIVE_UP_MS = 12 * 60_000;
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });

// The computer with the problem comes first, then this one, then the others: not every computer has a working AI.
async function investigate(runner, port, rec, pollMs) {
  const client = id => nodeClient(runner, id, port);
  const save = patch => saveFeedback(runner.dataDir, Object.assign(rec, patch));
  let context;
  try {
    context = await ask(client(rec.node), `/api/feedback/context?runId=${encodeURIComponent(rec.task?.runId ?? '')}`);
  } catch (err) {
    context = { note: `没拿到那台电脑的状态：${err?.message ?? ''}` };
  }
  const { state: _s, ...problem } = rec;
  const tried = [];
  let lastError = '';
  for (const id of new Set([rec.node, 'local', ...(runner.config?.ui?.peers ?? []).map(p => p.id)])) {
    while (tried.length < 2) {
      let node;
      let job;
      try {
        node = client(id);
        job = await ask(node, '/api/feedback/diagnose', { method: 'POST', body: { problem: { ...problem, context, tried } } });
      } catch { break; }
      if (!job?.id) break;
      save({ ai: `${job.cli}@${job.pc}` });
      const until = Date.now() + GIVE_UP_MS;
      while (job?.state === 'running' && Date.now() < until) {
        await wait(pollMs);
        job = await ask(node, `/api/feedback/diagnose?id=${job.id}`).catch(() => job);
      }
      if (job?.state === 'done') {
        const { patch = '', ...result } = job.result;
        return save({ state: ['fix', 'user'].includes(result.who) ? 'answered' : 'gm', result, patch });
      }
      tried.push(`${job?.pc}:${job?.cli}`);
      lastError = job?.error || '等太久没查完';
    }
  }
  return save({ state: 'gm', reason: tried.length ? `AI 没查成：${lastError}` : '现在没有能用的 AI 来查' });
}

function start(runner, port, rec, pollMs, inFlight) {
  inFlight.add(rec.id);
  investigate(runner, port, rec, pollMs)
    .catch(err => saveFeedback(runner.dataDir, Object.assign(rec, { state: 'gm', reason: `没查成：${err?.message ?? ''}` })))
    .finally(() => inFlight.delete(rec.id));
}

export async function handleFeedbackRoutes(req, res, url, route, { loopback, inFlight, runner, port, sendJson, readJsonBody, getStatus, pollMs = POLL_MS }) {
  if (route !== '/api/feedback' && !route.startsWith('/api/feedback/')) return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  // A peer can supply its own list and diagnostic data. Only a local operator
  // may initiate fan-out, change records, read a patch or run a repair.
  const peerRead = req.method === 'GET' && (
    (route === '/api/feedback' && url.searchParams.get('all') !== '1') ||
    route === '/api/feedback/context' || route === '/api/feedback/diagnose'
  );
  const diagnose = req.method === 'POST' && route === '/api/feedback/diagnose';
  if (!loopback && !peerRead && !diagnose) return reply(403, { error: '请在本机处理反馈' });
  if (!runner?.dataDir) return reply(400, { error: '现在用不了' });
  const nameOf = id => (id === 'local' ? runner.config?.pc : (runner.config?.ui?.peers ?? []).find(p => p.id === id)?.name) || id;
  const view = r => {
    const { patch, ...rest } = r;
    // A restart in the middle leaves nobody working on it.
    const lost = r.state === 'checking' && !inFlight.has(r.id);
    return {
      ...rest, ...(lost ? { state: 'gm', reason: '查到一半程序重启了' } : {}),
      nodeName: nameOf(r.node), hasPatch: Boolean(patch), fixLabel: FIXES[r.result?.fix]?.label ?? '',
    };
  };
  const listing = () => ({ items: loadFeedback(runner.dataDir).map(view) });
  try {
    if (route === '/api/feedback' && req.method === 'GET') {
      const out = listing();
      if (url.searchParams.get('all') !== '1') return reply(200, out);
      // Problems reported on another computer's own page are kept there; the main console shows them too.
      const others = await Promise.all((runner.config?.ui?.peers ?? []).map(p => Promise.race([
        (async () => ask(nodeClient(runner, p.id, port), '/api/feedback'))().catch(() => null), wait(6000),
      ]).then(r => (r?.items ?? []).map(i => ({ ...i, onNode: p.id, node: i.node === 'local' ? p.id : i.node })))));
      return reply(200, { items: [...out.items, ...others.flat()].sort((a, b) => String(b.at).localeCompare(String(a.at))) });
    }

    if (route === '/api/feedback' && req.method === 'POST') {
      const rec = newFeedback(await readJsonBody(req));
      const same = loadFeedback(runner.dataDir).find(r => inFlight.has(r.id) && r.node === rec.node && r.error === rec.error);
      if (!same) {
        saveFeedback(runner.dataDir, rec);
        start(runner, port, rec, pollMs, inFlight);
      }
      return reply(200, { id: (same ?? rec).id, ...listing() });
    }

    if (route === '/api/feedback/context' && req.method === 'GET') {
      return reply(200, runner.getProblemContext({ ...getStatus(), runId: url.searchParams.get('runId') ?? '' }));
    }

    if (route === '/api/feedback/diagnose' && req.method === 'POST') {
      return reply(200, runner.startDiagnosis((await readJsonBody(req))?.problem ?? {}));
    }

    if (route === '/api/feedback/diagnose' && req.method === 'GET') {
      const job = runner.getDiagnosis(url.searchParams.get('id') ?? '');
      return job ? reply(200, job) : reply(200, { state: 'failed', error: '那台电脑上的程序重启了' });
    }

    const id = req.method === 'GET' ? url.searchParams.get('id') : null;
    const body = id === null ? await readJsonBody(req) : {};
    const rec = loadFeedback(runner.dataDir).find(r => r.id === (id ?? body?.id));
    if (!rec) return reply(404, { error: '没有这条反馈' });

    if (route === '/api/feedback/patch' && req.method === 'GET') return reply(200, { id: rec.id, patch: rec.patch ?? '' });

    if (route === '/api/feedback/fix' && req.method === 'POST') {
      const fix = FIXES[rec.result?.fix];
      if (!fix) return reply(400, { error: '这个问题没有能直接点的修复' });
      const node = nodeClient(runner, rec.node, port);
      // Saved first: restarting this computer ends the program that would save it.
      saveFeedback(runner.dataDir, { ...rec, state: 'fixed', fixedAt: new Date().toISOString() });
      try {
        for (const [method, subPath, payload] of fix.calls) await ask(node, subPath, { method, ...(method === 'POST' ? { body: payload ?? {} } : {}) });
      } catch (err) {
        saveFeedback(runner.dataDir, rec);
        throw err;
      }
      runner._writeAudit?.({ event: 'feedback_fix', fix: rec.result.fix, node: nameOf(rec.node), source: String(req.headers['x-af-source'] || 'ui') });
      return reply(200, { ok: true, ...listing() });
    }

    if (route === '/api/feedback/update' && req.method === 'POST') {
      if (body.action === 'retry') {
        const { result: _r, patch: _p, reason: _w, ai: _a, note: _n, ...again } = rec;
        if (!inFlight.has(rec.id)) {
          saveFeedback(runner.dataDir, Object.assign(again, { state: 'checking' }));
          start(runner, port, again, pollMs, inFlight);
        }
        return reply(200, listing());
      }
      if (!['gm', 'done'].includes(body.action)) return reply(400, { error: '不认识这个操作' });
      if (inFlight.has(rec.id)) return reply(400, { error: 'AI 还在查，等它查完' });
      saveFeedback(runner.dataDir, {
        ...rec, state: body.action, ...(body.note ? { note: String(body.note).trim().slice(0, 1000) } : {}),
        ...(body.action === 'done' ? { doneAt: new Date().toISOString() } : {}),
      });
      return reply(200, listing());
    }
    return reply(404, { error: '没有这个接口' });
  } catch (err) {
    return reply(400, { error: err?.message ?? '没有成功' });
  }
}
