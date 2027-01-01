// Long-term unattended maintenance helpers:
//   - Prune old runtime run directories (preserving active runs)
//   - Rotate audit.log when exceeding maxBytes (keeps 1 rotated backup: audit.log.1)
//   - Lightweight git worktree prune + gc --auto on bare mirrors
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitExecAsync } from './git-engine.mjs';
import { pruneSigninState } from './signin.mjs';

function isWorkspaceDirty(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return false;
  try {
    const out = execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    return Boolean(String(out ?? '').trim());
  } catch {
    // Fail-safe: never remove a workspace whose git status could not be checked.
    return true;
  }
}

export function expectedWorkspaceNames(config = {}) {
  const names = new Set();
  for (const p of config?.projects ?? []) {
    const safeRepo = String(p?.repo ?? '').replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeRepo) continue;
    names.add(`${safeRepo}-intervene`);
    names.add(`${safeRepo}-advice`);
    for (const r of p?.roles ?? []) {
      if (r?.id) names.add(`${safeRepo}-${r.id}`);
      if (r?.workspaceDir) names.add(path.basename(String(r.workspaceDir)));
    }
  }
  return names;
}

export function pruneOrphanWorkspaces(workspacesDir, {
  activeNames = null,
  runningNames = new Set(),
  forceDirty = false,
  dryRun = false,
} = {}) {
  if (activeNames === null || activeNames === undefined || !workspacesDir || !fs.existsSync(workspacesDir)) {
    return {
      checked: 0,
      removed: 0,
      kept: 0,
      skippedDirty: 0,
      freedBytes: 0,
      removedNames: [],
      skipped: activeNames == null,
    };
  }
  const activeSet = activeNames instanceof Set ? activeNames : new Set(activeNames);
  const runningSet = runningNames instanceof Set ? runningNames : new Set(runningNames ?? []);
  let checked = 0;
  let removed = 0;
  let kept = 0;
  let skippedDirty = 0;
  let freedBytes = 0;
  const removedNames = [];

  for (const ent of fs.readdirSync(workspacesDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    checked += 1;
    const name = ent.name;
    if (name.startsWith('.recovery-') || activeSet.has(name) || runningSet.has(name)) {
      kept += 1;
      continue;
    }
    const full = path.join(workspacesDir, name);
    if (!forceDirty && isWorkspaceDirty(full)) {
      skippedDirty += 1;
      kept += 1;
      continue;
    }
    freedBytes += dirSizeBytes(full);
    if (!dryRun) {
      try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    removed += 1;
    removedNames.push(name);
  }

  return { checked, removed, kept, skippedDirty, freedBytes, removedNames, skipped: false };
}

// Folders made for work that was to be put aside, when the move never happened. Anything inside keeps them.
export function pruneEmptyRecovery(workspacesDir, { dryRun = false, now = Date.now(), minAgeMs = 10 * 60_000 } = {}) {
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(workspacesDir).filter(n => n.startsWith('.recovery-')); } catch { /* no workspaces yet */ }
  for (const name of names) {
    const dir = path.join(workspacesDir, name);
    try {
      // A fresh one may be about to be filled.
      if (now - fs.statSync(dir).mtimeMs < minAgeMs || fs.readdirSync(dir).length) continue;
      if (!dryRun) fs.rmdirSync(dir);
      removed += 1;
    } catch { /* gone or in use */ }
  }
  return removed;
}

// Inspect non-empty .recovery-* folders so large stale leftovers surface as a disk warning without deleting work.
export function scanRecoveryWorkspaces(workspacesDir, {
  now = Date.now(),
  minAgeMs = 24 * 60 * 60_000,
  minStaleBytes = 50 * 1024 * 1024,
  minBytes = 500 * 1024 * 1024,
} = {}) {
  const empty = { count: 0, totalBytes: 0, totalGb: 0, staleCount: 0, staleBytes: 0, staleGb: 0, dirs: [] };
  if (!workspacesDir || !fs.existsSync(workspacesDir)) return empty;
  let names = [];
  try { names = fs.readdirSync(workspacesDir).filter(n => n.startsWith('.recovery-')); } catch { return empty; }
  const dirs = [];
  let totalBytes = 0;
  let staleCount = 0;
  let staleBytes = 0;
  for (const name of names) {
    const full = path.join(workspacesDir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isDirectory()) continue;
      if (fs.readdirSync(full).length === 0) continue;
      const bytes = dirSizeBytes(full);
      const ageMs = Math.max(0, now - st.mtimeMs);
      const stale = (ageMs >= minAgeMs && bytes >= minStaleBytes) || bytes >= minBytes;
      totalBytes += bytes;
      if (stale) {
        staleCount += 1;
        staleBytes += bytes;
      }
      dirs.push({
        name,
        bytes,
        gb: Number((bytes / (1024 ** 3)).toFixed(2)),
        ageHours: Math.round(ageMs / 3_600_000),
        stale,
      });
    } catch { /* gone or inaccessible */ }
  }
  dirs.sort((a, b) => b.bytes - a.bytes);
  return {
    count: dirs.length,
    totalBytes,
    totalGb: Number((totalBytes / (1024 ** 3)).toFixed(2)),
    staleCount,
    staleBytes,
    staleGb: Number((staleBytes / (1024 ** 3)).toFixed(2)),
    dirs,
  };
}

