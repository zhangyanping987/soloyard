// Agent-friendly task dispatch helper for `plan.md` TaskSource.
// Appends new numbered tasks cleanly and optionally pushes to the target branch using git-engine.mjs
// (reusing spare-IP failover and saved GitHub token fallback automatically).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGitIdentity, explainGitError, gitExec, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { plainNote, REVIEW_MODES } from './ai-review.mjs';
import { optionTag } from './task-options.mjs';
import { askedLevelMark, openQuestion } from './questions.mjs';
import { editSystemText, extractAssignee, extractWaits, isAcceptedNote, replaceAcceptedMark } from '../sources/markdown-plan.mjs';

function escapePipe(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function composeStructuredTaskNote({
  note = '',
  parallelGroup = '',
  needs = [],
  slots = [],
  targetNode = '',
} = {}) {
  const base = escapePipe(note);
  const tags = [];
  const rawPg = escapePipe(parallelGroup).replace(/^并行/, '').trim();
  if (rawPg && !new RegExp(`并行\\s*${rawPg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(base)) {
    tags.push(`并行${rawPg}`);
  }
  const needList = (Array.isArray(needs) ? needs : String(needs ?? '').split(/[,，\s]+/))
    .map(s => escapePipe(s).trim())
    .filter(Boolean);
  if (needList.length > 0 && !/(?:需|needs)\s*[:：]/i.test(base)) {
    tags.push(`需:${needList.join(',')}`);
  }
  let slotList = [];
  if (Array.isArray(slots)) {
    slotList = slots.map(s => escapePipe(s).trim()).filter(Boolean);
  } else if (slots && typeof slots === 'object') {
    slotList = Object.entries(slots)
      .filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => (Number(v) === 1 ? escapePipe(k) : `${escapePipe(k)}:${Number(v)}`));
  } else if (typeof slots === 'string' && slots.trim()) {
    slotList = slots.split(/[,，\s]+/).map(s => escapePipe(s).trim()).filter(Boolean);
  }
  if (slotList.length > 0 && !/(?:占|slots)\s*[:：]/i.test(base)) {
    tags.push(`占:${slotList.join(',')}`);
  }
  const cleanNode = escapePipe(targetNode).trim();
  if (cleanNode && !/(?:节点|node)\s*[:：]/i.test(base)) {
    tags.push(`节点:${cleanNode}`);
  }
  return [...tags, base].filter(Boolean).join('；');
}

// Accepted tasks may be moved out of the table, and their numbers must not be given out again:
// branches, records and other tasks still refer to them.
export function highestArchivedId(dir) {
  let max = 0;
  const seen = n => { if (Number(n) > max) max = Number(n); };
  try {
    let names;
    try { names = gitExec(dir, ['ls-tree', '--name-only', 'HEAD', 'docs/tasks/']).split('\n').map(f => path.posix.basename(f)); } catch { names = fs.readdirSync(path.join(dir, 'docs', 'tasks')); }
    for (const f of names) seen(f.match(/^(\d{1,6})\.md$/)?.[1] ?? 0);
    for (const m of fs.readFileSync(path.join(dir, 'docs', 'tasks', 'done.md'), 'utf8').matchAll(/^\|\s*(\d{1,6})\s*\|/gm)) seen(m[1]);
  } catch { /* no archive */ }
  return max;
}

const PLAN_TABLE = '| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|';
export const EMPTY_PLAN = `# Plan\n\n${PLAN_TABLE}\n`;

export function appendPlanTask(
  planText,
  { title, type = '计划', assignee = '', note = '', dependsOn = [], dependsAccepted = false, reviewMode = 'auto', model = '', modelCli = '', effort = '', workPaths = [], parallelGroup = '', needs = [], slots = [], targetNode = '', usedIds = 0 } = {}
) {
  const cleanTitle = escapePipe(title);
  if (!cleanTitle) throw new Error('任务标题不能为空');

  const raw = String(planText ?? '');
  const lines = raw ? raw.split(/\r?\n/) : [];
  let maxId = Number(usedIds) || 0;
  let lastRowIdx = -1;
  let hasTableHeader = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\|\s*#\s*\|/.test(line)) hasTableHeader = true;
    const m = line.match(/^\|\s*(\d+)\s*\|/);
    if (m) {
      const id = Number(m[1]);
      if (Number.isFinite(id) && id > maxId) maxId = id;
      lastRowIdx = i;
    } else if (/^\|\s*[-:]+\s*\|/.test(line) && lastRowIdx < i) {
      lastRowIdx = i;
    }
  }

  const nextId = maxId + 1;
  if (!REVIEW_MODES.includes(reviewMode)) throw new Error('不支持这种验收方式');
  const parts = reviewMode === 'auto' ? [] : ['[review:' + reviewMode + ']'];
  const optTag = optionTag({ model, modelCli, effort, workPaths });
  if (optTag) parts.push(optTag);
  const cleanAssignee = escapePipe(assignee);
  if (cleanAssignee) parts.push(`由 ${cleanAssignee} 做`);
  const inputs = Array.isArray(dependsOn) ? dependsOn : String(dependsOn ?? '').split(/[,，\s、]+/).filter(Boolean);
  const deps = inputs.map(x => Number(x))
    .filter(n => Number.isInteger(n) && n > 0);
  // Lower numbers missing from the table were archived after acceptance; higher ones never existed.
  const unknown = deps.filter(d => d > maxId);
  if (unknown.length > 0) throw new Error(`前置任务 #${unknown.join('、#')} 不存在（现在最大是 #${maxId}）`);
  if (reviewMode === 'manager' && cleanAssignee === 'gm') throw new Error('执行人不能验收自己的任务');
  if (reviewMode === 'batch') {
    if (!cleanAssignee) throw new Error('请选择负责整批复核的岗位');
    const ids = new Set(lines.flatMap(line => {
      const match = line.match(/^\|\s*(\d+)\s*\|/);
      return match ? [Number(match[1])] : [];
    }));
    if (!deps.length || deps.length !== inputs.length || deps.some(id => !ids.has(id))) throw new Error('整批复核需要填写当前任务表中的任务号');
    dependsAccepted = true;
  }
  if (deps.length > 0) parts.push(`等 ${deps.join('、')}${dependsAccepted ? ' 验收' : ''}`);
  if (reviewMode === 'batch') parts.push('整批二次验收。对照各项交付物和验收记录，独立检查最终版本、相互影响与遗漏。汇总证据、未测内容和需要处理的问题，提交一份报告。不改原成果，不发布');
  const structuredNote = composeStructuredTaskNote({ note: replaceAcceptedMark(note, '通过验收'), parallelGroup, needs, slots, targetNode });
  if (structuredNote) parts.push(structuredNote);
  const fullNote = parts.join('；');

  const row = `| ${nextId} | ${cleanTitle} | ${escapePipe(type) || '计划'} | 待做 | ${fullNote} |`;

  if (!hasTableHeader || lastRowIdx < 0) {
    const content = raw.trim() ? `${raw.trimEnd()}\n\n${PLAN_TABLE}\n${row}\n` : `${EMPTY_PLAN}${row}\n`;
    return { id: nextId, row, content };
  }

  lines.splice(lastRowIdx + 1, 0, row);
  let content = lines.join('\n');
  if (!content.endsWith('\n')) content += '\n';
  return { id: nextId, row, content };
}

export function repoToUrl(repo) {
  const raw = String(repo ?? '').trim();
  if (!raw) throw new Error('缺少仓库名（如 owner/repo）');
  if (raw.includes('://') || raw.startsWith('git@')) return raw;
  return `https://github.com/${raw.replace(/\.git$/i, '')}.git`;
}

const repoLocks = new Map();
const memoryIdempotency = new Map(); // fallback when dataDir is not supplied
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const IDEMPOTENCY_MAX_ENTRIES = 500;

function withRepoLock(repoKey, fn) {
  const prev = repoLocks.get(repoKey) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const chained = prev.then(() => gate, () => gate);
  repoLocks.set(repoKey, chained);
  return prev.then(fn, fn).finally(() => {
    release();
    if (repoLocks.get(repoKey) === chained) repoLocks.delete(repoKey);
  });
}

function idempotencyFilePath(dataDir) {
  return path.join(dataDir, 'task-idempotency.json');
}

function loadIdempotencyStore(dataDir) {
  if (!dataDir) return memoryIdempotency;
  const file = idempotencyFilePath(dataDir);
  if (!fs.existsSync(file)) return new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return new Map();
    return new Map(Object.entries(parsed));
  } catch {
    return new Map();
  }
}

function saveIdempotencyStore(dataDir, map) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || (v.at && now - Number(v.at) > IDEMPOTENCY_TTL_MS)) map.delete(k);
  }
  while (map.size > IDEMPOTENCY_MAX_ENTRIES) {
    map.delete(map.keys().next().value);
  }
  if (!dataDir) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = idempotencyFilePath(dataDir);
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* non-fatal */ }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Only the files needed: a full clone brings every picture of a big project along, for one line of text.
const PLAN_FILES = ['plan.md', 'docs/tasks/done.md'];

