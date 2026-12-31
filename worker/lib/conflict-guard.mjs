// Conflict Guard: cross-machine real-time file collision warning across active leases.
// Only inspects relative file paths reported in `touchedFiles` (never source code).

// A write scope is a repo-relative file or directory, not a glob or a filesystem permission.
// Preserve the original casing for display but compare conservatively across platforms.
export function normalizeWorkPaths(paths = []) {
  if (paths == null) return [];
  if (!Array.isArray(paths)) throw new TypeError('请用列表填写将修改的文件或目录');
  const result = new Set();
  for (const raw of paths) {
    const path = typeof raw === 'string' ? raw.trim().replaceAll('\\', '/').normalize('NFC') : '';
    const parts = path.split('/').filter(p => p && p !== '.');
    if (path.startsWith('/') || !parts.length || /[\x00-\x1f:*?"<>|\[\]]/.test(path)
        || parts.some(p => p === '..' || /[. ]$/.test(p) || p.toLowerCase() === '.git')) {
      throw new Error('修改范围只填仓库内的相对路径，不能用上级目录、绝对路径或通配符');
    }
    result.add(parts.join('/'));
  }
  return [...result];
}

function scopeOf(task) {
  if (task.optionError) return null;
  try {
    const declared = normalizeWorkPaths(task.workPaths);
    const touched = normalizeWorkPaths(task.claim?.touchedFiles);
    return { declared: declared.length > 0, paths: [...declared, ...touched].map(p => p.toUpperCase() + '/') };
  } catch {
    // Bad input in a hand-edited plan is not evidence that parallel work is safe.
    return null;
  }
}

function compareScopes(candidate, running, a, b) {
  const other = '#' + running.id;
  if (!a || !b) return { ok: false, reason: 'invalid_scope', message: '无法核对修改范围，等 ' + other + ' 做完' };
  if (a.paths.some(x => b.paths.some(y => x.startsWith(y) || y.startsWith(x)))) {
    return { ok: false, reason: 'path_conflict', message: '修改范围与 ' + other + ' 重叠，等它做完' };
  }
  // Explicit groups are a scheduling boundary. Observed files can prove conflict,
  // but only a declaration from each side can prove that ungrouped work is independent.
  const explicit = candidate.parallelGroup || running.parallelGroup;
  if (explicit ? candidate.parallelGroup === running.parallelGroup : a.declared && b.declared) {
    return { ok: true, reason: explicit ? 'same_group' : 'independent_paths', message: '' };
  }
  return { ok: false, reason: 'sequential', message: '排队，等 ' + other + ' 做完' };
}

export function parallelDecision(candidate, running) {
  return compareScopes(candidate, running, scopeOf(candidate), scopeOf(running));
}

// All machines using the same snapshot give the earlier ready row precedence on a
// declared conflict. This complements, but cannot replace, per-task Git claims.
export function planParallelWaits(tasks, dependenciesReady) {
  const running = tasks.filter(t => t.status === 'running' && !t.isStaleRunning);
  const earlier = [];
  const waits = new Map();
  const scopes = new Map();
  const scope = task => {
    if (!scopes.has(task)) scopes.set(task, scopeOf(task));
    return scopes.get(task);
  };
  for (const t of tasks) {
    if (t.status !== 'todo' && !t.isStaleRunning) continue;
    if (!dependenciesReady(t)) continue;
    for (const other of running) {
      const decision = compareScopes(t, other, scope(t), scope(other));
      if (!decision.ok) { waits.set(t.id, decision); break; }
    }
    if (!t.workPaths?.length || waits.has(t.id)) continue;
    for (const other of earlier) {
      const decision = compareScopes(t, other, scope(t), scope(other));
      if (decision.reason === 'path_conflict') { waits.set(t.id, decision); break; }
    }
    if (!waits.has(t.id)) earlier.push(t);
  }
  return waits;
}

export function detectConflicts(activeClaims) {
  const byRepo = new Map();
  for (const c of activeClaims ?? []) {
    if (!c || !Array.isArray(c.touchedFiles) || c.touchedFiles.length === 0) continue;
    const repo = c.repo ?? 'default';
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push(c);
  }

  const warnings = [];
  for (const [repo, claims] of byRepo) {
    for (let i = 0; i < claims.length; i++) {
      const a = claims[i];
      const setA = new Set(a.touchedFiles);
      for (let j = i + 1; j < claims.length; j++) {
        const b = claims[j];
        if (a.task === b.task) continue;
        const overlap = b.touchedFiles.filter(f => setA.has(f)).sort();
        if (overlap.length > 0) {
          warnings.push({
            repo,
            tasks: [a.task, b.task],
            roles: [a.role ?? a.pc, b.role ?? b.pc],
            pcs: [a.pc, b.pc],
            files: overlap,
            message: `任务 #${a.task} (${a.pc}) 与 #${b.task} (${b.pc}) 同时修改了 ${overlap.length} 个文件`,
          });
        }
      }
    }
  }
  return warnings;
}
