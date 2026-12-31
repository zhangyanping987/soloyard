import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realProgram, sanitizeEnv, wrapSandbox } from './platform.mjs';

const PROBE_TIMEOUT_MS = 25_000;
const MAX_LINE_LENGTH = 512 * 1024;
const RATE_LIMITS_METHOD = 'account/rateLimits/read';
const validLimitId = id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(id);
const validModel = model => typeof model === 'string' && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(model) &&
  !/^(default|native|auto)$/i.test(model);
const validStableId = id => typeof id === 'string' && /^[a-z0-9_-]{1,200}$/i.test(id);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function runCodexReads({ bin, env, cwd, sandboxOpts, timeoutMs = PROBE_TIMEOUT_MS, experimental = false }, requests) {
  return new Promise((resolve) => {
    const args = ['app-server'];
    const safeEnv = sanitizeEnv(env ?? process.env);
    const wrapped = wrapSandbox(bin, args, sandboxOpts ? { ...sandboxOpts, workdir: cwd } : { workdir: cwd });
    const child = spawn(...realProgram(wrapped.cmd, wrapped.args), {
      cwd, env: safeEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    let requestIndex = 0;
    let finished = false;
    const responses = [];
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return resolve(result);
      // Until it is really gone, Windows keeps its folder busy, and the task's folder is about to be used.
      const giveUp = setTimeout(() => resolve(result), 5000);
      child.once('exit', () => { clearTimeout(giveUp); resolve(result); });
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      if (buffer.length > MAX_LINE_LENGTH) return finish(null);
      for (const line of lines) {
        if (finished) return;
        if (!line.trim()) continue;
        if (line.length > MAX_LINE_LENGTH) return finish(null);
        let message;
        try { message = JSON.parse(line); } catch {
          if (experimental) return finish(null);
          continue;
        }
        if (experimental && (message?.method === 'account/updated' ||
            (message?.method && message.id != null))) return finish(null);
        if (message?.id !== requestIndex + 1) continue;
        if (message.error || !isRecord(message.result)) return finish(null);
        if (requestIndex === 0) send({ method: 'initialized' });
        else {
          const request = requests[requestIndex - 1];
          const parsed = request.parse(message.result, Date.now());
          if (parsed == null) return finish(null);
          responses.push(parsed);
        }
        const next = requests[requestIndex++];
        if (!next) return finish(responses);
        send({ id: requestIndex + 1, method: next.method, params: next.params });
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'agent-fleet', version: '1' },
      ...(experimental ? { capabilities: { experimentalApi: true } } : {}),
    } });
  }).catch(() => null);
}

export async function readCodexLimits(options) {
  const read = await runCodexReads(options, [{ method: RATE_LIMITS_METHOD, parse: result => result }]);
  return read?.[0] ?? null;
}

