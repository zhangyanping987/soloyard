// Pure, zero-dependency live progress tracker for running tasks.
// Classifies CLI output lines into structured phases and tracks live diff stats.

export const PROGRESS_PHASES = Object.freeze(['reading', 'editing', 'testing', 'waiting', 'finishing']);

export const PROGRESS_PHASE_LABELS = Object.freeze({
  reading: '读代码',
  editing: '改代码',
  testing: '跑测试',
  waiting: '等待中',
  finishing: '收尾交付',
});

const PHASE_RULES = [
  ['waiting', /\b(rate limit|429|too many requests|retrying|waiting for|sleeping|backoff|cooldown)\b|限流|等待重试|提问/i],
  ['testing', /\b(npm\s+(run\s+)?test|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test|eslint|tsc\s+--noEmit|npm\s+run\s+(check|build|lint))\b|运行测试|跑测试/i],
  ['finishing', /\b(git\s+(commit|push|status|diff\s+--stat)|summary|completed|all tests pass|envelope)\b|^结果[:：]/i],
  ['editing', /\b(edit(ed|ing)?|writ(e|ing|ten)|patch(ed|ing)?|creat(e|ed|ing)\s+file|modif(y|ied|ying)|update(d|ing)?\s+file|apply_patch|replace)\b|修改文件|写入文件/i],
  ['reading', /\b(read(ing)?|search(ing)?|grep|rg\b|find_by_name|list_dir|inspect(ing)?|analyz(e|ing)|open(ing)?\s+file)\b|阅读|排查|查看代码/i],
];

export function classifyProgressLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  for (const [phase, pattern] of PHASE_RULES) {
    if (pattern.test(text)) return phase;
  }
  return null;
}

export function createProgressTracker({
  startedAt = new Date().toISOString(),
  now = Date.now(),
  maxTimeline = 24,
  maxFiles = 20,
} = {}) {
  const parsedStart = Date.parse(startedAt);
  const startMs = Number.isFinite(parsedStart) ? parsedStart : now;
  const timelineLimit = Math.max(1, Number(maxTimeline) || 24);
  const filesLimit = Math.max(1, Number(maxFiles) || 20);

  let phase = 'reading';
  let updatedAt = now;
  let timeline = [{
    phase: 'reading',
    label: PROGRESS_PHASE_LABELS.reading,
    at: now,
    elapsedSec: 0,
  }];
  let files = [];
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;

  function setPhase(nextPhase, at = Date.now()) {
    if (!PROGRESS_PHASES.includes(nextPhase)) return false;
    updatedAt = at;
    if (nextPhase === phase) return false;
    phase = nextPhase;
    timeline.push({
      phase: nextPhase,
      label: PROGRESS_PHASE_LABELS[nextPhase],
      at,
      elapsedSec: Math.max(0, Math.round((at - startMs) / 1000)),
    });
    if (timeline.length > timelineLimit) {
      timeline = timeline.slice(-timelineLimit);
    }
    return true;
  }

  function onChunk(chunk, at = Date.now()) {
    const lines = String(chunk ?? '')
      .split(/\r?\n/)
      .map(l => l.trim())
      // The echo of the prompt and the session header are not the AI doing anything.
      .filter(l => l && !/^\{"type":"(?:user|system)"/.test(l))
      .slice(-30);
    let matched = null;
    for (const line of lines) {
      const hit = classifyProgressLine(line);
      if (hit) matched = hit;
    }
    if (!matched) return false;
    return setPhase(matched, at);
  }

  function noteDiff({ touchedFiles = [], insertions: nextIns = 0, deletions: nextDel = 0 } = {}, at = Date.now()) {
    const list = Array.isArray(touchedFiles) ? touchedFiles : [];
    const nextFiles = [...new Set(list.map(String).filter(Boolean))].slice(0, filesLimit);
    const nextFilesChanged = list.length;
    const normIns = Number(nextIns) || 0;
    const normDel = Number(nextDel) || 0;
    const changed = nextFilesChanged !== filesChanged
      || normIns !== insertions
      || normDel !== deletions
      || nextFiles.join(',') !== files.join(',');
    files = nextFiles;
    filesChanged = nextFilesChanged;
    insertions = normIns;
    deletions = normDel;
    updatedAt = at;
    if (filesChanged > 0 && phase === 'reading') {
      setPhase('editing', at);
      return true;
    }
    return changed;
  }

  function snapshot(at = Date.now()) {
    return {
      phase,
      label: PROGRESS_PHASE_LABELS[phase] ?? phase,
      updatedAt,
      elapsedSec: Math.max(0, Math.round((at - startMs) / 1000)),
      filesChanged,
      insertions,
      deletions,
      files: [...files],
      timeline: timeline.map(entry => ({ ...entry })),
    };
  }

  return { setPhase, onChunk, noteDiff, snapshot };
}
