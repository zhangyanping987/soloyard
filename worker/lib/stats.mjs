// How each AI does: runs come from every computer's audit.log, verdicts from the notes in plan.md,
// which every computer shares. Nothing here reads prompts, logs or accounts.
import fs from 'node:fs';
import path from 'node:path';
import { gitExecAsync, sshEnv } from './git-engine.mjs';

const MIN = 60_000;
const RETRY = ['env_error', 'aborted', 'interrupted'];

const readLines = (file, activity) => {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { if (activity && line.trim()) activity.incomplete = true; return null; }
    }).filter(Boolean);
  } catch (err) {
    if (activity && err.code !== 'ENOENT') activity.incomplete = true;
    return [];
  }
};

const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

// Real usage only, in the tool's own unit. Tools that print none stay unknown; nothing is estimated.
export function readUsage(output, known = []) {
  const out = {};
  const take = o => {
    const u = o?.usage ?? {};
    const input = num(u.input_tokens ?? u.inputTokens);
    const output_ = num(u.output_tokens ?? u.outputTokens);
    if (input !== null || output_ !== null) out.tokens = (input ?? 0) + (output_ ?? 0);
    const usd = num(o?.total_cost_usd);
    if (usd !== null) out.cost = { amount: usd, currency: 'USD' };
    const amount = num(u.cost?.amount);
    if (amount !== null && /^[A-Z]{3}$/.test(u.cost.currency ?? '')) out.cost = { amount, currency: u.cost.currency };
  };
  for (const o of known) take(o);
  for (const line of String(output ?? '').split('\n')) {
    if (!line.startsWith('{') || !/usage|cost/.test(line)) continue;
    try { take(JSON.parse(line)); } catch { /* cut off, or not a report */ }
  }
  return Object.keys(out).length ? out : null;
}

// One record per runId, whatever was logged twice or left without an end.
export function readRuns(dataDir, { active = new Set(), activity } = {}) {
  const runs = new Map();
  for (const e of [...readLines(path.join(dataDir, 'audit.log.1'), activity), ...readLines(path.join(dataDir, 'audit.log'), activity)]) {
    if (activity && Number.isFinite(Date.parse(e.ts))) {
      activity.firstAt ??= e.ts;
      // Only timestamps and stable event codes leave the node, never raw error messages or notes.
      if (['node_pause', 'node_resume'].includes(e.event)) {
        activity.events.push({ event: e.event, ts: e.ts });
      } else if (e.task && e.repo && ['task_dispatch', 'task_review', 'dispatch_error', 'review_error'].includes(e.event) && !e.deduplicated) {
        const event = e.event === 'task_review' ? e.verdict : e.event;
        if (['task_dispatch', 'accept', 'redo', 'dispatch_error', 'review_error'].includes(event)) {
          const reason = e.error === '额度用完或请求太频繁' ? 'quota' :
            e.error === '网络不通' || /^连不上 ?(?:GitHub|存代码的电脑)/.test(e.error ?? '') ? 'network' : null;
          activity.events.push({ event, ts: e.ts, repo: e.repo, task: Number(e.task), reason });
        }
      }
    }
    if (!e.runId || !e.repo || !e.task) continue;
    if (!Number.isFinite(Date.parse(e.ts))) { if (activity) activity.incomplete = true; continue; }
    const started = e.event === 'run_start' || e.event === 'review_start';
    if (started) {
      if (runs.has(e.runId)) continue;
      runs.set(e.runId, {
        runId: e.runId, kind: e.event === 'run_start' ? 'run' : e.question ? 'answer' : 'review',
        repo: e.repo, task: Number(e.task), role: e.role ?? '', pc: e.pc ?? '', cli: e.cli ?? '', model: e.model ?? '',
        startedAt: e.ts, endedAt: null, status: active.has(e.runId) ? 'running' : 'interrupted',
      });
      continue;
    }
    const run = runs.get(e.runId);
    // A retry belongs to the same run. Attribute its final verdict to the
    // replacement without counting the original attempt as a second delivery.
    if (run && !run.endedAt && e.event === 'model_fallback' && e.toModel) run.model = e.toModel;
    if (run && !run.endedAt && e.event === 'review_fallback' && e.toCli) {
      run.cli = e.toCli;
      run.model = e.model ?? '';
    }
    if (!['run_end', 'task_review', 'review_error', 'review_skipped'].includes(e.event)) continue;
    if (!run) { if (activity) activity.incomplete = true; continue; }
    if (run.endedAt) continue;
    run.endedAt = e.finishedAt ?? e.ts;
    if (e.event === 'run_end') run.handoffAt = e.ts;
    run.status = e.event === 'run_end' ? e.status : e.event === 'review_error' ? 'env_error' : 'done';
    if (e.usage) run.usage = e.usage;
  }
  return [...runs.values()];
}

