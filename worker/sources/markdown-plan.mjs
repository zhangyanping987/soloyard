// Markdown `plan.md` TaskSource — 100% compatible with existing `plan.md` tables.
// Supports dependencies (`等 N`; `等 N 验收` also waits for its acceptance), parallel groups (`并行A`), `由...做` (with numbered-role boundary!),
// `用户当面叫`, `暂停领新任务`, AND live overlay of active `refs/claims/*` leases.
import { builtinModules } from 'node:module';
import { reviewStage, taskReviewMode } from '../lib/ai-review.mjs';
import { openQuestion } from '../lib/questions.mjs';
import { planParallelWaits } from '../lib/conflict-guard.mjs';
import { parseOptions } from '../lib/task-options.mjs';

const HOUR = 36e5;
const STALE_MS = 3 * HOUR;

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Match role name with numeric boundary so "工程师1" never matches "工程师10".
export function matchesRole(text, names) {
  if (!text || !Array.isArray(names) || names.length === 0) return false;
  const hasNumbered = /(?:工程师|研究员|角色|dev-?|art-?)\d+/i.test(text);
  const pool = hasNumbered ? names.filter(n => /\d/.test(n)) : [];
  const candidates = pool.length > 0 ? pool : names;
  return candidates.some(name => {
    const clean = String(name).trim();
    if (!clean) return false;
    const re = /\d$/.test(clean)
      ? new RegExp(`${escapeRe(clean)}(?!\\d)`, 'i')
      : new RegExp(escapeRe(clean), 'i');
    return re.test(text);
  });
}

// Where the record starts. Before it stands what was asked for; after it stand reports and reasons in plain words.
const RECORD_RE = /(?:^|[；;。，,|]\s*)(?:执行[：:]|阻塞[：:]|(?:曾)?(?:开始|完成|打回|回答|提问|自动续做|不做了|放回|换人|验收通过|通过验收|负责人拿不准|要用户定|待复核(?: (?:lead|gm))?) ?\d{4}-\d)/;
// In the record only a clause that is nothing but an order counts: “界面那三处要等 174 接上才算完” orders nothing.
const TAG_LIST = '[A-Za-z0-9][A-Za-z0-9._:=-]*(?:\\s*[,，、]\\s*[A-Za-z0-9][A-Za-z0-9._:=-]*)*';
const ORDER_RE = new RegExp(`(?<=^|[；;。，,|]\\s*)(?:${[
  '等 ?\\d+(?:\\s*[、,，和]\\s*\\d+)*(?: ?验收(?:通过)?)?',
  '(?:改|换|现)?由(?!于)[^，,；;。|]{1,14}?做', '并行[A-Z]', `(?:节点|node|需|needs|占|slots)\\s*[:：]\\s*${TAG_LIST}`, '用户当面叫',
].join('|')})(?=\\s*(?:$|[；;。，,|]))`, 'g');

const recordAt = note => { const m = RECORD_RE.exec(note); return m ? m.index : note.length; };

// Only the words that are meant for the system. Every field of a task is read from this.
export function systemText(note) {
  const text = String(note ?? '');
  const at = recordAt(text);
  if (at === text.length) return text;
  return [text.slice(0, at), ...(text.slice(at).match(ORDER_RE) ?? [])].filter(Boolean).join('；');
}

// Changes only what counts: the request, and the orders in the record. Reports stay as they were written.
export function editSystemText(note, change) {
  const text = String(note ?? '');
  const at = recordAt(text);
  const head = change(text.slice(0, at));
  const tail = text.slice(at).replace(ORDER_RE, order => change(order) || '\0').replace(/\s*[；;，,。]\s*\0/g, '').replace(/\0/g, '');
  return (head ? head + tail : tail.replace(/^[；;，,。]\s*/, ''));
}

export function extractAssignee(note) {
  return systemText(note).match(/由([^，,；;。|]{1,40}?)做/)?.[1]?.trim() ?? null;
}

export function extractParallelGroup(note) {
  return systemText(note).match(/并行([A-Z])/)?.[1] ?? null;
}

export function extractWaits(note) {
  return [...systemText(note).matchAll(/等 ?(\d+(?:\s*[、,，和]\s*\d+)*)(?!\d| ?(?:小时|分钟|秒|天))/g)]
    .flatMap(w => w[1].match(/\d+/g).map(Number));
}

// `等 1、2 验收` (or `验收通过`): finished is not enough, those tasks must have been accepted.
export function extractAcceptedWaits(note) {
  return [...systemText(note).matchAll(/等 ?(\d+(?:\s*[、,，和]\s*\d+)*) ?验收(?!标准)/g)]
    .flatMap(w => w[1].match(/\d+/g).map(Number));
}

