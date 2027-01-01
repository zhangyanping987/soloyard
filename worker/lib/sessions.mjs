// Remembers which AI session did a task and what it left unmerged, so work that comes back
// (sent back, answered, or cut short) goes on where it stopped instead of starting over.
import fs from 'node:fs';
import path from 'node:path';
import { ENVELOPE_FILENAME } from './envelope.mjs';
import { gitExec } from './git-engine.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const KEEP = 200;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const file = dataDir => path.join(dataDir, 'sessions.json');
const load = dataDir => {
  const d = readJsonSafe(file(dataDir), {});
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
};

export function rememberSession(dataDir, key, record) {
  const { [key]: _old, ...rest } = load(dataDir);
  writeJsonAtomic(file(dataDir), Object.fromEntries([[key, { ...record, at: Date.now() }], ...Object.entries(rest)].slice(0, KEEP)));
}

export function forgetSession(dataDir, key) {
  const { [key]: old, ...rest } = load(dataDir);
  if (old) writeJsonAtomic(file(dataDir), rest);
}

// The files only fit the same role's folder; the conversation also needs the same tool and account.
export function findSession(dataDir, key, { role, cli, accountId, now = Date.now() }) {
  const r = load(dataDir)[key];
  if (!r || r.role !== role || now - r.at > MAX_AGE_MS) return null;
  return { ...r, sessionId: r.cli === cli && r.accountId === accountId ? r.sessionId ?? null : null };
}

const MAX_MERGE_BYTES = 1024 * 1024;

// A picture, a big file or an LFS pointer with markers in it would only be broken.
function mergeable(full) {
  try {
    if (fs.statSync(full).size > MAX_MERGE_BYTES) return false;
    const data = fs.readFileSync(full);
    return !data.includes(0) && !data.includes('version https://git-lfs.github.com/');
  } catch { return true; }
}

// Which of these files still have conflict markers in them.
export function unresolvedConflicts(workspaceDir, files = []) {
  return files.filter(file => {
    try { return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(workspaceDir, file), 'utf8')); } catch { return false; }
  });
}

// Puts unmerged work back on top of the current version, as uncommitted changes. Files that clash keep their conflict
// markers for the AI to sort out (`conflicts`); what cannot carry markers stays as the project has it (`kept`).
export function restoreWork(workspaceDir, { sha, runId, conflicts: left = [] }, baseSha) {
  const nothing = { restored: false, conflicts: [], kept: [] };
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return nothing;
  const git = (...args) => gitExec(workspaceDir, ['-c', 'user.name=Soloyard', '-c', 'user.email=soloyard@local', ...args], { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } });
  const unmerged = () => git('diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(f => f && f !== ENVELOPE_FILENAME);
  try {
    if (git('log', '-F', `--grep=[run:${runId}]`, '--format=%h', '-n', '1', baseSha).trim()) return nothing; // already merged
    const kept = [];
    let clashed = [];
    try {
      git('merge', '--squash', sha);
    } catch (err) {
      clashed = unmerged();
      if (!clashed.length && !git('ls-files', '-u').trim()) throw err; // not a conflict
      for (const file of clashed.filter(f => !mergeable(path.join(workspaceDir, f)))) {
        try { git('checkout', '-q', 'HEAD', '--', file); } catch { git('rm', '-q', '-f', '--', file); }
        kept.push(file);
      }
    }
    git('rm', '-q', '-f', '--ignore-unmatch', ENVELOPE_FILENAME);
    git('reset', '-q');
    // Markers an earlier round left behind are still to be sorted out.
    const conflicts = [...new Set([...clashed.filter(f => !kept.includes(f)), ...unresolvedConflicts(workspaceDir, left)])];
    return { restored: git('status', '--porcelain').trim() !== '', conflicts, kept };
  } catch {
    try {
      git('reset', '-q', '--hard', baseSha);
      git('clean', '-fdq');
    } catch { /* the folder is prepared again before the next task */ }
    return nothing;
  }
}
