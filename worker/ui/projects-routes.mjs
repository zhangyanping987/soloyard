// Moving projects around: export to a file, import from one, or hand a project from one computer to another.
import path from 'node:path';
import { applyRolePresetUpsert, resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { migrateFromPollDir } from '../lib/migrate.mjs';
import { exportProjects, previewTransfer, readTransferFile, rolesFor, usableClis, withoutCommands } from '../lib/project-transfer.mjs';
import { callPeerTransport, invalidatePeerCache } from './peers-routes.mjs';
import { shareStore } from './store-routes.mjs';

// Only local workflows use this client. Guard the originating route before making
// a request; it must not accept a peer's request and reissue it as a local one.
const localCall = (runner, port) => async (subPath, { method = 'GET', body = null } = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${subPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-af-source': 'ui', ...(runner?.config?.ui?.accessToken ? { Authorization: `Bearer ${runner.config.ui.accessToken}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(40_000),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

// The same few console calls, whichever computer they go to; computers on an older version answer them too.
export function nodeClient(runner, id, port) {
  if (!id || id === 'local') return { id: 'local', name: runner?.config?.pc ?? 'local', raw: localCall(runner, port) };
  const peer = runner?.getPeerWithSecret?.(id);
  if (!peer) throw new Error(`没有这台电脑：${id}`);
  return {
    id,
    name: peer.name || id,
    raw: async (subPath, { method = 'GET', body = null } = {}) => {
      let res;
      try {
        res = await callPeerTransport(runner, peer, subPath, { method, body, timeoutMs: 30_000 });
      } catch (err) {
        throw new Error(`连不上 ${peer.name || id}：${err?.message ?? '网络错误'}`);
      }
      let data = {};
      try { data = JSON.parse(res.bodyBuffer.toString('utf8') || '{}'); } catch { /* not JSON */ }
      return { status: res.status, data };
    },
  };
}

export async function ask(node, subPath, opts) {
  const { status, data } = await node.raw(subPath, opts);
  if (status < 200 || status >= 300) throw new Error(`${node.name}：${data?.error || `没有成功（${status}）`}`);
  return data;
}

async function moveProject(runner, port, { repo, from, to, tools = {}, keepWatching = false, dryRun = true }) {
  const source = nodeClient(runner, from, port);
  const target = nodeClient(runner, to, port);
  if (source.id === target.id) throw new Error('要选两台不同的电脑');
  const [srcCfg, srcStatus, dstCfg, dstDoctor] = await Promise.all([
    ask(source, '/api/config'), ask(source, '/api/status'), ask(target, '/api/config'), ask(target, '/api/doctor'),
  ]);
  const found = (srcCfg.projects ?? []).find(p => p.repo === repo);
  if (!found) throw new Error(`${source.name} 上没有这个项目`);
  const [project] = exportProjects({ projects: [found] }).projects;
  const usable = usableClis(dstDoctor);
  const there = (dstCfg.projects ?? []).find(p => p.repo === repo);
  const running = (srcStatus.activeRuns ?? []).filter(r => r.repo === repo).flatMap(r => (Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task]));
  const [preview] = previewTransfer([project], { existing: dstCfg.projects ?? [], usable });
  if (dryRun) {
    return { dryRun: true, from: source.name, to: target.name, running, project: preview, clis: (dstDoctor.clis ?? []).filter(c => usable.includes(c.name)).map(c => ({ name: c.name, displayName: c.displayName || c.name })) };
  }
  const busy = nums => new Error(`${source.name} 正在做 #${nums.join('、#')}，等做完再搬`);
  if (running.length) throw busy(running);

  // Add it there first; only when that worked is it taken away here, so a failure never loses the settings.
  const kept = there?.roles ?? [];
  const moved = rolesFor({ ...project, roles: project.roles.filter(r => !kept.some(k => k.id === r.id)) }, { usable, tools });
  if (target.id !== 'local') await shareStore(runner, port, repo, target.id);
  const saved = await ask(target, '/api/config/project', { method: 'POST', body: { ...project, displayName: project.displayName ?? '', roles: [...kept, ...moved] } });
  if (saved.syncError) throw new Error(`已加到 ${target.name}，但它还读不到这个项目：${saved.syncError}。${source.name} 上的先没动，弄好后再搬一次`);

  const now = (await ask(source, '/api/status')).activeRuns?.filter(r => r.repo === repo).flatMap(r => (Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task])) ?? [];
  if (now.length) throw new Error(`已加到 ${target.name}；${source.name} 刚接了 #${now.join('、#')}，等做完后再点一次就行`);
  if (keepWatching) await ask(source, '/api/config/project', { method: 'POST', body: { ...project, displayName: project.displayName ?? '', roles: [] } });
  else await ask(source, `/api/config/project?repo=${encodeURIComponent(repo)}`, { method: 'DELETE' });
  for (const n of [source, target]) if (n.id !== 'local') invalidatePeerCache(runner, n.id);
  runner?._writeAudit?.({ event: 'project_move', repo, from: source.id, to: target.id, source: 'ui' });
  return { ok: true, repo, from: source.name, to: target.name, roles: moved.map(r => r.id), skipped: project.roles.filter(r => kept.some(k => k.id === r.id)).map(r => r.id) };
}

export async function handleProjectRoutes(req, res, url, route, { loopback, runner, port, sendJson, readJsonBody, verifyRepoFn }) {
  if (!route.startsWith('/api/projects/')) return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  try {
    if (route === '/api/projects/export' && req.method === 'GET') {
      return reply(200, exportProjects(runner?.config, url.searchParams.getAll('repo')));
    }

    if (route === '/api/projects/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let file;
      let warnings = [];
      if (body?.pollDir) {
        if (!loopback) return reply(403, { error: '旧设置只能在它所在的那台电脑上导入' });
        const old = migrateFromPollDir(path.resolve(String(body.pollDir)));
        warnings = old.warnings;
        if (!old.workerConfig.projects.length) return reply(400, { error: warnings.join('\n') || '这个文件夹里没找到旧的接活设置' });
        file = readTransferFile({ kind: 'agent-fleet-projects', version: 1, projects: old.workerConfig.projects.filter(p => /^[^/\s]+\/[^/\s]+$/.test(p.repo)) });
      } else {
        file = readTransferFile(body?.file);
      }
      const doctor = runner?.doctorReport ?? await runner?.refreshDoctor?.();
      const usable = usableClis(doctor);
      if (body?.dryRun !== false) {
        return reply(200, {
          dryRun: true,
          from: file.from,
          warnings,
          projects: previewTransfer(file.projects, { existing: runner?.config?.projects ?? [], usable }),
          clis: (doctor?.clis ?? []).filter(c => usable.includes(c.name)).map(c => ({ name: c.name, displayName: c.displayName || c.name })),
        });
      }
      const results = [];
      for (const want of Array.isArray(body.projects) ? body.projects : []) {
        const found = file.projects.find(x => x.repo === want?.repo);
        if (!found) continue;
        const p = want.commands === true ? found : withoutCommands(found);
        try {
          const roles = rolesFor(p, { usable, tools: want.tools });
          const reason = runner.codeUrl?.(p.repo) ? '' : await verifyRepoFn?.({ repo: p.repo, branch: p.branch });
          if (reason) throw new Error(reason);
          const out = await runner.upsertProject({ ...p, displayName: p.displayName ?? '', roles });
          results.push({ repo: p.repo, ok: true, warning: out.syncError ?? '' });
        } catch (err) {
          results.push({ repo: p.repo, ok: false, error: err?.message ?? '没导入成功' });
        }
      }
      if (!results.length) return reply(400, { error: '没有选要导入的项目' });
      const known = new Set((runner.config.rolePresets ?? []).map(p => p.key));
      for (const preset of file.rolePresets.filter(p => !known.has(p.key))) {
        try { applyRolePresetUpsert(runner.config, preset); } catch { /* a bad template is not worth failing the import */ }
      }
      runner.saveConfig?.();
      for (const r of results) runner._writeAudit?.({ event: 'project_import', repo: r.repo, status: r.ok ? 'success' : 'failed', ...(r.error ? { error: r.error } : {}), source: 'ui' });
      return reply(200, { ok: results.every(r => r.ok), results });
    }

    if (route === '/api/projects/move' && req.method === 'POST') {
      if (!loopback) return reply(403, { error: '请到主电脑上操作' });
      if (resolveEffectiveNodeRole(runner?.config ?? {}) === 'worker') return reply(403, { error: '这台是干活的电脑，请到主电脑上操作' });
      const body = await readJsonBody(req);
      return reply(200, await moveProject(runner, port, { ...body, dryRun: body?.dryRun !== false }));
    }
  } catch (err) {
    return reply(400, { error: err?.message ?? '没有成功' });
  }
  return false;
}
