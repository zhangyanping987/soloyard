// What the AI on the main computer recommends for finished or stuck tasks, and the one click that does it.
import {
  ADVICE_MODES, adviceKey, adviceMode, adviceSig, knownAdvice, loadAdvice, mayApplyAlone, runAdvice, saveAdvice, waitingOn, waitIsOver, waitsForUser,
} from '../lib/advice.mjs';
import { resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { FIXES } from '../lib/feedback.mjs';
import { retryOffline } from '../lib/git-engine.mjs';
import { reviewPlanTask } from '../lib/tasks-cli.mjs';
import { nudgePeers } from './peers-routes.mjs';
import { ask, nodeClient } from './projects-routes.mjs';

const LOOK_MS = 60_000;
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });
const NO_AI = '没有能用的 AI';
const NO_AI_RETRY_MS = 60 * 60_000;

const LABELS = { accept: '验收通过', redo: '重新派出去', reassign: '换人做', fix: '修好再派', answer: '照这个回答' };
const labelOf = (r, need) => (!LABELS[r?.action] ? ''
  : r.action === 'reassign' ? `换${r.roleName}做`
    : r.action === 'fix' ? `${FIXES[r.fix]?.label ?? '修好'}，再派一次`
      : r.action === 'redo' && need === 'review' ? '打回返工' : LABELS[r.action]);

export async function fleetView(runner, port) {
  const ov = await ask(nodeClient(runner, 'local', port), '/api/fleet/overview');
  const places = (ov.nodes ?? []).flatMap(n => (n.projects ?? []).map(p => ({ ...p, nodeId: n.id, nodeName: n.name, pc: n.status?.pc || n.name })));
  const rolesOf = repo => places.filter(p => p.repo === repo).flatMap(p => (p.roles ?? []).map(r => ({ ...r, nodeId: p.nodeId, nodeName: p.nodeName, pc: p.pc })));
  return { tasks: ov.tasks ?? [], nodes: ov.nodes ?? [], places, rolesOf };
}

