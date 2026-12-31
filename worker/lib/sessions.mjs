// Remembers which AI session did a task and what it left unmerged, so work that comes back
// (sent back, answered, or cut short) goes on where it stopped instead of starting over.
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

// Puts unmerged work back on top of the current version, as uncommitted changes.
export function restoreWork(workspaceDir, { sha, runId }, baseSha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return false;
  const git = (...args) => gitExec(workspaceDir, args, { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } });
  try {
    if (git('log', '-F', `--grep=[run:${runId}]`, '--format=%h', '-n', '1', baseSha).trim()) return false; // already merged
    git('merge', '--squash', sha);
    git('rm', '-q', '-f', '--ignore-unmatch', ENVELOPE_FILENAME);
    git('reset', '-q');
    return git('status', '--porcelain').trim() !== '';
  } catch {
    try {
      git('reset', '-q', '--hard', baseSha);
      git('clean', '-fdq');
    } catch { /* the folder is prepared again before the next task */ }
    return false;
  }
}