// `验收通过` marks the task itself as accepted, except inside `等 N 验收通过`, which is about another task.
const ACCEPTED_RE = /(等 ?\d+(?:\s*[、,，和]\s*\d+)* ?)?验收通过/g;
// Only as a statement of its own: “尚未验收通过”, “如果验收通过再发版”, “验收通过了吗” or “验收通过标准” accept nothing.
// templates/merge-finish.mjs has the same line; a test keeps them equal.
const ACCEPTED_MARK_RE = /(?:^|[；;。，,|（(])\s*(?:(?:已经?|整批|二次|负责人|总经理|用户)(?:\s*AI)?\s*[:：]?\s*)*验收通过了?(?=\s*(?:$|\d{4}-\d|[；;。，,、|（()）：:!！]))(?!\s*[，,、：:。!！（(]?\s*(?:[^；;。|，,\d]{0,2}[?？]|[^；;。|，,\d]{0,3}吗|(?:待|等|需)[^；;。|，,）)]{0,10}(?:确认|确定|复核|核实|拍板)|(?:未|尚未|暂未|还没有?)(?:确认|确定)))/;

export function isAcceptedNote(note) {
  return ACCEPTED_MARK_RE.test(String(note ?? ''));
}

export function replaceAcceptedMark(note, replacement) {
  return String(note ?? '').replace(ACCEPTED_RE, (all, wait) => (wait ? all : replacement));
}

const TAG_CLAUSE_RE = (prefix) => new RegExp(
  `${prefix}\\s*[:：]\\s*([\\s\\S]*?)(?=[；;。|]|[,，、]\\s*(?=(?:需|needs|占|slots|节点|node)\\s*[:：]|并行[A-Z]|等\\s*\\d|由[^，,；;。|]{1,40}?做|用户当面叫)|$)`,
  'gi'
);

export function extractNeeds(note) {
  const out = [];
  const seen = new Set();
  for (const m of systemText(note).matchAll(TAG_CLAUSE_RE('(?:需|needs)'))) {
    for (const raw of m[1].split(/[,，、\s]+/)) {
      const tag = raw.trim().toLowerCase();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function extractSlots(note) {
  const slots = {};
  for (const m of systemText(note).matchAll(TAG_CLAUSE_RE('(?:占|slots)'))) {
    for (const raw of m[1].split(/[,，、\s]+/)) {
      const token = raw.trim().toLowerCase();
      if (!token) continue;
      const kv = token.match(/^([a-z0-9._-]+)(?:[:=](\d+))?$/);
      if (!kv) continue;
      const val = kv[2] ? Math.max(1, Number(kv[2])) : 1;
      slots[kv[1]] = Math.max(slots[kv[1]] ?? 0, val);
    }
  }
  return slots;
}

const CODE = new Set([...builtinModules, 'test', 'sqlite', 'sea']);

export function extractTargetPc(note) {
  const text = systemText(note);
  const m = text.match(/节点\s*[:：]\s*([a-z0-9][a-z0-9._-]{0,30})/i)
    // `node:test` or `node:fs` in the middle of a sentence is code, not a computer.
    ?? text.match(/(?:^|[；;，,。、|])\s*node\s*[:：]\s*([a-z0-9][a-z0-9._-]{0,30})/i);
  return m && !(/^node/i.test(m[0].replace(/^[；;，,。、|\s]+/, '')) && CODE.has(m[1].toLowerCase())) ? m[1].trim() : null;
}

function parseStamp(note, word) {
  const re = new RegExp(`${word} (\\d{4}-\\d\\d-\\d\\d) (\\d\\d:\\d\\d)(?: ?([+-]\\d\\d):?(\\d\\d))?`, 'g');
  const m = [...note.matchAll(re)].pop();
  if (!m) return null;
  const zone = m[3] ? `${m[3]}:${m[4]}` : '+08:00';
  return Date.parse(`${m[1]}T${m[2]}:00${zone}`);
}

export function parseMarkdownPlan(text, { activeClaims = [], repo = '', now = Date.now(), reviewPolicy = {} } = {}) {
  const paused = /^[\s>*-]*暂停领新任务/m.test(text);
  const hasHeader = /^\| *# *\|/m.test(text);
  if (!hasHeader) return { ok: false, paused, tasks: [], error: 'plan.md table header not found' };

  const claimByTask = new Map();
  for (const c of activeClaims) {
    if (c && (!c.repo || !repo || c.repo === repo)) {
      const expMs = Date.parse(c.expiresAt ?? '');
      if (!Number.isFinite(expMs) || expMs > now) claimByTask.set(Number(c.task), c);
    }
  }

  const tasks = [];
  for (const line of String(text).split(/\r?\n/)) {
    // `\|` is a bar inside a cell, not the end of it.
    const cells = line.trim().split(/(?<!\\)\|/);
    if (cells.length < 6 || cells[0] !== '' || !/^\d+$/.test(cells[1].trim())) continue;
    const id = Number(cells[1].trim());
    const title = cells[2].trim().replaceAll('\\|', '|');
    const source = cells[3].trim();
    const rawState = cells[4].trim();
    const note = cells.slice(5).join('|').replace(/[| ]+$/, '').trim();

    let status = 'todo';
    if (rawState === '进行中') status = 'running';
    else if (rawState === '已做') status = isAcceptedNote(note) ? 'done' : 'review';
    else if (rawState === '阻塞') status = 'blocked';
    else if (rawState === '放弃') status = 'cancelled';

    const claim = claimByTask.get(id) ?? null;
    if (claim && status === 'todo') {
      status = 'running';
    }

    const parsedOpts = parseOptions(note);
    const question = status === 'blocked' ? openQuestion(parsedOpts.note) : null;
    const reviewMode = taskReviewMode(note);
    const judged = status === 'review' || Boolean(question);
    const doer = [...parsedOpts.note.matchAll(/执行：([^，,；;|]*)/g)].pop()?.[1]?.trim() ?? '';
    const startedAtMs = claim?.leasedAt ? Date.parse(claim.leasedAt) : parseStamp(parsedOpts.note, '开始');
    const finishedAtMs = parseStamp(parsedOpts.note, '完成');

    tasks.push({
      id,
      repo,
      title,
      source,
      rawState,
      status,
      note,
      assignee: extractAssignee(parsedOpts.note),
      // A claim on finished work or on a question belongs to whoever is judging it.
      doer: claim && !judged ? `${claim.role}@${claim.pc}` : doer,
      ...(parsedOpts.model ? { model: parsedOpts.model } : {}),
      ...(parsedOpts.modelCli ? { modelCli: parsedOpts.modelCli } : {}),
      ...(parsedOpts.effort ? { effort: parsedOpts.effort } : {}),
      ...(parsedOpts.workPaths?.length ? { workPaths: parsedOpts.workPaths } : {}),
      ...(parsedOpts.optionError ? { optionError: parsedOpts.optionError } : {}),
      ...(question ? { question } : {}),
      ...(reviewMode !== 'auto' ? { reviewMode } : {}),
      ...(judged ? { reviewStage: reviewStage(note, { question: Boolean(question), doer, policy: reviewPolicy }), reviewingBy: claim ? `${claim.role}@${claim.pc}` : null } : {}),
      ...(reviewPolicy.autoRework === false || (reviewPolicy.maxRework != null
        && [...note.matchAll(/打回 \d{4}-/g)].length >= reviewPolicy.maxRework) ? { autoRework: false } : {}),
      parallelGroup: extractParallelGroup(parsedOpts.note),
      waits: [...new Set(extractWaits(parsedOpts.note))],
      waitsAccepted: [...new Set(extractAcceptedWaits(parsedOpts.note))],
      needs: extractNeeds(parsedOpts.note),
      slots: extractSlots(parsedOpts.note),
      targetPc: extractTargetPc(parsedOpts.note),
      inPerson: systemText(parsedOpts.note).includes('用户当面叫'),
      startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
      finishedAt: finishedAtMs ? new Date(finishedAtMs).toISOString() : null,
      claim,
      isStaleRunning: status === 'running' && !claim && startedAtMs !== null && now - startedAtMs >= STALE_MS,
    });
  }

  // Materialize implicit step gates for other consumers (advice, task cards).
  const stepIds = new Set(tasks.filter(t => t.reviewMode === 'step').map(t => t.id));
  for (const t of tasks) {
    for (const id of t.waits) if (stepIds.has(id) && !t.waitsAccepted.includes(id)) t.waitsAccepted.push(id);
  }
  markWaitLoops(tasks);
  if (tasks.some(t => t.reviewStage === 'batch_wait')) {
    // A batch ends when no independent work can proceed. A downstream task
    // awaiting acceptance (including a final report) must not hold up its own gate.
    const { active, dependenciesReady } = scheduleState(tasks);
    if (!active.some(t => t.status === 'running' || (t.status === 'todo' && dependenciesReady(t)))) {
      for (const t of tasks) {
        if (t.reviewStage === 'batch_wait') t.reviewStage = reviewStage(t.note, { doer: t.doer, policy: reviewPolicy, batchReady: true });
      }
    }
  }
  if (tasks.some(t => t.workPaths?.length)) {
    const { waits } = scheduleState(tasks);
    for (const t of tasks) {
      if (t.status === 'todo' && t.workPaths?.length) t.parallelWait = waits.get(t.id)?.message ?? '';
    }
  }
  return { ok: true, paused, tasks };
}

// Todo tasks that wait for each other (or themselves) never start. Each one in a ring gets the ring,
// written from its lowest number: [174, 181] reads “174 waits for 181, which waits for 174”.
function markWaitLoops(tasks) {
  const todo = new Map(tasks.filter(t => t.status === 'todo').map(t => [t.id, t]));
  const ringFrom = start => {
    const seen = new Set();
    const walk = (id, path) => {
      for (const next of todo.get(id).waits) {
        if (next === start) return path;
        if (!todo.has(next) || next < start || seen.has(next)) continue;
        seen.add(next);
        const found = walk(next, [...path, next]);
        if (found) return found;
      }
      return null;
    };
    return walk(start, [start]);
  };
  for (const id of [...todo.keys()].sort((a, b) => a - b)) {
    if (todo.get(id).waitLoop) continue;
    const ring = ringFrom(id);
    for (const member of ring ?? []) todo.get(member).waitLoop ??= ring;
  }
}

function scheduleState(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const maxId = Math.max(0, ...byId.keys());
  const dependenciesReady = task => task.waits.every(id => {
    const dep = byId.get(id);
    // Earlier missing IDs may have been archived. A future ID is never ready.
    if (!dep) return id <= maxId;
    const mustAccept = task.waitsAccepted?.includes(id) || dep.reviewMode === 'step';
    return dep.status === 'done' || (dep.status === 'review' && !mustAccept);
  });
  const active = tasks.filter(t => !t.inPerson);
  return { active, dependenciesReady, waits: planParallelWaits(active, dependenciesReady) };
}

export function pickNextTask(parsedPlan, role, { now = Date.now(), pc = null, filter = null, scheduleMode = 'auto_parallel' } = {}) {
  if (!parsedPlan?.ok) return { task: null, reason: parsedPlan?.error ?? 'invalid_plan' };
  if (parsedPlan.paused) return { task: null, reason: 'paused' };

  const names = [role.id, ...(role.aliases ?? [])];
  const onlyNamed = Boolean(role.onlyNamed);
  // The runner may have started additional jobs since the last plan read.
  const { active, dependenciesReady, waits } = scheduleState(parsedPlan.tasks);
  const localPc = pc ? String(pc).trim().toLowerCase() : null;

  const ownRunning = active.find(t => {
    if (t.status !== 'running' || t.isStaleRunning) return false;
    if (!matchesRole(t.doer, names)) return false;
    if (t.claim?.pc && localPc && String(t.claim.pc).trim().toLowerCase() !== localPc) return false;
    return true;
  });
  if (ownRunning) return { task: null, reason: `already_running:${ownRunning.id}` };

  // All roles and machines must agree on the head of a sequential queue.
  // Applying the role/PC filter first would let each role start a different row.
  const sequential = scheduleMode === 'sequential';
  if (sequential && active.some(t => t.status === 'running' && !t.isStaleRunning)) {
    return { task: null, reason: 'sequential' };
  }
  const canRetry = t => t.isStaleRunning && (!t.claim || Date.parse(t.claim.expiresAt ?? '') <= now);
  const head = sequential && active.find(t => (t.status === 'todo' || canRetry(t)) && dependenciesReady(t));
  let firstSkipReason = null;
  for (const t of active) {
    if (sequential && t !== head) continue;
    if (t.targetPc && localPc && String(t.targetPc).trim().toLowerCase() !== localPc) continue;
    const canTake = t.assignee === null ? !onlyNamed : matchesRole(t.assignee, names);
    if (!canTake) continue;
    if (t.status !== 'todo' && !canRetry(t)) continue;

    if (!dependenciesReady(t)) continue;
    const blocked = waits.get(t.id);
    if (blocked) {
      if (!firstSkipReason && blocked.reason !== 'sequential') firstSkipReason = blocked.message;
      continue;
    }
    if (typeof filter === 'function') {
      const verdict = filter(t);
      if (verdict === false || verdict?.ok === false) {
        if (!firstSkipReason) firstSkipReason = verdict?.reason || 'filtered';
        continue;
      }
    }
    return { task: t, reason: 'ready' };
  }
  return { task: null, reason: firstSkipReason ?? 'no_eligible_task' };
}

export function createMarkdownPlanSource() {
  return {
    name: 'markdown-plan',
    parse(text, ctx) {
      return parseMarkdownPlan(text, ctx);
    },
    pickNext(parsed, role, ctx) {
      return pickNextTask(parsed, role, ctx);
    },
    specPath(taskId) {
      return `docs/tasks/${Number(taskId)}.md`;
    },
  };
}
