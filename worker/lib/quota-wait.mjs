// A local, per-attempt journal. The distributed claim remains authoritative.
// This is a preflight for the runner, not a second scheduler or a launcher.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeJsonAtomic } from './state.mjs';
import { gitExec, readClaim } from './git-engine.mjs';
import { codexCheckpoint, codexResumeArgs } from './codex-resume.mjs';
import { evaluateCodexQuotaRecovery } from './quota-recovery.mjs';

const root = dataDir => path.join(dataDir, 'quota-waits');
export const quotaWaitKey = run => createHash('sha256').update(JSON.stringify([run.repo, run.task, run.runId])).digest('hex');
export const quotaWaitFile = (dataDir, run, suffix) => path.join(root(dataDir), quotaWaitKey(run) + '.' + suffix);
const key = quotaWaitKey;
const file = quotaWaitFile;

// Publish only fully written data. Never replace a record or reclaim a launch
// marker by age: after an uncertain spawn the operator must reconcile it.
function publishOnce(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const temp = dest + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(temp, dest);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.unlinkSync(temp);
  }
}

function workspaceHead(dir) {
  return gitExec(dir, ['rev-parse', '--verify', 'HEAD']).trim();
}

export function recordQuotaWait(dataDir, run, { threadId, failedAtMs, limitIds, baseSha, context = null }) {
  const scope = codexCheckpoint(run, threadId);
  if (!scope.model || !Number.isSafeInteger(failedAtMs) || failedAtMs <= 0 ||
      !Array.isArray(limitIds) || !limitIds.length || !limitIds.every(id => typeof id === 'string' && id.trim()) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha)) throw new Error('缺少模型、额度窗口或工作区版本');
  const entry = { ...(context ? { context } : {}), ...scope, failedAtMs, limitIds, baseSha, head: workspaceHead(run.workspaceDir) };
  return publishOnce(file(dataDir, run, 'json'), entry);
}

export function protectManualWait(dataDir, run, context) {
  const { repo, task, pc, role, runId } = run;
  return publishOnce(file(dataDir, run, 'json'), { repo, task, pc, role, runId, context, manual: true });
}

export function finishQuotaWait(dataDir, wait) {
  return publishOnce(file(dataDir, wait, 'done'), { at: Date.now() });
}

export function protectedQuotaWaits(dataDir) {
  if (!fs.existsSync(root(dataDir))) return [];
  const pending = [];
  for (const name of fs.readdirSync(root(dataDir))) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const wait = JSON.parse(fs.readFileSync(path.join(root(dataDir), name), 'utf8'));
    if (key(wait) + '.json' !== name) throw new Error('等待记录不匹配');
    if (fs.existsSync(file(dataDir, wait, 'done'))) continue;
    if (fs.existsSync(file(dataDir, wait, 'reserved'))) wait.reserved = true;
    if (fs.existsSync(file(dataDir, wait, 'checking'))) wait.checking = true;
    pending.push(wait);
  }
  return pending;
}

export function pendingQuotaWaits(dataDir) {
  return protectedQuotaWaits(dataDir).filter(w => !w.manual && !w.reserved && !w.checking);
}

// The caller supplies evidence from process close and from a fresh authoritative
// task read after claiming. A timeout, missing heartbeat or PID lookup is not an exit.
export async function reserveCodexResume({ dataDir, run, exit, current, sample, prompt, mirrorPath, sshKeyPath, clock = Date.now }) {
  const marker = file(dataDir, run, 'reserved');
  if (fs.existsSync(marker)) return { status: 'already_reserved' };
  const wait = JSON.parse(fs.readFileSync(file(dataDir, run, 'json'), 'utf8'));
  if (exit?.runId !== wait.runId || exit?.confirmed !== true ||
      !Number.isSafeInteger(exit.closedAtMs) || exit.closedAtMs > clock() || exit.closedAtMs < wait.failedAtMs) {
    return { status: 'waiting', reason: 'exit_unconfirmed' };
  }
  if (current?.eligible !== true || current.repo !== wait.repo || current.task !== wait.task ||
      current.baseSha !== wait.baseSha || !current.runId || current.runId === wait.runId) {
    return { status: 'waiting', reason: 'task_changed' };
  }
  let snapshot;
  try { snapshot = await readClaim(mirrorPath, run.task, { sshKeyPath }); }
  catch { return { status: 'waiting', reason: 'offline' }; }
  const { claim } = snapshot;
  const nowMs = clock();
  const requiredStatus = current.parked ? 'quota_wait' : 'running';
  if (!claim || claim.status !== requiredStatus || claim.runId !== (current.parked ? wait.runId : current.runId) || snapshot.sha !== current.claimSha ||
      claim.pc !== run.pc || claim.role !== run.role || claim.task !== run.task ||
      !(Date.parse(claim.expiresAt) > nowMs)) return { status: 'waiting', reason: 'claim_changed' };
  // Serialize the sample watermark and reservation, including between local
  // processes. An interrupted critical section must be reconciled, not stolen.
  const lock = file(dataDir, run, 'checking');
  if (!publishOnce(lock, { at: nowMs, pid: process.pid })) return { status: 'waiting', reason: 'checking' };
  try {
    if (fs.existsSync(file(dataDir, run, 'done')) || fs.existsSync(marker)) return { status: 'already_reserved' };
    const watermark = file(dataDir, run, 'sample');
    if (fs.existsSync(watermark)) wait.lastSampledAtMs = JSON.parse(fs.readFileSync(watermark, 'utf8'));
    if (sample?.sampledAtMs <= exit.closedAtMs) return { status: 'waiting', reason: 'stale_sample' };
    const quota = evaluateCodexQuotaRecovery({ wait, sample, nowMs });
    if (quota.sampledAtMs) writeJsonAtomic(watermark, quota.sampledAtMs);
    if (quota.status !== 'ready') return quota;
    const args = codexResumeArgs(wait, run, prompt);
    if (workspaceHead(run.workspaceDir) !== wait.head) return { status: 'waiting', reason: 'workspace_changed' };
    if (!publishOnce(marker, { runId: current.runId, at: nowMs, sampledAtMs: quota.sampledAtMs })) {
      return { status: 'already_reserved' };
    }
    return { status: 'reserved', args };
  } finally {
    fs.unlinkSync(lock);
  }
}