const STAMP = '(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d) ?([+-]\\d\\d):?(\\d\\d)';
const at = m => Date.parse(`${m[1].replace(' ', 'T')}:00${m[2]}:${m[3]}`);
const minutes = text => {
  const h = /(\d+) 小时/.exec(text)?.[1] ?? 0;
  const m = /(\d+) 分/.exec(text)?.[1] ?? 0;
  const s = /(\d+) 秒/.exec(text)?.[1] ?? 0;
  return Number(h) * 60 + Number(m) + Number(s) / 60 || null;
};

// The deliveries written in a task's note, each with the verdict it got.
export function readDeliveries(note) {
  const found = [];
  const text = String(note ?? '');
  const scan = (re, make) => { for (const m of text.matchAll(new RegExp(re, 'g'))) found.push({ index: m.index, ...make(m) }); };
  scan(`执行：([\\w.-]+)@([\\w.-]+)（([^（）]+)），完成 ${STAMP}(?:（用时 ([^（）]+)）)?(，阻塞：)?`, m => ({
    type: 'delivery', role: m[1], pc: m[2], cli: m[3].trim(), finishedAt: at([0, m[4], m[5], m[6]]), minutes: minutes(m[7] ?? ''), blocked: Boolean(m[8]), verdict: '',
  }));
  scan(`打回 ${STAMP}`, m => ({ type: 'redo', at: at(m) }));
  scan(`(?:^|；)\\s*曾?(?:验收通过|通过验收) ${STAMP}`, m => ({ type: 'accept', at: at(m) }));
  const out = [];
  for (const f of found.sort((a, b) => a.index - b.index)) {
    const last = out[out.length - 1];
    if (f.type === 'delivery') out.push(f);
    // Sending stuck work out again is not a rejection of what was handed in.
    else if (last && !(f.type === 'redo' && last.blocked)) {
      // The last word on a delivery counts: accepted without being handed in again means the rejection was taken back.
      last.verdict = f.type;
      if (Number.isFinite(f.at)) last.verdictAt = new Date(f.at).toISOString();
    }
  }
  return out.map(({ index, type, ...d }) => d);
}

// Tasks moved out of plan.md after acceptance.
export async function readArchive({ mirrorPath, branch = 'dev', repo, sshKeyPath = null }) {
  const env = { ...sshEnv(sshKeyPath), GIT_LFS_SKIP_SMUDGE: '1' };
  const text = await gitExecAsync(mirrorPath, ['show', `refs/remotes/origin/${branch}:docs/tasks/done.md`], { env, timeoutMs: 20_000 }).catch(() => '');
  return text.split(/\r?\n/).flatMap(line => {
    const cells = line.trim().split(/(?<!\\)\|/);
    if (cells.length < 6 || cells[0] !== '' || !/^\d+$/.test(cells[1].trim())) return [];
    const note = cells.slice(5).join('|');
    // Only what these computers did: older ways of working left no comparable record.
    return /执行：[\w.-]+@[\w.-]+（/.test(note) ? [{ repo, id: Number(cells[1].trim()), title: cells[2].trim(), status: cells[4].trim() === '放弃' ? 'cancelled' : 'done', note }] : [];
  });
}