// Reads Codex account + workspace fingerprint without requiring sandboxOpts (for read-only pre-dispatch checks).
// Keeps readCodexAccountFingerprint's strict executionOptions contract intact for quota-resume callers.
export async function readCodexIdentity({ bin, env = process.env, cwd = process.cwd(), sandboxOpts = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (!bin || !isRecord(env) || !cwd || env.OPENAI_BASE_URL || env.OPENAI_API_KEY) return null;
  const read = await runCodexReads({ bin, env, cwd, sandboxOpts, timeoutMs, experimental: true }, executionReads(cwd));
  return read?.[1] ?? null;
}

// Reads rate limits verified between two matching account/read checks.
// Returns accountFingerprint: null when identity cannot be verified so callers clear stale cached hashes.
// Fails closed (returns null) if the account/workspace switches mid-read.
export async function readCodexLimitsWithIdentity({ bin, env = process.env, cwd = process.cwd(), sandboxOpts = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (!bin || !isRecord(env) || !cwd) return null;
  if (!env.OPENAI_BASE_URL && !env.OPENAI_API_KEY) {
    let firstFp = null;
    let switched = false;
    const reads = executionReads(cwd);
    const read = await runCodexReads({ bin, env, cwd, sandboxOpts, timeoutMs, experimental: true }, [
      reads[0],
      { ...reads[1], parse: result => {
        firstFp = accountFingerprint(result);
        return firstFp;
      } },
      { method: RATE_LIMITS_METHOD, parse: (raw, sampledAtMs) => ({ raw, sampledAtMs }) },
      { ...reads[1], parse: result => {
        const secondFp = accountFingerprint(result);
        if (firstFp && secondFp !== firstFp) {
          switched = true;
          return null;
        }
        return true;
      } },
    ]);
    if (switched) return null;
    if (read?.[1] && read?.[2]) {
      return { result: read[2].raw, accountFingerprint: read[1], sampledAtMs: read[2].sampledAtMs };
    }
  }
  const fallback = await readCodexLimits({ bin, env, cwd, sandboxOpts, timeoutMs });
  return fallback ? { result: fallback, accountFingerprint: null, sampledAtMs: Date.now() } : null;
}

// userId alone does not distinguish two workspaces on the same login. Require
// both stable IDs from the experimental account/read response.
function accountFingerprint(result) {
  const { account, userId, workspaceRouting } = result;
  const { chatgptAccountId, backendOrigin } = workspaceRouting ?? {};
  if (account?.type !== 'chatgpt' || !validStableId(userId) || !validStableId(chatgptAccountId) ||
      typeof backendOrigin !== 'string' || !backendOrigin.startsWith('https://')) return null;
  return createHash('sha256')
    .update(JSON.stringify(['agent-fleet-codex-account-v1', userId, chatgptAccountId, backendOrigin]))
    .digest('hex');
}

function executionReads(cwd) {
  return [
    { method: 'config/read', params: { cwd, includeLayers: false }, parse: ({ config }) =>
      isRecord(config) && [null, 'openai'].includes(config.model_provider) ? true : null },
    { method: 'account/read', params: { refreshToken: false }, parse: accountFingerprint },
  ];
}

const executionOptions = options => options.bin && isRecord(options.env) && options.cwd &&
  isRecord(options.sandboxOpts) && !options.env.OPENAI_BASE_URL && !options.env.OPENAI_API_KEY;

export async function readCodexAccountFingerprint(options = {}) {
  if (!executionOptions(options)) return null;
  const read = await runCodexReads({ ...options, experimental: true }, executionReads(options.cwd));
  return read?.[1] ?? null;
}

export function resolveCodexRecoveryLimitIds({ model, limitId } = {}) {
  if (!validModel(model) || (limitId != null && !validLimitId(limitId))) return null;
  return limitId && limitId !== 'codex' ? ['codex', limitId] : ['codex'];
}

function selectRecoveryLimits(result, limitIds) {
  const pickWindow = window => isRecord(window) && Number.isFinite(window.usedPercent) &&
      Number.isSafeInteger(window.windowDurationMins) && Number.isSafeInteger(window.resetsAt) ? {
    usedPercent: window.usedPercent,
    windowDurationMins: window.windowDurationMins,
    resetsAt: window.resetsAt,
  } : null;
  const pickBucket = (id, bucket) => isRecord(bucket) && (bucket.limitId ?? 'codex') === id ? {
    limitId: id,
    primary: pickWindow(bucket.primary),
    secondary: pickWindow(bucket.secondary),
    rateLimitReachedType: bucket.rateLimitReachedType == null ? null : 'blocked',
  } : null;
  const buckets = result.rateLimitsByLimitId;
  if (buckets == null) {
    const bucket = pickBucket('codex', result.rateLimits);
    return limitIds.length === 1 && bucket ? { rateLimits: bucket } : null;
  }
  if (!isRecord(buckets) || Object.keys(buckets).length !== limitIds.length) return null;
  const selected = limitIds.map(id => [id, Object.hasOwn(buckets, id) ? pickBucket(id, buckets[id]) : null]);
  return selected.some(([, bucket]) => !bucket) ? null : { rateLimitsByLimitId: Object.fromEntries(selected) };
}

export async function probeCodexRecovery(options = {}) {
  const { accountId, accountFingerprint: expected, model, limitIds, cwd } = options;
  if (!executionOptions(options) || typeof accountId !== 'string' || !accountId.trim() ||
      typeof expected !== 'string' || !/^[\da-f]{64}$/.test(expected) || !validModel(model) ||
      !Array.isArray(limitIds) || ![1, 2].includes(limitIds.length) || limitIds[0] !== 'codex' ||
      (limitIds.length === 2 && (!validLimitId(limitIds[1]) || limitIds[1] === 'codex'))) return null;
  const requests = executionReads(cwd);
  const identity = requests[1];
  const verifyAccount = { ...identity, parse: result => accountFingerprint(result) === expected ? true : null };
  const read = await runCodexReads({ ...options, experimental: true }, [
    requests[0],
    verifyAccount,
    { method: RATE_LIMITS_METHOD, parse: (raw, sampledAtMs) => {
      const result = selectRecoveryLimits(raw, limitIds);
      return result ? { accountId, model, sampledAtMs, result } : null;
    } },
    verifyAccount,
  ]);
  return read?.[2] ?? null;
}
