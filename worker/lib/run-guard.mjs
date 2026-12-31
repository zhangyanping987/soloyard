// Pure zero-dependency task-level circuit breaker (loop / stuck / mass-delete guard)
// and daily run/duration budget evaluator. Prevents runaway overnight quota burn.

const ERROR_LINE_RE = /\b(Error|TypeError|ReferenceError|SyntaxError|AssertionError|Traceback|FAIL|ERR!|panic:|exit code [1-9]|Command failed)\b/i;

export function getLocalDateKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function normalizeErrorLine(line) {
  return String(line ?? '')
    .trim()
    // Strip ANSI escape codes
    .replace(/\u001b\[[0-9;]*m/g, '')
    // Strip ISO timestamps & clock times
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, '<time>')
    // Strip UUIDs & long hex hashes
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    // Strip line/column numbers (:12:34)
    .replace(/:\d+:\d+\b/g, ':<ln>')
    .replace(/\s+/g, ' ')
    .slice(0, 180)
    .toLowerCase();
}

// Recording, building or rendering can keep a tool busy this long without a word.
const QUIET_WORK_MINUTES = 60;

export function createLoopDetector(cfg = {}, { now = Date.now(), heavy = false } = {}) {
  const enabled = cfg?.enabled !== false;
  const maxRepeatErrors = Math.max(2, Number(cfg?.maxRepeatErrors ?? 4) || 4);
  const idleMinutes = Math.max(0, Number(cfg?.idleMinutes ?? 25) || 0);
  const maxDeletedFiles = Math.max(5, Number(cfg?.maxDeletedFiles ?? 40) || 40);
  const maxDeletedLines = Math.max(200, Number(cfg?.maxDeletedLines ?? 2000) || 2000);
  const errorDebounceMs = Math.max(0, Number(cfg?.errorDebounceMs ?? 3_000));

  const startedAt = now;
  let lastActivityAt = now;
  let lastProgressAt = now;
  let lastTouchedKey = '';
  let lastErrorSig = '';
  let lastErrorAt = 0;
  let lastErrorSample = '';
  let repeatCount = 0;

  return {
    onChunk(chunk, at = Date.now()) {
      if (!enabled) return;
      const text = String(chunk ?? '');
      if (!text.trim()) return;
      lastActivityAt = at;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !ERROR_LINE_RE.test(line)) continue;
        const sig = normalizeErrorLine(line);
        if (!sig) continue;
        if (sig === lastErrorSig) {
          if (at - lastErrorAt >= errorDebounceMs) {
            repeatCount += 1;
            lastErrorAt = at;
          }
        } else {
          lastErrorSig = sig;
          lastErrorSample = line.slice(0, 160);
          repeatCount = 1;
          lastErrorAt = at;
        }
      }
    },

    noteFileChange(touchedKey, at = Date.now()) {
      if (!enabled) return;
      const next = String(touchedKey ?? '');
      if (next && next !== lastTouchedKey) {
        lastTouchedKey = next;
        lastProgressAt = at;
        repeatCount = 0;
        lastErrorSig = '';
      }
    },

    check({ deletedFiles = 0, insertions = 0, deletions = 0, now: at = Date.now() } = {}) {
      if (!enabled) return null;
      if (deletedFiles >= maxDeletedFiles || (deletions >= maxDeletedLines && deletions > insertions * 4)) {
        return {
          code: 'mass_delete',
          conclusion: `安全熔断：检测到异常大面积删除（删 ${deletedFiles} 个文件 / -${deletions} 行），已暂停并保留改动`,
          action: '请先人工检查工作区 diff，确认无误删后再继续或打回重做',
          detail: `deletedFiles=${deletedFiles}, deletions=${deletions}, insertions=${insertions}`,
        };
      }
      if (repeatCount >= maxRepeatErrors) {
        return {
          code: 'repeated_error',
          conclusion: `防空转熔断：同一报错连续出现 ${repeatCount} 次，已停下并保留当前成果`,
          action: `排查重复报错后重新派单：${lastErrorSample}`,
          detail: `repeatCount=${repeatCount}, error=${lastErrorSample}`,
        };
      }
      if (idleMinutes > 0) {
        // Silence only means something from a tool that talks while it works. Many print nothing until they
        // are done, and heavy work is quiet by nature: both get longer.
        const talks = lastActivityAt - startedAt > 2 * 60_000;
        const limitMinutes = talks && !heavy ? idleMinutes : Math.max(idleMinutes, QUIET_WORK_MINUTES);
        const noProgressMs = at - Math.max(lastProgressAt, startedAt);
        const quietMs = at - lastActivityAt;
        const minQuietMs = Math.min(idleMinutes, 5) * 60_000;
        if (noProgressMs >= limitMinutes * 60_000 && quietMs >= minQuietMs) {
          const mins = Math.round(noProgressMs / 60_000);
          return {
            code: 'no_progress',
            conclusion: `卡滞熔断：已 ${mins} 分钟没有文件进展或新输出，已停下并保留现场`,
            action: '查看运行日志确认是否卡在交互提示或网络问题，然后重派或换工具',
            detail: `noProgressMinutes=${mins}`,
          };
        }
      }
      return null;
    },

    getState() {
      return { enabled, repeatCount, lastErrorSample, lastActivityAt, lastProgressAt };
    },
  };
}