// The computer that did the work, or the one its project is on.
const workNode = (view, task) => {
  const pc = String(task.doer ?? '').match(/@([^（(]+)/)?.[1]?.trim() || task.targetPc;
  return view.nodes.find(n => pc && [n.id, n.name, n.status?.pc].includes(pc))?.id ?? task.sourceNode ?? 'local';
};

export async function applyAdvice(runner, port, view, task, rec, { byItself = false, reviewFn = reviewPlanTask, fallbackBranch = 'dev' } = {}) {
  const r = rec.result;
  const place = view.places.find(p => p.repo === task.repo);
  const reviewer = `主控 AI ${rec.ai}`.slice(0, 60);
  if (r.action === 'fix') {
    const node = nodeClient(runner, rec.node, port);
    for (const [method, subPath, payload] of FIXES[r.fix].calls) await ask(node, subPath, { method, ...(method === 'POST' ? { body: payload ?? {} } : {}) });
  }
  const verdict = r.action === 'accept' ? 'accept' : r.action === 'answer' ? 'answer' : 'redo';
  await retryOffline(() => reviewFn({
    repo: task.repo, url: place?.url ?? null, branch: place?.branch ?? fallbackBranch, id: task.id, verdict, reviewer,
    note: r.action === 'accept' ? [r.note, `查了：${r.checked.join('；')}`].filter(Boolean).join('。') : r.note || r.cause,
    assign: r.action === 'reassign' ? { who: r.roleName, pc: r.rolePc } : null, sshKeyPath: place?.sshKeyPath ?? null,
  }));
  runner._writeAudit?.({ event: 'task_review', source: byItself ? 'advice-auto' : 'advice', repo: task.repo, task: task.id, title: task.title, verdict, reviewer });
  saveAdvice(runner.dataDir, adviceKey(task), { ...rec, state: 'applied', byItself, appliedAt: new Date().toISOString() });
  runner.evaluateRepo?.(task.repo)?.catch?.(() => {});
  nudgePeers(runner, task.repo).catch(() => {});
}

async function think(runner, port, view, task, { working, adviseFn = runAdvice, pollMs = 2000 } = {}) {
  const key = adviceKey(task);
  if (working.size) return working.has(key);
  const roles = view.rolesOf(task.repo);
  const need = waitsForUser(task, roles) || (task.question ? 'answer' : task.status === 'review' ? 'review' : task.status === 'blocked' ? 'blocked' : '');
  if (!need) return false;
  const node = workNode(view, task);
  const rec = { sig: adviceSig(task), need, node, title: task.title, status: task.status, noteEnd: String(task.note ?? '').slice(-60), at: new Date().toISOString(), state: 'checking' };
  const save = patch => saveAdvice(runner.dataDir, key, Object.assign(rec, patch));
  const known = knownAdvice(task, view.tasks);
  if (known) return save({ state: 'ready', result: known, waitingOn: waitingOn(known, task, view.tasks) });
  working.add(key);
  try {
    save({});
    const look = runId => ask(nodeClient(runner, node, port), `/api/feedback/context?runId=${encodeURIComponent(runId)}`);
    let context = await look(task.lastRunId ?? '').catch(() => ({ note: '没拿到那台电脑的状态' }));
    // Which run it was is only in that computer's records.
    const ran = (context.recentEvents ?? []).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(e => e?.repo === task.repo && e.task === task.id && e.runId && e.event?.startsWith('run_')).pop();
    if (!context.runLogTail && ran) context = await look(ran.runId).catch(() => context);
    const place = view.places.find(p => p.repo === task.repo);
    const tried = [];
    let error = '';
    while (tried.length < 2) {
      let job = runner.startDiagnosis({ error: `任务 #${task.id} 要处理`, tried }, {
        diagnose: (cli, _problem, config, opts) => adviseFn(cli, { task, need, roles, branch: place?.branch ?? 'dev', url: place?.url ?? null, context }, config, {
          ...opts, mirrorsDir: runner.mirrorsDir, workspacesDir: runner.workspacesDir, sshKeyPath: place?.sshKeyPath ?? null,
        }),
      });
      if (job.none && job.reason !== NO_AI && !tried.length) { saveAdvice(runner.dataDir, key, null); return false; } // busy: next round
      if (job.none) { error ||= '主控电脑上没有能用的 AI'; save({ noAi: !tried.length }); break; }
      const { id } = job;
      save({ ai: `${job.cli}@${job.pc}` });
      while (job?.state === 'running') { await wait(pollMs); job = runner.getDiagnosis(id); }
      if (job?.state === 'done') { save({ state: 'ready', result: job.result, waitingOn: waitingOn(job.result, task, view.tasks) }); return true; }
      tried.push(`${job?.pc}:${job?.cli}`);
      error = job?.error || '没查成';
    }
    save({ state: 'failed', error });
  } catch (err) {
    save({ state: 'failed', error: err?.message ?? '没查成' });
  } finally {
    working.delete(key);
  }
  return false;
}

// Looks at what waits for the user, one task at a time, and once per situation: advice costs quota.
export async function adviceRound(runner, port, opts = {}) {
  const { working = new Set() } = opts;
  const mode = adviceMode(runner.config);
  if (mode === 'off' || working.size || resolveEffectiveNodeRole(runner.config ?? {}) === 'worker') return null;
  const view = await fleetView(runner, port);
  const known = loadAdvice(runner.dataDir);
  for (const task of view.tasks) {
    if (!waitsForUser(task, view.rolesOf(task.repo))) continue;
    const key = adviceKey(task);
    const old = known[key];
    const again = old?.noAi && Date.now() - Date.parse(old.at) > NO_AI_RETRY_MS;
    if (old?.sig !== adviceSig(task) || again || waitIsOver(old, task, view.tasks)) await think(runner, port, view, task, { ...opts, working });
    const rec = loadAdvice(runner.dataDir)[key];
    if (mode === 'auto' && rec?.state === 'ready' && !rec.applyError && mayApplyAlone(rec.result, task)) {
      // The task may have moved on while the AI was reading.
      const now = await fleetView(runner, port);
      const latest = now.tasks.find(t => adviceKey(t) === key);
      if (!latest || adviceSig(latest) !== rec.sig) continue;
      await applyAdvice(runner, port, now, latest, rec, { ...opts, byItself: true })
        .catch(err => saveAdvice(runner.dataDir, key, { ...rec, applyError: err?.message ?? '没有成功' }));
    }
  }
  return true;
}

export function startAdviceLoop(runner, port, { everyMs = LOOK_MS, working = new Set() } = {}) {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    adviceRound(runner, port, { working }).catch(() => {}).finally(() => { busy = false; });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function handleAdviceRoutes(req, res, url, route, { loopback, working, runner, port, sendJson, readJsonBody, reviewFn = reviewPlanTask, adviseFn = runAdvice, pollMs }) {
  if (route !== '/api/advice' && !route.startsWith('/api/advice/')) return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  if (!loopback) return reply(403, { error: '请在本机查看和处理建议' });
  if (!runner?.dataDir) return reply(400, { error: '现在用不了' });
  const isWorker = resolveEffectiveNodeRole(runner.config ?? {}) === 'worker';
  const listing = () => ({
    mode: adviceMode(runner.config), usable: !isWorker,
    items: Object.fromEntries(Object.entries(loadAdvice(runner.dataDir)).map(([k, r]) => [k, {
      ...r, label: labelOf(r.result, r.need),
      // A restart in the middle leaves nobody working on it.
      ...(r.state === 'checking' && !working.has(k) ? { state: 'failed', error: '查到一半程序重启了' } : {}),
    }])),
  });
  if (route === '/api/advice' && req.method === 'GET') return reply(200, listing());
  if (isWorker) return reply(403, { error: '这台是干活的电脑，请到主电脑上操作' });
  try {
    const body = await readJsonBody(req);
    if (route === '/api/advice/mode' && req.method === 'POST') {
      if (!ADVICE_MODES.includes(body?.mode)) return reply(400, { error: '不认识这个选项' });
      runner.config.advice = { ...(runner.config.advice ?? {}), mode: body.mode };
      runner.saveConfig?.();
      runner._writeAudit?.({ event: 'advice_mode', mode: body.mode, source: String(req.headers['x-af-source'] || 'ui') });
      return reply(200, listing());
    }
    const apply = route === '/api/advice/apply';
    if (req.method !== 'POST' || !(apply || route === '/api/advice')) return reply(404, { error: '没有这个接口' });
    const view = await fleetView(runner, port);
    const task = view.tasks.find(t => t.repo === body?.repo && t.id === Number(body?.task));
    if (!task) return reply(404, { error: '没有这个任务' });
    const key = adviceKey(task);
    if (!apply) {
      if (working.size && !working.has(key)) return reply(409, { error: 'AI 正在看另一个任务，等它看完' });
      if (!working.has(key)) think(runner, port, view, task, { working, adviseFn, ...(pollMs ? { pollMs } : {}) }).catch(() => {});
      return reply(200, listing());
    }
    const rec = loadAdvice(runner.dataDir)[key];
    if (rec?.state !== 'ready' || !LABELS[rec.result?.action]) return reply(400, { error: '还没有能照着做的意见' });
    if (rec.sig !== adviceSig(task)) return reply(409, { error: '任务已经变了，让 AI 重新看一遍' });
    await applyAdvice(runner, port, view, task, rec, { reviewFn });
    return reply(200, listing());
  } catch (err) {
    return reply(400, { error: err?.message ?? '没有成功' });
  }
}