export function dirSizeBytes(dirPath) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) total += dirSizeBytes(full);
      else if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return total;
}

export function pruneRuntimeRuns(runtimeDir, {
  maxAgeDays = 14,
  maxRuns = 200,
  activeRunIds = new Set(),
  dryRun = false,
  now = Date.now(),
} = {}) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) {
    return { removed: 0, kept: 0, freedBytes: 0, removedIds: [] };
  }
  const active = activeRunIds instanceof Set ? activeRunIds : new Set(activeRunIds ?? []);
  const maxAgeMs = Math.max(0, Number(maxAgeDays) || 0) * 86_400_000;
  const keepLimit = Math.max(0, Math.floor(Number(maxRuns) || 0));

  const entries = [];
  for (const ent of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const full = path.join(runtimeDir, ent.name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { continue; }
    entries.push({ name: ent.name, full, mtimeMs });
  }
  entries.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  let kept = 0;
  let removed = 0;
  let freedBytes = 0;
  const removedIds = [];

  for (const item of entries) {
    if (active.has(item.name)) {
      kept += 1;
      continue;
    }
    const tooOld = maxAgeMs > 0 && (now - item.mtimeMs) > maxAgeMs;
    const overCount = kept >= keepLimit;
    if (tooOld || overCount) {
      freedBytes += dirSizeBytes(item.full);
      if (!dryRun) {
        try { fs.rmSync(item.full, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      removed += 1;
      removedIds.push(item.name);
    } else {
      kept += 1;
    }
  }

  return { removed, kept, freedBytes, removedIds };
}

export function rotateAuditLog(auditLogPath, {
  maxBytes = 5 * 1024 * 1024,
  dryRun = false,
} = {}) {
  if (!auditLogPath || !fs.existsSync(auditLogPath)) {
    return { rotated: false, previousBytes: 0 };
  }
  let size = 0;
  try { size = fs.statSync(auditLogPath).size; } catch { return { rotated: false, previousBytes: 0 }; }
  if (size <= maxBytes) {
    return { rotated: false, previousBytes: size };
  }
  if (!dryRun) {
    const backupPath = `${auditLogPath}.1`;
    try { fs.rmSync(backupPath, { force: true }); } catch { /* ignore */ }
    fs.renameSync(auditLogPath, backupPath);
    fs.writeFileSync(auditLogPath, '', 'utf8');
  }
  return { rotated: true, previousBytes: size };
}

export async function pruneMirrors(mirrorsDir, { dryRun = false } = {}) {
  if (!mirrorsDir || !fs.existsSync(mirrorsDir)) {
    return { checked: 0, pruned: 0 };
  }
  let checked = 0;
  let pruned = 0;
  for (const ent of fs.readdirSync(mirrorsDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !ent.name.endsWith('.git')) continue;
    const mirrorPath = path.join(mirrorsDir, ent.name);
    if (!fs.existsSync(path.join(mirrorPath, 'HEAD'))) continue;
    checked += 1;
    if (dryRun) continue;
    try {
      await gitExecAsync(mirrorPath, ['worktree', 'prune'], { timeoutMs: 15_000 });
      await gitExecAsync(mirrorPath, ['gc', '--auto', '--quiet'], { timeoutMs: 30_000 });
      pruned += 1;
    } catch {
      // Best-effort maintenance; never crash worker
    }
  }
  return { checked, pruned };
}

export async function runMaintenance({
  dataDir,
  maxAgeDays = 14,
  maxRuns = 200,
  auditMaxBytes = 5 * 1024 * 1024,
  activeRunIds = new Set(),
  activeWorkspaceNames = null,
  runningWorkspaceNames = new Set(),
  forceDirtyWorkspaces = false,
  pruneGitMirrors = true,
  dryRun = false,
  now = Date.now(),
} = {}) {
  const runtime = pruneRuntimeRuns(path.join(dataDir, 'runtime'), {
    maxAgeDays,
    maxRuns,
    activeRunIds,
    dryRun,
    now,
  });
  const audit = rotateAuditLog(path.join(dataDir, 'audit.log'), {
    maxBytes: auditMaxBytes,
    dryRun,
  });
  const mirrors = pruneGitMirrors
    ? await pruneMirrors(path.join(dataDir, 'mirrors'), { dryRun })
    : { checked: 0, pruned: 0 };
  const workspaces = pruneOrphanWorkspaces(path.join(dataDir, 'workspaces'), {
    activeNames: activeWorkspaceNames,
    runningNames: runningWorkspaceNames,
    forceDirty: forceDirtyWorkspaces,
    dryRun,
  });
  const emptyRecovery = pruneEmptyRecovery(path.join(dataDir, 'workspaces'), { dryRun, now });
  const signin = pruneSigninState(dataDir, { maxAgeDays: 30, dryRun, now });
  return {
    ok: true,
    dryRun,
    dataDir,
    runtime,
    audit,
    mirrors,
    workspaces,
    emptyRecovery,
    signin,
  };
}