export async function cloneFiles({ remoteUrl, branch, env, dir, files }) {
  const opts = { env: { ...env, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 45_000 };
  // A broken-off try leaves files behind, and git does not clone into a folder that has any.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await gitExecAsync(dir, ['clone', '-q', '--depth', '1', '--filter=blob:none', '--no-checkout', '-b', branch, remoteUrl, dir], opts);
  await gitExecAsync(dir, ['config', 'core.sparseCheckout', 'true'], opts);
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'sparse-checkout'), files.map(f => `/${f}\n`).join(''));
  await gitExecAsync(dir, ['checkout', '-q', branch], opts);
}

// Clone the branch (or reuse a persistent sparse-checkout cache), apply `edit(text) -> { content, message, result }`, and push, re-reading on conflicts.
async function editPlan({ remoteUrl, branch, env, edit, dryRun = false, file = 'plan.md', dataDir = null }) {
  const files = file === 'plan.md' ? PLAN_FILES : [file];
  const useCache = Boolean(dataDir);
  const cacheKey = useCache
    ? crypto.createHash('sha1').update(`${remoteUrl}\0${branch}\0${files.join(',')}`).digest('hex').slice(0, 16)
    : '';
  const workDir = useCache
    ? path.join(dataDir, 'plan-edit', cacheKey)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'af-dispatch-'));
  try {
    let refreshed = false;
    if (
      useCache
      && fs.existsSync(path.join(workDir, '.git'))
      && fs.existsSync(path.join(workDir, '.git', 'info', 'sparse-checkout'))
    ) {
      try {
        await runWithNetworkFallbackAsync(async extra => {
          const opts = { env: { ...env, ...extra, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 30_000 };
          await gitExecAsync(workDir, ['fetch', '-q', '--depth', '1', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], opts);
          await gitExecAsync(workDir, ['reset', '-q', '--hard', `origin/${branch}`], opts);
          await gitExecAsync(workDir, ['clean', '-fdq'], opts);
        }, remoteUrl);
        refreshed = true;
      } catch {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
    if (!refreshed) {
      if (useCache) fs.mkdirSync(path.dirname(workDir), { recursive: true });
      await runWithNetworkFallbackAsync(extra => cloneFiles({
        remoteUrl, branch, env: { ...env, ...extra }, dir: workDir, files,
      }), remoteUrl);
    }

    // Ensure commit succeeds even when global git user.name/email are unset.
    ensureGitIdentity(workDir);

    const planPath = path.join(workDir, file);
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        await sleep(100 * attempt + Math.floor(Math.random() * 120));
        await runWithNetworkFallbackAsync(async extra => {
          const opts = { env: { ...env, ...extra, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 30_000 };
          await gitExecAsync(workDir, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], opts);
          await gitExecAsync(workDir, ['reset', '-q', '--hard', `origin/${branch}`], opts); // may still fetch plan.md itself
        }, remoteUrl);
      }
      const current = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
      const { content, message, result } = edit(current, workDir);
      if (dryRun) return result;
      if (content === current) return result;
      fs.mkdirSync(path.dirname(planPath), { recursive: true });
      fs.writeFileSync(planPath, content, 'utf8');
      gitExec(workDir, ['add', file], { env });
      gitExec(workDir, ['commit', '-q', '-m', message], { env });
      try {
        await runWithNetworkFallbackAsync(extra => gitExecAsync(
          workDir,
          ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`],
          { env: { ...env, ...extra }, timeoutMs: 30_000 }
        ), remoteUrl);
        return result;
      } catch (err) {
        const msg = String(err?.stderr ?? err?.message ?? '');
        if (attempt >= 4 || !/non-fast-forward|fetch first|rejected|cannot lock ref|failed to push/i.test(msg)) throw err;
      }
    }
  } catch (err) {
    const friendly = new Error(explainGitError(err, { repo: remoteUrl.replace(/^(?:https:\/\/github\.com\/|fleet:\/\/[^/]+\/)|\.git$/g, ''), branch, url: remoteUrl }));
    friendly.cause = err;
    if (err?.code === 'ALREADY_REVIEWED') friendly.code = err.code;
    throw friendly;
  } finally {
    if (!useCache) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// One small file of a project, read or changed straight on its working branch.
export const readRepoFile = ({ repo, url = null, branch = 'dev', sshKeyPath = null, file, dataDir = null }) => {
  const run = () => editPlan({
    remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), file, dryRun: true, dataDir, edit: current => ({ result: current }),
  });
  return dataDir ? withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, run) : run();
};

export const editRepoFile = ({ repo, url = null, branch = 'dev', sshKeyPath = null, file, edit, dataDir = null }) => withRepoLock(
  `${repo.trim().toLowerCase()}:${branch}`,
  () => editPlan({ remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), file, edit, dataDir }),
);

// accept: a finished task keeps `已做` and gains the `验收通过` mark the parser reads as done.
// redo: a finished or blocked task goes back to `未做` with the reason for the next worker.
// escalate / user: a reviewer passes the decision up to the general manager / to the user.
const beijing = now => new Date(now + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') + ' +0800';
const cleanCell = v => String(v ?? '').replace(/\|/g, '／').replace(/\s+/g, ' ').trim();

// Records a worker's question. `level` skips the lead (or the lead and the manager) when they are the one asking.
export function askPlanRow(planText, { id, question, options = [], role, pc, cli = '', level = 'lead', now = Date.now() }) {
  const eol = planText.includes('\r\n') ? '\r\n' : '\n';
  const stamp = beijing(now);
  const who = cleanCell(`${role}@${pc}`).slice(0, 60);
  const mark = askedLevelMark(level);
  let title = null;
  const lines = planText.split(/\r?\n/).map(line => {
    const cells = line.trim().split(/(?<!\\)\|/);
    if (title !== null || cells.length < 6 || cells[0] !== '' || Number(cells[1].trim()) !== Number(id)) return line;
    const old = cells.slice(5).join('|').replace(/[| ]+$/, '').trim();
    title = cells[2].trim();
    const ask = `执行：${who}${cli ? `（${cleanCell(cli)}）` : ''}；提问 ${stamp}（${who}）：${cleanCell(question)}${options.length ? `〔可选：${options.map(cleanCell).join('／')}〕` : ''}`;
    const next = [old, ask, mark ? `${mark} ${stamp}：提问的就是上一级` : ''].filter(Boolean).join('；');
    return `| ${Number(id)} | ${title} | ${cells[3].trim()} | 阻塞 | ${next} |`;
  });
  if (title === null) throw new Error(`任务表里没有 #${id}`);
  return { content: lines.join(eol), title };
}

// Hands a task to another role: the first `由…做` and `节点:` in the note are the ones scheduling reads.
export function reassignNote(note, { who, pc = '' }) {
  const to = `由 ${cleanCell(who).replace(/[，,；;。]/g, ' ').slice(0, 40)} 做`;
  // Only the first of each that counts; a report that says who did what is left as written.
  const first = (text, re, next) => {
    let done = false;
    const out = editSystemText(text, part => (done || !re.test(part) ? part : (done = true, part.replace(re, next))));
    return done ? out : null;
  };
  const named = first(note, /由[^，,；;。|]{1,40}?做/, to) ?? [note, to].filter(Boolean).join('；');
  return pc ? first(named, /((?:节点|node)\s*[:：]\s*)[a-z0-9][a-z0-9._-]{0,30}/i, `$1${pc}`) ?? named : named;
}

// Nobody takes a task marked for doing with the person around. Sending it back from the page is the person calling for it.
const comeWithoutUser = note => note.replaceAll('用户当面叫', '曾约当面做');

// Drops one number out of “等 …”. The other waits and the words around them stay.
export function removeWait(note, id) {
  return String(note ?? '').replace(/等 ?(\d+(?:\s*[、,，和]\s*\d+)*)(?!\d| ?(?:小时|分钟|秒|天))( ?验收(?!标准)(?:通过)?)?/g, (all, list, accepted, at, text) => {
    const numbers = list.split(/\s*[、,，和]\s*/);
    const rest = numbers.filter(n => Number(n) !== Number(id));
    if (rest.length === numbers.length) return all;
    if (rest.length) return all.replace(list, rest.join('、'));
    // Alone in its clause it goes with the clause; inside a sentence it is only struck out.
    return /(?:^|[；;，,。]\s*)$/.test(text.slice(0, at)) && /^\s*(?:$|[；;，,。])/.test(text.slice(at + all.length)) ? '\0' : `不再等 #${Number(id)}`;
  }).replace(/\s*[；;，,]\s*\0/g, '').replace(/\0\s*[；;，,。]?\s*/g, '');
}

const EDIT_WORDS = { drop: '不做了', restore: '放回待做', reassign: '换人', unwait: '不等了' };

// What the person does to a task nobody is working on: drop it, bring it back, hand it to someone else, or stop it
// waiting for a task that will never come. `seenNote`: what the page showed; a task that changed meanwhile is left alone.
export function editPlanRow(planText, { id, action, note = '', by = '', assignee = '', targetPc = '', waitFor = null, seenNote = null, now = Date.now() }) {
  if (!EDIT_WORDS[action]) throw new Error('action 只能是 drop、restore、reassign 或 unwait');
  const who = cleanCell(by).replace(/[；;（）()：:]/g, ' ').slice(0, 60) || '用户';
  const to = cleanCell(assignee).replace(/[，,；;。]/g, ' ').trim().slice(0, 40);
  const pc = /^[a-z0-9][a-z0-9._-]{0,30}$/i.test(targetPc) ? targetPc : '';
  if (action === 'reassign' && !to) throw new Error('要选好换给谁');
  if (action === 'unwait' && !(Number.isInteger(Number(waitFor)) && Number(waitFor) > 0)) throw new Error('要写清楚不等哪个任务');
  const stamp = beijing(now);
  const eol = planText.includes('\r\n') ? '\r\n' : '\n';
  let found = null;
  const lines = planText.split(/\r?\n/).map(line => {
    const cells = line.trim().split(/(?<!\\)\|/);
    if (found || cells.length < 6 || cells[0] !== '' || Number(cells[1].trim()) !== Number(id)) return line;
    const title = cells[2].trim();
    const state = cells[4].trim();
    const was = cells.slice(5).join('|').replace(/[| ]+$/, '').trim();
    const todo = !['进行中', '已做', '阻塞', '放弃'].includes(state);
    const last = mark => was.lastIndexOf(`${mark} 2`);
    // The same press twice, or from a page that had not caught up.
    const done = action === 'drop' ? state === '放弃'
      : action === 'restore' ? todo && last('放回') > last('不做了')
        : action === 'reassign' ? todo && extractAssignee(was) === to && last('换人') >= 0
          : !extractWaits(was).includes(Number(waitFor));
    const keep = (nextState, next) => {
      found = { title, already: done, status: nextState, note: next };
      return done ? line : `| ${Number(id)} | ${title} | ${cells[3].trim()} | ${nextState} | ${next} |`;
    };
    if (done) return keep(state, was);
    if (seenNote !== null && seenNote !== undefined && was !== seenNote) throw new Error(`任务 #${id} 刚刚变了，看一下最新的情况再点`);
    if (state === '进行中') throw new Error(`任务 #${id} 有 AI 正在做，先让它停下来`);
    if (action === 'restore' ? state !== '放弃' : state === '放弃') throw new Error(action === 'restore' ? `任务 #${id} 没有放弃，不用放回` : `任务 #${id} 已经放弃了`);
    if (state === '已做' && action !== 'drop') throw new Error(`任务 #${id} 已经做完了`);
    if (state === '已做' && isAcceptedNote(was)) throw new Error(`任务 #${id} 已经验收通过了`);
    const add = (text, record) => [text, record].filter(Boolean).join('；');
    // Questions and hand-ups of the round before are history once the task is queued anew.
    const past = text => replaceAcceptedMark(text, '曾通过验收').replace(/(?<!曾)(负责人拿不准|要用户定|提问|待复核 (?:lead|gm))(?= \d{4}-)/g, '曾$1');
    if (action === 'drop') {
      const why = plainNote(note, 300).replace(/[；;]/g, '，').replace(/\|/g, '／');
      return keep('放弃', add(was, `不做了 ${stamp}（${who}）${why ? `：${why}` : ''}`));
    }
    if (action === 'restore') return keep('未做', add(past(was), `放回 ${stamp}（${who}）`));
    if (action === 'unwait') return keep(state, editSystemText(was, part => removeWait(part, waitFor).replace(/[；;，,]\s*$/, '')));
    const before = extractAssignee(was);
    const open = state === '阻塞' && openQuestion(was);
    const moved = reassignNote(open || state !== '阻塞' ? was : past(was), { who: to, pc });
    return keep(open ? '阻塞' : '未做', add(moved, `换人 ${stamp}（${who}）：${before ? `由 ${cleanCell(before)} 换成 ${to}` : `指定给 ${to}`}`));
  });
  if (!found) throw new Error(`任务表里没有 #${id}`);
  return { content: lines.join(eol), ...found };
}

export async function editPlanTask({ repo, url = null, branch = 'dev', sshKeyPath = null, id, action, dataDir = null, ...rest }) {
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, async () => {
    const out = await editPlan({
      remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), dataDir,
      edit: current => {
        const { content, ...result } = editPlanRow(current, { id, action, ...rest });
        return { content, message: `plan: ${action} task #${Number(id)} ${result.title.slice(0, 60)}`, result };
      },
    });
    return { ok: true, repo, branch, id: Number(id), action, ...out };
  });
}

export function reviewPlanRow(planText, { id, verdict, note = '', reviewer = '', assign = null, onlyWaiting = false, expectedNote = null, secondaryReviewer = null, startNow = false, now = Date.now() }) {
  const clean = cleanCell;
  const reason = clean(note).slice(0, 500);
  const passUp = verdict === 'secondary' && ['lead', 'gm'].includes(secondaryReviewer)
    ? `待复核 ${secondaryReviewer}`
    : { escalate: '负责人拿不准', user: '要用户定' }[verdict];
  if (!passUp && !['accept', 'redo', 'answer'].includes(verdict)) throw new Error('verdict 只能是 accept、redo、answer、escalate 或 user');
  const stamp = beijing(now);
  const who = clean(reviewer).slice(0, 60);
  const eol = planText.includes('\r\n') ? '\r\n' : '\n';
  let title = null;
  let wasBlocked = false;
  let already = null; // the same decision came in twice: a page that was still showing the old state
  const lines = planText.split(/\r?\n/).map(line => {
    const cells = line.trim().split(/(?<!\\)\|/);
    if (title !== null || cells.length < 6 || cells[0] !== '' || Number(cells[1].trim()) !== Number(id)) return line;
    const state = cells[4].trim();
    const was = cells.slice(5).join('|').replace(/[| ]+$/, '').trim();
    const old = assign?.who && verdict === 'redo' ? reassignNote(was, assign) : was;
    const asked = state === '阻塞' && openQuestion(old);
    // An AI takes minutes to decide. When someone else has decided meanwhile, theirs stands.
    if (onlyWaiting && ((expectedNote != null && was !== expectedNote) || (!asked && (state !== '已做' || isAcceptedNote(old))))) {
      throw Object.assign(new Error(`任务 #${id} 已经有人处理过了，这次的结论不写`), { code: 'ALREADY_REVIEWED' });
    }
    if (verdict === 'accept' && state === '已做' && isAcceptedNote(old)) throw new Error(`任务 #${id} 已经验收过了，不用再点`);
    if (verdict === 'redo' && /^(待做|未做)$/.test(state)) {
      const back = [...was.matchAll(/打回 \d{4}-\d\d-\d\d \d\d:\d\d/g)].pop();
      const since = back && was.slice(back.index);
      if (since && !/(开始|完成) \d{4}-/.test(since)) {
        title = cells[2].trim();
        already = !reason || since.includes(reason) ? 'same' : 'added';
        const row = already === 'added' ? `${was}。补充：${reason.replace(/验收通过/g, '通过验收')}` : was;
        return `| ${Number(id)} | ${title} | ${cells[3].trim()} | ${state} | ${startNow ? comeWithoutUser(row) : row} |`;
      }
    }
    if (verdict === 'redo' && state === '进行中') throw new Error(`任务 #${id} 已经有 AI 在做了，等它交回来再打回`);
    if (verdict === 'answer' && !asked) throw new Error(`任务 #${id} 没有等着回答的提问（当前：${state}）`);
    if (verdict === 'answer' && !reason) throw new Error('要写清楚答案');
    if (verdict !== 'redo' && !asked && (state !== '已做' || isAcceptedNote(old))) throw new Error(`任务 #${id} 不在待验收状态（当前：${state}）`);
    if (verdict === 'accept' && asked) throw new Error(`任务 #${id} 还在等回答，没有做完`);
    if (verdict === 'redo' && !['已做', '阻塞'].includes(state)) throw new Error(`任务 #${id} 不能打回（当前：${state}）`);
    // A blocked task may simply run again once its cause is gone; finished work needs to be told what is wrong.
    if (verdict === 'redo' && !reason && state !== '阻塞') throw new Error('打回时要写清楚哪里要改');
    if (passUp && !reason) throw new Error('要写清楚拿不准什么');
    title = cells[2].trim();
    wasBlocked = state === '阻塞';
    const mark = passUp ? `${old}；${passUp} ${stamp}${who ? `（${who}）` : ''}：${reason.replace(/验收通过/g, '通过验收')}` : null;
    const again = verdict === 'redo' || verdict === 'answer';
    const next = mark ?? (verdict === 'accept'
      ? `${old}；验收通过 ${stamp}${who ? `（${who}）` : ''}${reason ? `：${reason}` : ''}`
      : `${replaceAcceptedMark(old, '曾通过验收').replace(/(?<!曾)(负责人拿不准|要用户定|提问|待复核 (?:lead|gm))(?= \d{4}-)/g, '曾$1')}；${verdict === 'answer' ? '回答' : '打回'} ${stamp}${who ? `（${who}）` : ''}：${(reason || '卡住的原因已处理，再做一次').replace(/验收通过/g, '通过验收')}`);
    return `| ${Number(id)} | ${title} | ${cells[3].trim()} | ${again ? '未做' : asked ? '阻塞' : '已做'} | ${(startNow && again ? comeWithoutUser(next) : next).replace(/^；/, '')} |`;
  });
  if (title === null) throw new Error(`任务表里没有 #${id}`);
  return { content: lines.join(eol), title, wasBlocked, already };
}

export async function reviewPlanTask({ repo, url = null, branch = 'dev', id, verdict, note = '', reviewer = '', assign = null, onlyWaiting = false, expectedNote = null, secondaryReviewer = null, startNow = false, sshKeyPath = null, dataDir = null } = {}) {
  const remoteUrl = url || repoToUrl(repo);
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, async () => {
    const out = await editPlan({
      remoteUrl, branch, env: sshEnv(sshKeyPath), dataDir,
      edit: current => {
        const { content, title, wasBlocked, already } = reviewPlanRow(current, { id, verdict, note, reviewer, assign, onlyWaiting, expectedNote, secondaryReviewer, startNow });
        const label = { accept: 'accept', redo: 'send back', answer: 'answer the question on', escalate: 'ask the manager about', user: 'ask the user about', secondary: 'request secondary review of' }[verdict];
        return { content, message: `plan: ${label} task #${Number(id)} ${title.slice(0, 60)}`, result: { title, wasBlocked, already } };
      },
    });
    return { ok: true, repo, branch, id: Number(id), verdict, title: out.title, ...(out.already ? { already: out.already } : {}), ...(out.wasBlocked ? { wasBlocked: true } : {}) };
  });
}

export async function reviewPlanTasksBatch({ repo, url = null, branch = 'dev', reviews = [], reviewer = '', onlyWaiting = false, sshKeyPath = null, dataDir = null } = {}) {
  if (!Array.isArray(reviews) || reviews.length === 0) throw new Error('批量验收列表不能为空');
  const remoteUrl = url || repoToUrl(repo);
  const labelMap = { accept: 'accept', redo: 'send back', answer: 'answer the question on', escalate: 'ask the manager about', user: 'ask the user about', secondary: 'request secondary review of' };
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, async () => {
    const out = await editPlan({
      remoteUrl, branch, env: sshEnv(sshKeyPath), dataDir,
      edit: current => {
        let text = current;
        const results = [];
        const applied = [];
        let skippedCount = 0;
        for (const item of reviews) {
          const id = Number(item?.id ?? item?.task);
          try {
            const { content, title, wasBlocked, already } = reviewPlanRow(text, {
              id,
              verdict: item.verdict,
              note: item.note ?? '',
              reviewer: item.reviewer ?? reviewer,
              assign: item.assign ?? null,
              onlyWaiting: item.onlyWaiting ?? onlyWaiting,
              expectedNote: item.expectedNote ?? null,
              secondaryReviewer: item.secondaryReviewer ?? null,
              startNow: Boolean(item.startNow),
            });
            text = content;
            const entry = {
              id,
              ok: true,
              verdict: item.verdict,
              title,
              ...(already ? { already } : {}),
              ...(wasBlocked ? { wasBlocked: true } : {}),
            };
            results.push(entry);
            applied.push(entry);
          } catch (err) {
            if (onlyWaiting && (err?.code === 'ALREADY_REVIEWED' || /任务表里没有 #\d+/.test(String(err?.message ?? '')))) {
              skippedCount += 1;
              results.push({ id, ok: false, skipped: true, code: err?.code || 'ALREADY_REVIEWED', error: err.message });
              continue;
            }
            throw err;
          }
        }
        if (applied.length === 0) {
          return { content: current, message: '', result: { results, appliedCount: 0, skippedCount } };
        }
        const ids = applied.map(r => `#${r.id}`).join(', ').slice(0, 60);
        const message = applied.length === 1
          ? `plan: ${labelMap[applied[0].verdict] ?? 'review'} task #${applied[0].id} ${applied[0].title.slice(0, 60)}`
          : `plan: batch review ${applied.length} tasks (${ids})`;
        return { content: text, message, result: { results, appliedCount: applied.length, skippedCount } };
      },
    });
    return { ok: true, repo, branch, ...out };
  });
}

export async function dispatchPlanTask({
  repo,
  url = null, // the project's own address, when it is not on github.com
  branch = 'dev',
  title,
  type = '计划',
  assignee = '',
  note = '',
  dependsOn = [],
  reviewMode = 'auto',
  model = '',
  modelCli = '',
  effort = '',
  workPaths = [],
  dependsAccepted = false, // the prerequisites must be accepted, not just finished
  parallelGroup = '',
  needs = [],
  slots = [],
  targetNode = '',
  idempotencyKey = '',
  dataDir = null,
  sshKeyPath = null,
  dryRun = false,
} = {}) {
  const remoteUrl = url || repoToUrl(repo);
  const env = sshEnv(sshKeyPath);
  const cleanIdemp = String(idempotencyKey ?? '').trim();
  const repoKey = `${repo.trim().toLowerCase()}:${branch}`;
  const idempKey = cleanIdemp ? `${repoKey}:${cleanIdemp}` : '';

  return await withRepoLock(repoKey, async () => {
    if (idempKey && !dryRun) {
      const store = loadIdempotencyStore(dataDir);
      const hit = store.get(idempKey);
      if (hit && hit.result && Date.now() - Number(hit.at || 0) <= IDEMPOTENCY_TTL_MS) {
        return { ...hit.result, deduplicated: true };
      }
    }

    const out = await editPlan({
      remoteUrl, branch, env, dryRun, dataDir,
      edit: (current, dir) => {
        const { id, row, content } = appendPlanTask(current, {
          usedIds: highestArchivedId(dir), title, type, assignee, note, dependsOn, dependsAccepted, reviewMode, model, modelCli, effort, workPaths, parallelGroup, needs, slots, targetNode,
        });
        return { content, message: `plan: add task #${id} ${String(title).trim().slice(0, 60)}`, result: { id, row } };
      },
    });
    const result = { ok: true, dryRun, repo, branch, id: out.id, row: out.row, pushed: !dryRun };
    if (idempKey && !dryRun) {
      const store = loadIdempotencyStore(dataDir);
      store.set(idempKey, { at: Date.now(), result });
      saveIdempotencyStore(dataDir, store);
    }
    return result;
  });
}

export async function dispatchPlanTasksBatch({
  repo,
  url = null,
  branch = 'dev',
  tasks = [],
  dataDir = null,
  sshKeyPath = null,
  dryRun = false,
} = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('任务列表不能为空');
  const remoteUrl = url || repoToUrl(repo);
  const env = sshEnv(sshKeyPath);
  const repoKey = `${repo.trim().toLowerCase()}:${branch}`;
  const idempKeyOf = t => {
    const clean = String(t?.idempotencyKey ?? '').trim();
    return clean ? `${repoKey}:${clean}` : '';
  };

  return await withRepoLock(repoKey, async () => {
    const store = !dryRun ? loadIdempotencyStore(dataDir) : null;
    const now = Date.now();
    const results = new Array(tasks.length).fill(null);
    const pendingIndices = [];
    for (let i = 0; i < tasks.length; i += 1) {
      const k = idempKeyOf(tasks[i]);
      const hit = k && store ? store.get(k) : null;
      if (hit && hit.result && now - Number(hit.at || 0) <= IDEMPOTENCY_TTL_MS) {
        results[i] = { ...hit.result, deduplicated: true };
      } else {
        pendingIndices.push(i);
      }
    }
    if (pendingIndices.length === 0) {
      return { ok: true, dryRun, repo, branch, pushed: false, tasks: results };
    }

    const out = await editPlan({
      remoteUrl, branch, env, dryRun, dataDir,
      edit: (current, dir) => {
        let text = current;
        let usedIds = highestArchivedId(dir);
        const assignedIds = new Array(tasks.length).fill(null);
        for (let i = 0; i < tasks.length; i += 1) {
          if (results[i]?.id) assignedIds[i] = results[i].id;
        }
        const added = [];
        const batchResults = results.map(r => (r ? { ...r } : null));
        for (const i of pendingIndices) {
          const item = tasks[i];
          const explicitDeps = Array.isArray(item.dependsOn)
            ? item.dependsOn.map(Number).filter(n => Number.isInteger(n) && n > 0)
            : String(item.dependsOn ?? '').split(/[,，\s、]+/).map(Number).filter(n => Number.isInteger(n) && n > 0);
          const refDeps = (Array.isArray(item.afterIndices) ? item.afterIndices : [])
            .map(idx => assignedIds[Number(idx)])
            .filter(n => Number.isInteger(n) && n > 0);
          const mergedDeps = [...new Set([...explicitDeps, ...refDeps])];
          const appended = appendPlanTask(text, {
            usedIds,
            title: item.title,
            type: item.type ?? '计划',
            assignee: item.assignee ?? '',
            note: item.note ?? '',
            dependsOn: mergedDeps,
            dependsAccepted: item.dependsAccepted === true || item.reviewMode === 'batch',
            reviewMode: item.reviewMode ?? 'auto',
            model: item.model ?? '',
            modelCli: item.modelCli ?? '',
            effort: item.effort ?? '',
            workPaths: item.workPaths ?? [],
            parallelGroup: item.parallelGroup ?? '',
            needs: item.needs ?? [],
            slots: item.slots ?? [],
            targetNode: item.targetNode ?? '',
          });
          text = appended.content;
          if (appended.id > usedIds) usedIds = appended.id;
          assignedIds[i] = appended.id;
          const entry = {
            id: appended.id,
            row: appended.row,
            title: String(item.title).trim(),
            deduplicated: false,
          };
          added.push(entry);
          batchResults[i] = entry;
        }
        const idSummary = added.map(x => `#${x.id}`).join(', ').slice(0, 60);
        return {
          content: text,
          message: `plan: add ${added.length} tasks (${idSummary})`,
          result: { added, batchResults },
        };
      },
    });

    if (!dryRun && store) {
      let dirty = false;
      for (const i of pendingIndices) {
        const k = idempKeyOf(tasks[i]);
        const entry = out.batchResults[i];
        if (k && entry) {
          store.set(k, {
            at: Date.now(),
            result: { ok: true, dryRun: false, repo, branch, id: entry.id, row: entry.row, title: entry.title, pushed: true },
          });
          dirty = true;
        }
      }
      if (dirty) saveIdempotencyStore(dataDir, store);
    }

    return { ok: true, dryRun, repo, branch, pushed: !dryRun, tasks: out.batchResults };
  });
}

export async function askPlanTask({ repo, url = null, branch = 'dev', id, sshKeyPath = null, dataDir = null, ...ask } = {}) {
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, () => editPlan({
    remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), dataDir,
    edit: current => {
      const { content, title } = askPlanRow(current, { id, ...ask });
      return { content, message: `plan: question on task #${Number(id)} ${title.slice(0, 60)}`, result: { title } };
    },
  }));
}
