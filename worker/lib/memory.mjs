// What a project has settled on, kept in the project's own repository so that every computer and every AI reads
// the same thing. An AI may propose a line; only a person or the lead makes it count. Workers cannot change the
// file: the merge gate protects .agent-fleet/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { scrub } from './feedback.mjs';
import { gitExecAsync } from './git-engine.mjs';
import { editRepoFile, readRepoFile } from './tasks-cli.mjs';

export const MEMORY_FILE = '.agent-fleet/memory.json';
const MAX_TEXT = 200;
const MAX_SCOPE = 60;
const MAX_SOURCE = 120;
const MAX_WAITING = 10;
const MAX_ACTIVE = 60;
const MAX_HISTORY = 20;
const PROMPT_CHARS = 1500;

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const same = (a, b) => a.replace(/[\s，。、；：,.;:]/g, '').toLowerCase() === b.replace(/[\s，。、；：,.;:]/g, '').toLowerCase();

export function parseMemory(text) {
  let raw = null;
  if (String(text ?? '').trim()) {
    try { raw = JSON.parse(text); } catch { throw new Error('项目里的经验文件 .agent-fleet/memory.json 坏了，读不出来，要把这个文件改好'); }
  }
  const records = (Array.isArray(raw?.records) ? raw.records : []).filter(r => r?.id && r.text && ['candidate', 'active', 'archived'].includes(r.status));
  return { enabled: raw?.enabled !== false, records };
}

export const formatMemory = mem => `${JSON.stringify({ version: 1, enabled: mem.enabled, records: mem.records }, null, 2)}\n`;

function wording(change, old = {}) {
  const text = clean(change.text ?? old.text, MAX_TEXT + 1);
  if (!text) throw new Error('要写清楚记住什么');
  if (text.length > MAX_TEXT) throw new Error(`一条最多 ${MAX_TEXT} 个字，只写结论`);
  const scope = clean(change.scope ?? old.scope, MAX_SCOPE);
  if (scrub(`${text} ${scope}`) !== `${text} ${scope}`) throw new Error('里面像是有密钥、邮箱或地址，这些不能记');
  return { text, scope };
}

// Every change keeps who made it, when, and what the line said before.
export function changeMemory(mem, change, { by = '用户', newId, now = new Date().toISOString() } = {}) {
  const who = clean(by, 60);
  if (change.action === 'enable' || change.action === 'disable') return { ...mem, enabled: change.action === 'enable' };
  const records = mem.records.map(r => ({ ...r }));
  if (change.action === 'add' || change.action === 'propose') {
    const { text, scope } = wording(change);
    const twin = records.find(r => same(r.text, text));
    if (twin) throw new Error(twin.status === 'archived' ? '这条以前记过，已经不用了' : '已经记过这条了');
    const waiting = change.action === 'propose';
    if (waiting && records.filter(r => r.status === 'candidate').length >= MAX_WAITING) throw new Error(`已经有 ${MAX_WAITING} 条等着确认`);
    if (!waiting && records.filter(r => r.status === 'active').length >= MAX_ACTIVE) throw new Error(`最多记 ${MAX_ACTIVE} 条，先把不用的停掉`);
    // Only the server-side queue supplies newId. Never accept a client-selected ID on add.
    const id = newId ?? crypto.randomBytes(4).toString('hex');
    if (records.some(r => r.id === id)) throw new Error('记录编号重复，请刷新后再试');
    records.push({
      id, status: waiting ? 'candidate' : 'active', text, scope, source: clean(change.source, MAX_SOURCE),
      proposedBy: who, confirmedBy: waiting ? '' : who, createdAt: now, updatedAt: now, history: [],
    });
    return { ...mem, records };
  }
  const r = records.find(x => x.id === change.id);
  if (!r) throw new Error('没有这条记录，刷新一下再看');
  const log = { at: now, by: who, action: change.action, text: r.text, ...(r.scope ? { scope: r.scope } : {}) };
  if (change.action === 'edit') Object.assign(r, wording(change, r), r.status === 'candidate' ? {} : { confirmedBy: who });
  else if (change.action === 'confirm') {
    if (r.status !== 'candidate') throw new Error('这条已经处理过了');
    Object.assign(r, wording(change, r), { status: 'active', confirmedBy: who });
  } else if (change.action === 'archive') r.status = 'archived';
  else if (change.action === 'restore') Object.assign(r, { status: 'active', confirmedBy: who });
  else throw new Error('不认识这个操作');
  r.updatedAt = now;
  r.history = [...(r.history ?? []), log].slice(-MAX_HISTORY);
  return { ...mem, records };
}