// Joins the runs of all computers with the deliveries in the notes. A delivery whose computer sent no
// record (older version, cleaned up) still counts, without a run id.
export function buildRecords({ runs = [], tasks = [] }) {
  const byId = new Map();
  for (const r of runs) if (!byId.get(r.runId)?.endedAt) byId.set(r.runId, r);
  const records = [...byId.values()].filter(r => r.kind === 'run').map(r => ({ ...r, title: '', verdict: '', first: false }));
  const reviews = [...byId.values()].filter(r => r.kind !== 'run');
  const seen = new Set();
  for (const t of tasks) {
    const key = `${t.repo}#${t.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const r of records) if (r.repo === t.repo && r.task === t.id) r.title = t.title;
    readDeliveries(t.note).forEach((d, i) => {
      if (!Number.isFinite(d.finishedAt)) return;
      let rec = records.find(r => !r.delivered && r.repo === t.repo && r.task === t.id && r.role === d.role && r.pc === d.pc
        && Date.parse(r.startedAt) - 2 * MIN <= d.finishedAt && r.endedAt && d.finishedAt <= Date.parse(r.endedAt) + 2 * MIN);
      rec ??= records.find(r => !r.delivered && r.status === 'interrupted' && r.repo === t.repo && r.task === t.id &&
        r.role === d.role && r.pc === d.pc && Date.parse(r.startedAt) - 2 * MIN <= d.finishedAt);
      if (!rec) {
        rec = {
          runId: null, kind: 'run', repo: t.repo, task: t.id, title: t.title, role: d.role, pc: d.pc, cli: d.cli, model: '',
          startedAt: new Date(d.finishedAt - (d.minutes ?? 0) * MIN).toISOString(), endedAt: new Date(d.finishedAt).toISOString(), noDuration: d.minutes === null,
        };
        records.push(rec);
      }
      Object.assign(rec, { delivered: true, status: d.blocked ? 'blocked' : 'done', verdict: d.verdict, verdictAt: d.verdictAt ?? null });
      rec.first = i === 0;
    });
    // First judged delivery: earlier ones that were only stuck do not count against anybody.
    const mine = records.filter(r => r.repo === t.repo && r.task === t.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const r of mine) r.first = false;
    const judged = mine.find(r => r.verdict);
    if (judged) judged.first = true;
  }
  return { records, reviews };
}

const FIELDS = { cli: r => r.cli, role: r => r.role, repo: r => r.repo, pc: r => r.pc, model: r => r.model || '' };

export function filterRecords(records, { since = 0, ...want } = {}) {
  return records.filter(r => Date.parse(r.startedAt) >= since
    && Object.entries(FIELDS).every(([k, get]) => want[k] === undefined || want[k] === '' || get(r) === (want[k] === 'unknown' ? '' : want[k])));
}

export function summarize(records, by = 'cli') {
  const groups = new Map();
  for (const r of records) {
    const key = (FIELDS[by] ?? FIELDS.cli)(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups].map(([key, rows]) => {
    const taskKey = r => `${r.repo}#${r.task}`;
    const judged = rows.filter(r => r.first);
    const timed = rows.filter(r => r.endedAt && !r.noDuration && !RETRY.includes(r.status));
    const ms = timed.reduce((sum, r) => sum + Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt)), 0);
    const costs = {};
    for (const r of rows) if (r.usage?.cost) costs[r.usage.cost.currency] = (costs[r.usage.cost.currency] ?? 0) + r.usage.cost.amount;
    const withTokens = rows.filter(r => r.usage?.tokens !== undefined);
    return {
      key,
      tasks: new Set(rows.map(taskKey)).size,
      runs: rows.length,
      retries: rows.filter(r => RETRY.includes(r.status)).length,
      blocked: rows.filter(r => r.status === 'blocked').length,
      accepted: new Set(rows.filter(r => r.verdict === 'accept').map(taskKey)).size,
      redo: rows.filter(r => r.verdict === 'redo').length,
      judged: judged.length,
      firstPass: judged.filter(r => r.verdict === 'accept').length,
      timedRuns: timed.length,
      minutes: Math.round(ms / MIN),
      usage: { runs: rows.filter(r => r.usage).length, tokens: withTokens.length ? withTokens.reduce((s, r) => s + r.usage.tokens, 0) : null, costs },
    };
  }).sort((a, b) => b.tasks - a.tasks || b.runs - a.runs);
}