function sumScopeUsage(runs, todayKey, predicate) {
  let count = 0;
  let minutes = 0;
  for (const r of runs) {
    if (!r || r.kind !== 'run') continue;
    if (['env_error', 'aborted'].includes(r.status)) continue;
    const startMs = Date.parse(r.startedAt ?? '');
    if (!Number.isFinite(startMs)) continue;
    if (getLocalDateKey(startMs) !== todayKey) continue;
    if (!predicate(r)) continue;
    count += 1;
    const endMs = r.endedAt ? Date.parse(r.endedAt) : Date.now();
    if (Number.isFinite(endMs) && endMs > startMs) {
      minutes += (endMs - startMs) / 60_000;
    }
  }
  return { runs: count, minutes: Math.round(minutes * 10) / 10 };
}

function checkLimit(scope, label, usage, limit) {
  if (!limit || typeof limit !== 'object') return null;
  const maxRuns = Number(limit.dailyRuns);
  if (Number.isFinite(maxRuns) && maxRuns > 0 && usage.runs >= maxRuns) {
    return {
      ok: false,
      scope,
      reason: 'daily_runs_exceeded',
      conclusion: `${label}已达今日运行次数上限（${usage.runs}/${maxRuns} 次），已暂停自动接新活`,
      action: '明天自动恢复；如需继续可在配置中调高 budgets 或手动干预',
      usage,
    };
  }
  const maxMin = Number(limit.dailyMinutes);
  if (Number.isFinite(maxMin) && maxMin > 0 && usage.minutes >= maxMin) {
    return {
      ok: false,
      scope,
      reason: 'daily_minutes_exceeded',
      conclusion: `${label}已达今日时长上限（${usage.minutes}/${maxMin} 分钟），已暂停自动接新活`,
      action: '明天自动恢复；如需继续可在配置中调高 budgets 或手动干预',
      usage,
    };
  }
  return null;
}

export function evaluateDailyBudget({ budgets = null, runs = [], repo = '', roleId = '', now = Date.now() } = {}) {
  const todayKey = getLocalDateKey(now);
  if (!budgets || typeof budgets !== 'object') {
    return { ok: true, today: todayKey, usage: { global: { runs: 0, minutes: 0 } } };
  }
  const globalUsage = sumScopeUsage(runs, todayKey, () => true);
  const repoUsage = repo ? sumScopeUsage(runs, todayKey, r => r.repo === repo) : { runs: 0, minutes: 0 };
  const roleUsage = roleId ? sumScopeUsage(runs, todayKey, r => (!repo || r.repo === repo) && r.role === roleId) : { runs: 0, minutes: 0 };
  const usage = { global: globalUsage, project: repoUsage, role: roleUsage };

  const globalHit = checkLimit('global', '本机全局', globalUsage, budgets);
  if (globalHit) return { ...globalHit, today: todayKey, usage: { ...usage } };

  const projLimit = repo && budgets.perProject && typeof budgets.perProject === 'object' ? budgets.perProject[repo] : null;
  const projHit = checkLimit('project', `项目 ${repo}`, repoUsage, projLimit);
  if (projHit) return { ...projHit, today: todayKey, usage: { ...usage } };

  const roleLimit = roleId && budgets.perRole && typeof budgets.perRole === 'object' ? budgets.perRole[roleId] : null;
  const roleHit = checkLimit('role', `岗位 ${roleId}`, roleUsage, roleLimit);
  if (roleHit) return { ...roleHit, today: todayKey, usage: { ...usage } };

  return { ok: true, today: todayKey, usage };
}