// What a new task gets to read: confirmed lines only, newest first, cut to a fixed length.
export function memoryPrompt(mem, { max = PROMPT_CHARS } = {}) {
  if (!mem?.enabled) return '';
  const active = mem.records.filter(r => r.status === 'active').sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  if (!active.length) return '';
  const lines = [];
  let used = 0;
  for (const r of active) {
    const line = `- ${r.text}${r.scope ? `（只管：${r.scope}）` : ''}〔来源：${r.source || r.confirmedBy || '用户'}〕`;
    if (used + line.length > max) break;
    lines.push(line);
    used += line.length;
  }
  const left = active.length - lines.length;
  return [
    '## 这个项目已经定下的事',
    '照着做。和这次任务的要求对不上时，以任务要求为准，并在最后的总结里写明是哪一条对不上。',
    ...lines,
    left ? `还有 ${left} 条较早的在 ${MEMORY_FILE}，只看 status 是 active 的。` : '',
  ].filter(Boolean).join('\n');
}

export async function readLocalMirrorMemory(mirrorPath, branch = 'dev') {
  if (!mirrorPath || !fs.existsSync(mirrorPath)) return null;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`, 'HEAD']) {
    try {
      const stdout = await gitExecAsync(mirrorPath, ['show', `${ref}:${MEMORY_FILE}`]);
      return parseMemory(stdout);
    } catch (err) {
      const msg = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (/does not exist in|exists on disk, but not in|路徑不存在於|路径不存在于/i.test(msg)) {
        return parseMemory('');
      }
      if (/unknown revision|bad revision|ambiguous argument|invalid object name/i.test(msg)) {
        continue;
      }
      return null;
    }
  }
  return null;
}

export async function loadMemory({ repo, url = null, branch = 'dev', sshKeyPath = null, dataDir = null }) {
  return parseMemory(await readRepoFile({ repo, url, branch, sshKeyPath, file: MEMORY_FILE, dataDir }));
}

const VERBS = { add: 'add', propose: 'propose', confirm: 'confirm', edit: 'edit', archive: 'archive', restore: 'restore', enable: 'switch on', disable: 'switch off' };

export async function saveMemoryChange({ repo, url = null, branch = 'dev', sshKeyPath = null, by, change, dataDir = null }) {
  return await editRepoFile({
    repo, url, branch, sshKeyPath, file: MEMORY_FILE, dataDir,
    edit: current => {
      const mem = changeMemory(parseMemory(current), change, { by });
      return { content: formatMemory(mem), message: `memory: ${VERBS[change.action]}`, result: mem };
    },
  });
}

export async function saveMemoryChangesBatch({ repo, url = null, branch = 'dev', sshKeyPath = null, changes = [], dataDir = null }) {
  if (!Array.isArray(changes) || changes.length === 0) throw new Error('没有要保存的记忆改动');
  return await editRepoFile({
    repo, url, branch, sshKeyPath, file: MEMORY_FILE, dataDir,
    edit: current => {
      let mem = parseMemory(current);
      for (const item of changes) {
        mem = changeMemory(mem, item.change, { by: item.by ?? '用户', newId: item.newId });
      }
      const message = changes.length === 1
        ? `memory: ${VERBS[changes[0].change.action] ?? changes[0].change.action}`
        : `memory: ${changes.length} updates`;
      return { content: formatMemory(mem), message, result: mem };
    },
  });
}

export const memoryCounts = mem => ({ enabled: mem.enabled, active: mem.records.filter(r => r.status === 'active').length, waiting: mem.records.filter(r => r.status === 'candidate').length });
