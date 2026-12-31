// Active-standby patrol leader election via Git CAS lease (`refs/alive/patrol-leader`).
// Only the lease holder emits patrol alerts so primary + standby machines never double-notify.
import { gitExec, gitExecAsync, isOfflineError, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { SCHEMA_VERSION, formatUtcIso } from './state.mjs';

const LEADER_REF = 'refs/alive/patrol-leader';

export async function acquirePatrolLease(repoDir, {
  pc,
  leaseMinutes = 10,
  now = Date.now(),
  sshKeyPath = null,
  remote = 'origin',
} = {}) {
  const env = sshEnv(sshKeyPath);
  const remoteUrl = (() => {
    try { return gitExec(repoDir, ['remote', 'get-url', remote]).trim(); } catch { return ''; }
  })();
  let existingSha = '';
  let existing = null;
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['fetch', '-q', remote, `+${LEADER_REF}:${LEADER_REF}`],
      { env: { ...env, ...extra } }
    ), remoteUrl);
    existingSha = gitExec(repoDir, ['rev-parse', '--verify', LEADER_REF]).trim();
    existing = JSON.parse(gitExec(repoDir, ['log', '-1', '--format=%B', existingSha], { env }).trim());
  } catch (err) {
    if (!/couldn't find remote ref/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`) && isOfflineError(err)) {
      return { leader: false, kind: 'network_error' };
    }
  }

  if (existing && existing.pc !== pc) {
    const expMs = Date.parse(existing.expiresAt ?? '');
    if (Number.isFinite(expMs) && expMs > now) {
      return { leader: false, kind: 'standby', holder: existing.pc, expiresAt: existing.expiresAt };
    }
  }

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    pc,
    epoch: existing ? Number(existing.epoch ?? 0) + (existing.pc === pc ? 0 : 1) : 1,
    updatedAt: formatUtcIso(now),
    expiresAt: formatUtcIso(now + leaseMinutes * 60_000),
  };
  const treeSha = gitExec(repoDir, ['mktree'], { env }).trim();
  const nextSha = gitExec(repoDir, ['commit-tree', treeSha, ...(existingSha ? ['-p', existingSha] : []), '-m', JSON.stringify(payload)], { env }).trim();
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['push', '-q', `--force-with-lease=${LEADER_REF}:${existingSha}`, remote, `${nextSha}:${LEADER_REF}`],
      { env: { ...env, ...extra } }
    ), remoteUrl);
    gitExec(repoDir, ['update-ref', LEADER_REF, nextSha], { env });
    return { leader: true, kind: 'elected', payload };
  } catch {
    return { leader: false, kind: 'cas_lost' };
  }
}

export async function checkRelayLag(statusUrl, statusToken) {
  if (!statusUrl || !statusToken) return { ok: true, laggingNodes: [] };
  try {
    const res = await fetch(statusUrl, {
      headers: { Authorization: `Bearer ${statusToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, laggingNodes: [] };
    const data = await res.json();
    const laggingNodes = (data.nodes ?? []).filter(n => n.lagging);
    return { ok: true, laggingNodes, latestSeq: data.latestSeq };
  } catch (err) {
    return { ok: false, error: err?.message ?? 'unreachable', laggingNodes: [] };
  }
}
