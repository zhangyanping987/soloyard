// Automatic batch completion reports (JSON + Markdown) saved locally under <dataDir>/reports/.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic, writeTextAtomic } from './state.mjs';

const MAX_REPORTS = 50;

export function buildBatchReport({ repo, tasks = [], runs = [], deviceUsage = [], now = Date.now() } = {}) {
  const repoTasks = tasks.filter(t => !repo || t.repo === repo);
  const repoRuns = runs.filter(r => !repo || r.repo === repo)
    .sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')));
  const counts = { total: repoTasks.length, done: 0, review: 0, blocked: 0, running: 0, todo: 0, cancelled: 0 };
  for (const t of repoTasks) {
    if (Object.hasOwn(counts, t.status)) counts[t.status] += 1;
  }
  const reworkCount = repoRuns.filter(r => r.verdict === 'redo').length;
  const judgedTasks = new Map();
  for (const r of repoRuns) {
    if (r.verdict === 'accept' || r.verdict === 'redo') {
      const key = JSON.stringify([r.repo, r.task]);
      if (!judgedTasks.has(key)) judgedTasks.set(key, r.verdict);
    }
  }
  const judged = judgedTasks.size;
  const firstPass = [...judgedTasks.values()].filter(v => v === 'accept').length;
  const firstPassRate = judged > 0 ? Math.round((firstPass / judged) * 100) : null;

  const byModel = new Map();
  for (const r of repoRuns) {
    const k = r.model || 'default';
    if (!byModel.has(k)) byModel.set(k, { model: k, runs: 0, accept: 0, redo: 0 });
    const m = byModel.get(k);
    m.runs += 1;
    if (r.verdict === 'accept') m.accept += 1;
    if (r.verdict === 'redo') m.redo += 1;
  }

  const actionRequired = repoTasks
    .filter(t => t.status === 'blocked' || t.reviewStage === 'user')
    .map(t => ({ id: t.id, title: t.title, status: t.status, reason: t.question?.text || '' }));

  const generatedAt = new Date(now).toISOString();
  const report = {
    repo: repo || 'ALL',
    generatedAt,
    counts,
    reworkCount,
    firstPassRate,
    actionRequired,
    tasks: repoTasks.map(t => ({
      id: t.id,
      title: t.title,
      status: t.status,
      doer: t.doer || t.assignee || '',
      ...(t.model ? { model: t.model } : {}),
    })),
    models: [...byModel.values()],
    devices: (deviceUsage ?? []).map(d => ({
      pc: d.pc,
      state: d.state,
      utilization: d.utilization,
      busyMs: d.busyMs,
      unoccupiedMs: d.unoccupiedMs,
    })),
  };

  const lines = [
    `# Batch Report · ${report.repo}`,
    '',
    `- Generated: ${generatedAt}`,
    `- Tasks: ${counts.total} total (${counts.done} done, ${counts.review} review, ${counts.blocked} blocked, ${counts.running} running, ${counts.todo} todo, ${counts.cancelled} cancelled)`,
    `- Rework count: ${reworkCount}${firstPassRate !== null ? ` · First-pass rate: ${firstPassRate}%` : ''}`,
    '',
    '## Tasks',
    ...report.tasks.map(t => `- #${t.id} [${t.status}] ${t.title}${t.doer ? ` (${t.doer})` : ''}${t.model ? ` · ${t.model}` : ''}`),
  ];
  if (report.models.length) {
    lines.push('', '## Models', ...report.models.map(m => `- ${m.model}: ${m.runs} runs (${m.accept} accept, ${m.redo} redo)`));
  }
  if (actionRequired.length) {
    lines.push('', '## Action Required', ...actionRequired.map(a => `- #${a.id} [${a.status}] ${a.title}${a.reason ? `: ${a.reason}` : ''}`));
  }
  report.markdown = `${lines.join('\n')}\n`;
  return report;
}

// Keep just the observed batch membership. A first visit to a completed plan is
// history, not a completion event. Use the same output ID if a write is retried.
export function trackBatchCompletion(dataDir, repo, tasks, readRecords = () => []) {
  const key = createHash('sha256').update(repo).digest('hex');
  const file = path.join(dataDir, 'batch-state', key + '.json');
  const state = readJsonSafe(file, null);
  const rows = tasks.filter(t => t.repo === repo && !t.inPerson);
  const pending = rows.filter(t => !['done', 'cancelled'].includes(t.status));
  if (pending.length) {
    const ids = [...new Set([...(state?.ids ?? []), ...pending.map(t => t.id)])];
    if (ids.length !== state?.ids.length) writeJsonAtomic(file, { id: state?.id ?? randomUUID(), ids });
    return null;
  }
  if (!state || !rows.length) return null;
  const ids = new Set(state.ids);
  const batch = rows.filter(t => ids.has(t.id));
  if (!batch.some(t => t.status === 'done')) {
    fs.unlinkSync(file);
    return null;
  }
  const report = buildBatchReport({ repo, tasks: batch, runs: readRecords().filter(r => ids.has(r.task)) });
  state.generatedAt ??= report.generatedAt;
  writeJsonAtomic(file, state);
  saveBatchReport(dataDir, report, state);
  fs.unlinkSync(file);
  return report;
}

function reportFiles(dir) {
  const pattern = /-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)(?:-[a-f0-9-]{36})?\.json$/;
  return fs.readdirSync(dir).filter(f => pattern.test(f)).sort((a, b) =>
    a.match(pattern)[1].localeCompare(b.match(pattern)[1]));
}

export function saveBatchReport(dataDir, report, { id = randomUUID(), generatedAt = report?.generatedAt } = {}) {
  if (!dataDir || !report) return null;
  const dir = path.join(dataDir, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const safeRepo = String(report.repo || 'ALL').replace(/[^a-zA-Z0-9._-]/g, '_');
  const stamp = new Date(generatedAt ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid report ID');
  const base = `${safeRepo}-${stamp}-${id}`;
  writeTextAtomic(path.join(dir, `${base}.md`), report.markdown || '');
  writeJsonAtomic(path.join(dir, `${base}.json`), report);
  // Prune old report pairs.
  const jsonFiles = reportFiles(dir);
  while (jsonFiles.length > MAX_REPORTS) {
    const oldest = jsonFiles.shift();
    fs.rmSync(path.join(dir, oldest), { force: true });
    fs.rmSync(path.join(dir, oldest.replace(/\.json$/, '.md')), { force: true });
  }
  return { id: base, file: path.join(dir, `${base}.json`), markdownFile: path.join(dir, `${base}.md`) };
}

export function listBatchReports(dataDir, { repo = null, limit = 20 } = {}) {
  if (!dataDir) return [];
  const dir = path.join(dataDir, 'reports');
  if (!fs.existsSync(dir)) return [];
  const files = reportFiles(dir).reverse();
  const out = [];
  for (const f of files) {
    const data = readJsonSafe(path.join(dir, f), null);
    if (!data) continue;
    if (repo && data.repo !== repo) continue;
    out.push({ id: f.replace(/\.json$/, ''), ...data });
    if (out.length >= limit) break;
  }
  return out;
}
