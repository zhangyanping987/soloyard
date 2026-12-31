// Same-device task gaps and the union of all recorded activity, including reviews.
// Times are compared as instants; equal wall-clock labels across machines are not ordering evidence.
const at = value => Date.parse(value);
const key = (repo, task) => JSON.stringify([repo, task]);
function add(map, k, value) {
  if (!map.has(k)) map.set(k, []);
  map.get(k).push(value);
}

export function annotateTimings({ records, tasks, sources, now }) {
  const events = new Map();
  const tasksById = new Map();
  const byPc = new Map();
  for (const task of tasks) {
    const k = key(task.repo, task.id);
    if (!tasksById.has(k)) tasksById.set(k, task);
  }
  for (const { pc, activity } of sources) {
    for (const e of activity?.events ?? []) {
      add(events, e.repo ? key(e.repo, e.task) : pc, { event: e.event, ts: e.ts, task: e.task, pc, reason: e.reason });
    }
  }
  for (const r of records) {
    const own = events.get(key(r.repo, r.task)) ?? [];
    // Plan timestamps have minute resolution. Prefer the exact corresponding audit event.
    const audit = r.verdictAt && own.find(e => e.event === r.verdict &&
      Math.abs(at(e.ts) - at(r.verdictAt)) < 60_000 && at(e.ts) >= at(r.endedAt));
    const reviewedAt = audit?.ts ?? r.verdictAt ?? null;
    r.timing = {
      source: r.runId ? 'audit' : 'plan', gapMs: null, overlap: false, events: [],
      reviewedAt, reviewSource: audit ? 'audit' : reviewedAt ? 'plan' : null,
      toReviewMs: at(reviewedAt) >= at(r.endedAt) ? at(reviewedAt) - at(r.endedAt) : null,
    };
    if (r.pc) add(byPc, r.pc, r);
  }
  for (const [pc, rows] of byPc) {
    let previousEnd = null;
    for (const r of rows.sort((a, b) => at(a.startedAt) - at(b.startedAt))) {
      const start = at(r.startedAt);
      const end = r.status === 'running' ? now : at(r.endedAt);
      // An unmatched delivery or an interrupted run breaks the chain. Never invent its boundary.
      if (!r.runId || !Number.isFinite(start)) { previousEnd = null; continue; }
      const t = r.timing;
      if (previousEnd !== null) {
        t.gapMs = Math.max(0, start - previousEnd);
        t.overlap = previousEnd > start;
        if (t.gapMs > 0) {
          const taskKey = key(r.repo, r.task);
          const task = tasksById.get(taskKey);
          // Evidence during the gap is not necessarily the cause of all elapsed time.
          const evidence = [...(events.get(pc) ?? []), ...(events.get(taskKey) ?? []).filter(e =>
            e.event === 'task_dispatch' || e.event === 'redo' || (e.event === 'dispatch_error' && e.pc === pc))];
          for (const id of task?.waitsAccepted ?? []) {
            for (const e of events.get(key(r.repo, id)) ?? []) {
              if (e.event === 'accept' || e.event === 'review_error') evidence.push(e);
            }
          }
          const inGap = evidence.filter(e => at(e.ts) >= previousEnd && at(e.ts) <= start).sort((a,b) => at(a.ts) - at(b.ts));
          t.events = inGap.slice(-6);
          t.omitted = inGap.length - t.events.length;
        }
      }
      previousEnd = Number.isFinite(end) && end >= start ? Math.max(previousEnd ?? 0, end) : null;
    }
  }
}

// This describes the fleet, independent of filters on the task detail list. A new
// or unreachable agent with no evidence is never reported as an idle computer.
export function deviceUsage({ sources, since = 0, now, missing = [] }) {
  const summaries = sources.map(({ pc, activity, runs = [] }) => {
    const intervals = [];
    let partial = Boolean(activity?.incomplete);
    let first = at(activity?.firstAt);
    for (const r of runs) {
      const start = at(r.startedAt);
      if (!Number.isFinite(start)) { partial = true; continue; }
      if (!Number.isFinite(first) || start < first) first = start;
      const end = r.status === 'running' ? now : at(r.endedAt);
      if (!Number.isFinite(end) || end < start || start > now) { partial = true; continue; }
      if (end > since) intervals.push([Math.max(start, since), Math.min(end, now)]);
    }
    const from = Math.max(first, since);
    const observedMs = Number.isFinite(from) && from < now ? now - from : null;
    let busyMs = 0;
    let until = from;
    for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
      busyMs += Math.max(0, end - Math.max(start, until));
      until = Math.max(until, end);
    }
    const state = !observedMs ? 'unknown' : partial ? 'partial' : !intervals.length ? 'empty' : 'ok';
    const known = state === 'ok' || state === 'empty';
    return {
      pc, state, observedMs, from: observedMs ? new Date(from).toISOString() : null,
      busyMs: observedMs ? busyMs : null,
      unoccupiedMs: known ? observedMs - busyMs : null,
      utilization: known ? busyMs / observedMs : null,
    };
  });
  for (const peer of missing) summaries.push({ pc: peer.name, state: 'missing', utilization: null, observedMs: null, busyMs: null, unoccupiedMs: null, from: null });
  return summaries;
}
