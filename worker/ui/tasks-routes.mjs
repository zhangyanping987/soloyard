import path from 'node:path';
import { REVIEW_MODES, isGmRole } from '../lib/ai-review.mjs';
import { explainGitError, gitExecAsync } from '../lib/git-engine.mjs';
import { taskChanges } from '../lib/task-changes.mjs';
import { matchesRole } from '../sources/markdown-plan.mjs';
import { dispatchPlanTasksBatch, editPlanTask, reviewPlanTasksBatch } from '../lib/tasks-cli.mjs';
import { listFleetProjects, nudgePeers } from './peers-routes.mjs';

const VALID_REVIEW_VERDICTS = new Set(['accept', 'redo', 'answer', 'escalate', 'user']);
const normRepoSlug = s => String(s ?? '').toLowerCase().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');

const CHANGES_CACHE_MAX = 40;
const CHANGES_TTL_ACTIVE_MS = 30_000;
const CHANGES_TTL_DONE_MS = 10 * 60_000;
const changesCache = new Map();

function cacheSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export async function handleTaskRoutes(req, res, url, route, { runner, dataDir, isWorkerNode, dispatchTaskFn, reviewTaskFn, reviewTasksBatchFn = reviewPlanTasksBatch, editTaskFn = editPlanTask, sendJson, readJsonBody }) {
  const reply = (status, data) => { sendJson(res, status, data); return true; };
  if (route === '/api/tasks/review' && req.method === 'POST') {
    if (isWorkerNode) {
      return reply(403, { error: '这台是干活的电脑，请到主电脑上验收或打回' });
    }
    const body = await readJsonBody(req);
    const repo = String(body?.repo ?? '').trim();
    const id = Number(body?.task);
    const reviewer = String(body?.reviewer ?? body?.dispatchedBy ?? '').trim();
    if (!repo || !Number.isInteger(id) || id <= 0) return reply(400, { error: '缺少仓库或任务号' });
    if (/^lead:/i.test(reviewer) && reviewer.slice(5).trim().toLowerCase() !== repo.toLowerCase()) {
      return reply(403, { error: '项目负责人只能验收自己仓库的任务' });
    }
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === repo);
    try {
      const out = await reviewTaskFn({
        repo,
        url: proj?.url ?? runner?.codeUrl?.(repo) ?? null,
        branch: String(body?.branch ?? proj?.branch ?? 'dev').trim() || 'dev',
        id,
        verdict: body?.verdict,
        note: [
          Array.isArray(body?.selected) && body.selected.length ? `选用 ${body.selected.map(String).join('、')}` : '',
          String(body?.note ?? '').trim(),
        ].filter(Boolean).join('；'),
        reviewer: reviewer || '用户',
        ...(body?.startNow === true ? { startNow: true } : {}),
        sshKeyPath: proj?.sshKeyPath ?? null,
        dataDir: runner?.dataDir ?? dataDir ?? null,
      });
      runner?._writeAudit?.({
        event: 'task_review',
        source: String(req.headers['x-af-source'] || 'ui'),
        repo, task: id, title: out.title, verdict: out.verdict, reviewer: reviewer || '用户', ...(out.wasBlocked ? { wasBlocked: true } : {}),
      });
      if (proj && runner?.evaluateRepo) runner.evaluateRepo(repo).catch(() => {});
      nudgePeers(runner, repo).catch(() => {});
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '验收失败' });
    }
  }

  if (route === '/api/tasks/review-batch' && req.method === 'POST') {
    if (isWorkerNode) {
      return reply(403, { error: '这台是干活的电脑，请到主电脑上验收或打回' });
    }
    const body = await readJsonBody(req);
    const repo = String(body?.repo ?? '').trim();
    const rawReviews = Array.isArray(body?.reviews) ? body.reviews : [];
    const reviewer = String(body?.reviewer ?? body?.dispatchedBy ?? '').trim();
    if (!repo || rawReviews.length === 0) return reply(400, { error: '缺少仓库或批量验收列表' });
    if (rawReviews.length > 50) return reply(400, { error: '单次最多批量验收 50 条任务' });
    if (/^lead:/i.test(reviewer) && normRepoSlug(reviewer.slice(5).trim()) !== normRepoSlug(repo)) {
      return reply(403, { error: '项目负责人只能验收自己仓库的任务' });
    }
    const reviews = [];
    for (let i = 0; i < rawReviews.length; i += 1) {
      const item = rawReviews[i] ?? {};
      const id = Number(item.task ?? item.id);
      const verdict = String(item.verdict ?? '').trim();
      if (!Number.isInteger(id) || id <= 0) return reply(400, { error: `第 ${i + 1} 项缺少有效的任务号` });
      if (!VALID_REVIEW_VERDICTS.has(verdict)) return reply(400, { error: `第 ${i + 1} 项的验收结论无效` });
      reviews.push({
        id,
        verdict,
        note: [
          Array.isArray(item.selected) && item.selected.length ? `选用 ${item.selected.map(String).join('、')}` : '',
          String(item.note ?? '').trim(),
        ].filter(Boolean).join('；'),
        ...(item.startNow === true ? { startNow: true } : {}),
      });
    }
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === repo);
    try {
      const out = await reviewTasksBatchFn({
        repo,
        url: proj?.url ?? runner?.codeUrl?.(repo) ?? null,
        branch: String(body?.branch ?? proj?.branch ?? 'dev').trim() || 'dev',
        reviews,
        reviewer: reviewer || '用户',
        sshKeyPath: proj?.sshKeyPath ?? null,
        dataDir: runner?.dataDir ?? dataDir ?? null,
      });
      const source = String(req.headers['x-af-source'] || 'ui');
      for (const r of out.results ?? []) {
        if (r.skipped) continue;
        runner?._writeAudit?.({
          event: 'task_review',
          source,
          repo, task: r.id, title: r.title, verdict: r.verdict, reviewer: reviewer || '用户', ...(r.wasBlocked ? { wasBlocked: true } : {}),
        });
      }
      if (out.appliedCount > 0) {
        if (proj && runner?.evaluateRepo) runner.evaluateRepo(repo).catch(() => {});
        nudgePeers(runner, repo).catch(() => {});
      }
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '批量验收失败' });
    }
  }

  if (route === '/api/tasks/edit' && req.method === 'POST') {
    if (isWorkerNode) return reply(403, { error: '这台是干活的电脑，请到主电脑上改任务' });
    const body = await readJsonBody(req);
    const repo = String(body?.repo ?? '').trim();
    const id = Number(body?.task);
    const by = String(body?.by ?? body?.dispatchedBy ?? '').trim();
    if (!repo || !Number.isInteger(id) || id <= 0) return reply(400, { error: '缺少仓库或任务号' });
    if (/^lead:/i.test(by) && by.slice(5).trim().toLowerCase() !== repo.toLowerCase()) return reply(403, { error: '项目负责人只能改自己仓库的任务' });
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === repo);
    // Who holds a task is not written in the task list.
    const now = runner?.tasksCache?.find(t => t.repo === repo && t.id === id);
    if (now && (now.status === 'running' || now.claim || now.reviewingBy)) return reply(409, { error: `任务 #${id} 有 AI 正在做或正在验收，先让它停下来` });
    try {
      const out = await editTaskFn({
        repo, url: proj?.url ?? runner?.codeUrl?.(repo) ?? null, branch: String(body?.branch ?? proj?.branch ?? 'dev').trim() || 'dev', sshKeyPath: proj?.sshKeyPath ?? null,
        id, action: body?.action, note: String(body?.note ?? ''), by, assignee: String(body?.assignee ?? ''), targetPc: String(body?.targetPc ?? ''), waitFor: body?.waitFor ?? null,
        seenNote: typeof body?.seenNote === 'string' ? body.seenNote : null,
        dataDir: runner?.dataDir ?? dataDir ?? null,
      });
      if (!out.already) {
        runner?._writeAudit?.({
          event: 'task_edit', source: String(req.headers['x-af-source'] || 'ui'), repo, task: id, title: out.title, verdict: out.action, reviewer: by || '用户',
          ...(body?.assignee ? { assignee: String(body.assignee) } : {}), ...(body?.waitFor ? { waitFor: Number(body.waitFor) } : {}),
        });
        if (proj && runner?.evaluateRepo) runner.evaluateRepo(repo).catch(() => {});
        nudgePeers(runner, repo).catch(() => {});
      }
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '没改成' });
    }
  }

  if (route === '/api/tasks/changes' && req.method === 'GET') {
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === url.searchParams.get('repo'));
    const id = Number(url.searchParams.get('task'));
    if (!proj || !Number.isInteger(id) || id <= 0) return reply(404, { error: '这台电脑没接这个项目' });
    const branch = proj.branch ?? 'dev';
    const mirror = path.join(runner.mirrorsDir, `${proj.repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.git`);
    const snapTask = (runner.getSnapshot?.().tasks ?? []).find(t => t.repo === proj.repo && Number(t.id) === id);
    const status = String(url.searchParams.get('status') || snapTask?.status || '').trim();
    const fresh = url.searchParams.get('fresh') === '1';
    try {
      const tipSha = await gitExecAsync(mirror, ['rev-parse', `refs/remotes/origin/${branch}`]).then(s => s.trim()).catch(() => '');
      const cacheKey = `${proj.repo}#${id}:${status}:${tipSha}`;
      const ttl = status === 'done' ? CHANGES_TTL_DONE_MS : CHANGES_TTL_ACTIVE_MS;
      if (!fresh && changesCache.has(cacheKey)) {
        const hit = changesCache.get(cacheKey);
        if (Date.now() - hit.at < ttl) return reply(200, hit.data);
      }
      const data = await taskChanges(mirror, { id, branch, sshKeyPath: proj.sshKeyPath ?? null, status });
      cacheSet(changesCache, cacheKey, { data, at: Date.now() }, CHANGES_CACHE_MAX);
      return reply(200, data);
    } catch (err) {
      return reply(400, { error: explainGitError(err, { repo: proj.repo, branch, url: proj.url ?? runner?.codeUrl?.(proj.repo) }) });
    }
  }

  if (route === '/api/tasks/add' && req.method === 'POST') {
    if (isWorkerNode) {
      return reply(403, { error: '这台电脑只负责干活，派任务请到主控电脑的控制台' });
    }
    const body = await readJsonBody(req);
    const repo = String(body?.repo ?? '').trim();
    const title = String(body?.title ?? '').trim();
    if (!repo || !title) {
      return reply(400, { error: '请填写目标仓库和任务标题' });
    }
    const dispatchedBy = String(body?.dispatchedBy ?? body?.operator ?? '').trim();
    const idempotencyKey = String(body?.idempotencyKey ?? '').trim();
    const source = req.headers['x-af-source'] === 'mcp' ? 'mcp' : 'api';
    if (/^lead:/i.test(dispatchedBy)) {
      const scopeRepo = dispatchedBy.slice(5).trim();
      const norm = s => s.toLowerCase().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
      if (!scopeRepo || norm(scopeRepo) !== norm(repo)) {
        runner?._writeAudit?.({
          event: 'task_dispatch_denied',
          source,
          dispatchedBy,
          repo,
          title,
          reason: 'lead_cross_repo',
        });
        return reply(403, { error: '项目负责人仅可向本仓库下发任务' });
      }
    }
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === repo);
    const mode = body?.reviewMode ?? proj?.reviewPolicy?.defaultMode ?? runner.config?.reviewPolicy?.defaultMode ?? 'auto';
    const reviewMode = mode === 'auto+batch' ? 'auto' : mode;
    if (!REVIEW_MODES.includes(reviewMode)) return reply(400, { error: '不支持这种验收方式' });
    const assignee = String(body?.assignee ?? '').trim();
    const targetNode = String(body?.targetNode ?? '').trim();
    const fleet = await listFleetProjects(runner);
    const placed = fleet.projects.filter(p => p.repo === repo);
    const branch = String(body?.branch ?? placed[0]?.branch ?? 'dev').trim() || 'dev';
    const roles = placed.flatMap(p => (p.roles ?? []).map(r => ({ ...r, nodeName: p.nodeName, nodeId: p.nodeId })));
    const warnings = [];
    if (reviewMode === 'manager') {
      const managers = roles.filter(isGmRole);
      if (fleet.complete && managers.length === 0) return reply(400, { error: '该项目没有总经理岗位，请选择其他验收方式' });
      if (assignee && managers.some(r => matchesRole(assignee, [r.id, ...(r.aliases ?? [])]))) {
        return reply(400, { error: '执行人不能验收自己的任务' });
      }
    }
    if (fleet.complete && roles.length === 0) {
      warnings.push('还没有电脑接这个项目，任务会先放着，等加了岗位才有人做');
    } else if (fleet.complete && assignee && !roles.some(r => matchesRole(assignee, [r.id, ...(r.aliases ?? [])]))) {
      return reply(400, { error: `没有叫“${assignee}”的岗位，可选：${[...new Set(roles.map(r => r.id))].join('、')}` });
    } else if (fleet.complete && !assignee && roles.every(r => r.onlyNamed)) {
      warnings.push('现有岗位都只接点名的任务，这个任务没点名，不会有人做');
    }
    if (targetNode && !fleet.nodeNames.some(n => n.toLowerCase() === targetNode.toLowerCase())) {
      return reply(400, { error: `没有叫“${targetNode}”的电脑，可选：${[...new Set(fleet.nodeNames)].join('、')}` });
    }
    try {
      const out = await dispatchTaskFn({
        repo,
        url: proj?.url ?? runner?.codeUrl?.(repo) ?? null,
        branch,
        title,
        assignee,
        note: String(body?.note ?? '').trim(),
        dependsOn: body?.dependsOn ?? [],
        reviewMode,
        model: String(body?.model ?? '').trim(),
        modelCli: String(body?.modelCli ?? '').trim(),
        effort: String(body?.effort ?? '').trim(),
        workPaths: Array.isArray(body?.workPaths)
          ? body.workPaths
          : typeof body?.workPaths === 'string' && body.workPaths.trim()
            ? body.workPaths.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean)
            : [],
        dependsAccepted: reviewMode === 'batch' || body?.dependsAccepted === true,
        parallelGroup: String(body?.parallelGroup ?? '').trim(),
        needs: body?.needs ?? [],
        slots: body?.slots ?? [],
        targetNode,
        idempotencyKey,
        dataDir,
        sshKeyPath: proj?.sshKeyPath ?? null,
        dryRun: Boolean(body?.dryRun),
      });
      if (!body?.dryRun) {
        runner?._writeAudit?.({
          event: 'task_dispatch',
          source,
          dispatchedBy: dispatchedBy || 'manual',
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(out?.deduplicated ? { deduplicated: true } : {}),
          repo,
          task: out.id,
          title,
          assignee,
          branch,
        });
        if (!out?.deduplicated) {
          if (runner?.evaluateRepo) runner.evaluateRepo(repo).catch(() => {});
          nudgePeers(runner, repo).catch(() => {});
        }
      }
      return reply(200, { ok: true, ...out, ...(warnings.length ? { warning: warnings.join('；') } : {}) });
    } catch (err) {
      return reply(400, { error: err?.message ?? '派发任务失败' });
    }
  }
  if (route === '/api/tasks/add-batch' && req.method === 'POST') {
    if (isWorkerNode) {
      return reply(403, { error: '这台电脑只负责干活，派任务请到主控电脑的控制台' });
    }
    const body = await readJsonBody(req);
    const repo = String(body?.repo ?? '').trim();
    const rawTasks = Array.isArray(body?.tasks) ? body.tasks : [];
    if (!repo || rawTasks.length === 0) {
      return reply(400, { error: '请填写目标仓库和至少一条任务' });
    }
    if (rawTasks.length > 50) {
      return reply(400, { error: '单次最多派出 50 条任务' });
    }
    const dispatchedBy = String(body?.dispatchedBy ?? body?.operator ?? '').trim();
    const source = req.headers['x-af-source'] === 'mcp' ? 'mcp' : 'api';
    if (/^lead:/i.test(dispatchedBy)) {
      const scopeRepo = dispatchedBy.slice(5).trim();
      const norm = s => s.toLowerCase().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
      if (!scopeRepo || norm(scopeRepo) !== norm(repo)) {
        runner?._writeAudit?.({ event: 'task_dispatch_denied', source, dispatchedBy, repo, reason: 'lead_cross_repo' });
        return reply(403, { error: '项目负责人仅可向本仓库下发任务' });
      }
    }
    const proj = (runner?.config?.projects ?? []).find(p => p.repo === repo);
    const defaultModeRaw = proj?.reviewPolicy?.defaultMode ?? runner.config?.reviewPolicy?.defaultMode ?? 'auto';
    const defaultMode = defaultModeRaw === 'auto+batch' ? 'auto' : defaultModeRaw;
    const fleet = await listFleetProjects(runner);
    const placed = fleet.projects.filter(p => p.repo === repo);
    const branch = String(body?.branch ?? placed[0]?.branch ?? 'dev').trim() || 'dev';
    const roles = placed.flatMap(p => (p.roles ?? []).map(r => ({ ...r, nodeName: p.nodeName, nodeId: p.nodeId })));
    const managers = roles.filter(isGmRole);
    const warnings = [];
    if (fleet.complete && roles.length === 0) {
      warnings.push('还没有电脑接这个项目，任务会先放着，等加了岗位才有人做');
    } else if (fleet.complete && rawTasks.some(t => !String(t?.assignee ?? '').trim()) && roles.every(r => r.onlyNamed)) {
      warnings.push('现有岗位都只接点名的任务，有任务没点名，不会有人做');
    }
    const normalizedTasks = [];
    for (let i = 0; i < rawTasks.length; i += 1) {
      const item = rawTasks[i] ?? {};
      const title = String(item.title ?? '').trim();
      if (!title) return reply(400, { error: `第 ${i + 1} 条任务缺少标题` });
      const rawMode = item.reviewMode ?? defaultMode;
      const reviewMode = rawMode === 'auto+batch' ? 'auto' : rawMode;
      if (!REVIEW_MODES.includes(reviewMode)) return reply(400, { error: '不支持这种验收方式' });
      const assignee = String(item.assignee ?? '').trim();
      const targetNode = String(item.targetNode ?? '').trim();
      if (reviewMode === 'manager') {
        if (fleet.complete && managers.length === 0) return reply(400, { error: '该项目没有总经理岗位，请选择其他验收方式' });
        if (assignee && managers.some(r => matchesRole(assignee, [r.id, ...(r.aliases ?? [])]))) {
          return reply(400, { error: '执行人不能验收自己的任务' });
        }
      }
      if (fleet.complete && assignee && roles.length > 0 && !roles.some(r => matchesRole(assignee, [r.id, ...(r.aliases ?? [])]))) {
        return reply(400, { error: `没有叫“${assignee}”的岗位，可选：${[...new Set(roles.map(r => r.id))].join('、')}` });
      }
      if (targetNode && !fleet.nodeNames.some(n => n.toLowerCase() === targetNode.toLowerCase())) {
        return reply(400, { error: `没有叫“${targetNode}”的电脑，可选：${[...new Set(fleet.nodeNames)].join('、')}` });
      }
      normalizedTasks.push({
        title,
        assignee,
        note: String(item.note ?? '').trim(),
        dependsOn: item.dependsOn ?? [],
        afterIndices: Array.isArray(item.afterIndices) ? item.afterIndices : [],
        reviewMode,
        model: String(item.model ?? '').trim(),
        modelCli: String(item.modelCli ?? '').trim(),
        effort: String(item.effort ?? '').trim(),
        workPaths: Array.isArray(item.workPaths)
          ? item.workPaths
          : typeof item.workPaths === 'string' && item.workPaths.trim()
            ? item.workPaths.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean)
            : [],
        dependsAccepted: reviewMode === 'batch' || item.dependsAccepted === true,
        parallelGroup: String(item.parallelGroup ?? '').trim(),
        needs: item.needs ?? [],
        slots: item.slots ?? [],
        targetNode,
        idempotencyKey: String(item.idempotencyKey ?? '').trim(),
      });
    }
    try {
      const out = await dispatchPlanTasksBatch({
        repo,
        url: proj?.url ?? runner?.codeUrl?.(repo) ?? null,
        branch,
        tasks: normalizedTasks,
        dataDir: runner?.dataDir ?? dataDir ?? null,
        sshKeyPath: proj?.sshKeyPath ?? null,
        dryRun: Boolean(body?.dryRun),
      });
      if (!body?.dryRun) {
        let anyNew = false;
        for (let i = 0; i < out.tasks.length; i += 1) {
          const entry = out.tasks[i];
          const item = normalizedTasks[i];
          runner?._writeAudit?.({
            event: 'task_dispatch',
            source,
            dispatchedBy: dispatchedBy || 'manual',
            ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
            ...(entry?.deduplicated ? { deduplicated: true } : {}),
            repo,
            task: entry?.id,
            title: item.title,
            assignee: item.assignee,
            branch,
          });
          if (!entry?.deduplicated) anyNew = true;
        }
        if (anyNew) {
          if (runner?.evaluateRepo) runner.evaluateRepo(repo).catch(() => {});
          nudgePeers(runner, repo).catch(() => {});
        }
      }
      return reply(200, { ok: true, ...out, ...(warnings.length ? { warning: warnings.join('；') } : {}) });
    } catch (err) {
      return reply(400, { error: err?.message ?? '批量派发任务失败' });
    }
  }
  return false;
}
