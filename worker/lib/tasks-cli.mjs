// Agent-friendly task dispatch helper for `plan.md` TaskSource.
// Appends new numbered tasks cleanly and optionally pushes to the target branch using git-engine.mjs
// (reusing spare-IP failover and saved GitHub token fallback automatically).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGitIdentity, explainGitError, gitExec, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { REVIEW_MODES } from './ai-review.mjs';
import { optionTag } from './task-options.mjs';
import { askedLevelMark, openQuestion } from './questions.mjs';
import { isAcceptedNote, replaceAcceptedMark } from '../sources/markdown-plan.mjs';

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

// Clone the branch, apply `edit(text) -> { content, message, result }`, and push, re-reading on conflicts.
async function editPlan({ remoteUrl, branch, env, edit, dryRun = false, file = 'plan.md' }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-dispatch-'));
  try {
    await runWithNetworkFallbackAsync(extra => cloneFiles({
      remoteUrl, branch, env: { ...env, ...extra }, dir: tmpDir, files: file === 'plan.md' ? PLAN_FILES : [file],
    }), remoteUrl);

    // Ensure commit succeeds even when global git user.name/email are unset.
    ensureGitIdentity(tmpDir);

    const planPath = path.join(tmpDir, file);
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        await sleep(100 * attempt + Math.floor(Math.random() * 120));
        await runWithNetworkFallbackAsync(async extra => {
          const opts = { env: { ...env, ...extra, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 30_000 };
          await gitExecAsync(tmpDir, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], opts);
          await gitExecAsync(tmpDir, ['reset', '-q', '--hard', `origin/${branch}`], opts); // may still fetch plan.md itself
        }, remoteUrl);
      }
      const current = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
      const { content, message, result } = edit(current, tmpDir);
      if (dryRun) return result;
      if (content === current) return result;
      fs.mkdirSync(path.dirname(planPath), { recursive: true });
      fs.writeFileSync(planPath, content, 'utf8');
      gitExec(tmpDir, ['add', file], { env });
      gitExec(tmpDir, ['commit', '-q', '-m', message], { env });
      try {
        await runWithNetworkFallbackAsync(extra => gitExecAsync(
          tmpDir,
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
    const friendly = new Error(explainGitError(err, { repo: remoteUrl.replace(/^https:\/\/github\.com\/|\.git$/g, ''), branch }));
    friendly.cause = err;
    if (err?.code === 'ALREADY_REVIEWED') friendly.code = err.code;
    throw friendly;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// One small file of a project, read or changed straight on its working branch.
export const readRepoFile = ({ repo, url = null, branch = 'dev', sshKeyPath = null, file }) => editPlan({
  remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), file, dryRun: true, edit: current => ({ result: current }),
});

export const editRepoFile = ({ repo, url = null, branch = 'dev', sshKeyPath = null, file, edit }) => withRepoLock(
  `${repo.trim().toLowerCase()}:${branch}`,
  () => editPlan({ remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath), file, edit }),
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
  const named = /由[^，,；;。|]{1,40}?做/.test(note) ? note.replace(/由[^，,；;。|]{1,40}?做/, to) : [note, to].filter(Boolean).join('；');
  return pc ? named.replace(/((?:节点|node)\s*[:：]\s*)[a-z0-9][a-z0-9._-]{0,30}/i, `$1${pc}`) : named;
}

export function reviewPlanRow(planText, { id, verdict, note = '', reviewer = '', assign = null, onlyWaiting = false, expectedNote = null, secondaryReviewer = null, now = Date.now() }) {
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
    return `| ${Number(id)} | ${title} | ${cells[3].trim()} | ${again ? '未做' : asked ? '阻塞' : '已做'} | ${next.replace(/^；/, '')} |`;
  });
  if (title === null) throw new Error(`任务表里没有 #${id}`);
  return { content: lines.join(eol), title, wasBlocked };
}

export async function reviewPlanTask({ repo, url = null, branch = 'dev', id, verdict, note = '', reviewer = '', assign = null, onlyWaiting = false, expectedNote = null, secondaryReviewer = null, sshKeyPath = null } = {}) {
  const remoteUrl = url || repoToUrl(repo);
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, async () => {
    const out = await editPlan({
      remoteUrl, branch, env: sshEnv(sshKeyPath),
      edit: current => {
        const { content, title, wasBlocked } = reviewPlanRow(current, { id, verdict, note, reviewer, assign, onlyWaiting, expectedNote, secondaryReviewer });
        const label = { accept: 'accept', redo: 'send back', answer: 'answer the question on', escalate: 'ask the manager about', user: 'ask the user about', secondary: 'request secondary review of' }[verdict];
        return { content, message: `plan: ${label} task #${Number(id)} ${title.slice(0, 60)}`, result: { title, wasBlocked } };
      },
    });
    return { ok: true, repo, branch, id: Number(id), verdict, title: out.title, ...(out.wasBlocked ? { wasBlocked: true } : {}) };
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
      remoteUrl, branch, env, dryRun,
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

export async function askPlanTask({ repo, url = null, branch = 'dev', id, sshKeyPath = null, ...ask } = {}) {
  return await withRepoLock(`${repo.trim().toLowerCase()}:${branch}`, () => editPlan({
    remoteUrl: url || repoToUrl(repo), branch, env: sshEnv(sshKeyPath),
    edit: current => {
      const { content, title } = askPlanRow(current, { id, ...ask });
      return { content, message: `plan: question on task #${Number(id)} ${title.slice(0, 60)}`, result: { title } };
    },
  }));
}
