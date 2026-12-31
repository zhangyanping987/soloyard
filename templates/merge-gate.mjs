#!/usr/bin/env node
// Pure Node merge gate enforcer invoked by GitHub Actions merge-task.yml.
// Checks:
//   1. .worker-envelope.json schema & status (+ optional HMAC-SHA256 signature)
//   2. Mandatory active Fencing Token (refs/claims/<task> exists, epoch matches envelope & branch)
//   3. Claim cross-check (task, role) & optional policy.allowedRoles whitelist
//   4. Protected paths blacklist (.github/**, .agent-fleet/**, AGENTS.md, docs/tasks/**, plan.md)
//   5. Role-based allowedPaths whitelist & add-only media rules (art: only new PNG/MP4/说明.md)
//   6. Anti-test-deletion & maxFilesChanged / maxDiffBytes
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function stableSortValue(value) {
  if (Array.isArray(value)) return value.map(stableSortValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSortValue(value[key]);
    }
    return out;
  }
  return value;
}

function verifyEnvelopeHmac(envelope, secret) {
  if (!secret) return { ok: false, reason: 'missing_secret' };
  const sig = typeof envelope?.signature === 'string' ? envelope.signature.trim() : '';
  if (!sig.startsWith('sha256=')) return { ok: false, reason: 'missing_or_malformed_signature' };
  const copy = { ...envelope };
  delete copy.signature;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', String(secret))
    .update(JSON.stringify(stableSortValue(copy)))
    .digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

export function globToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\x00GSD\x00')
    .replace(/\*\*/g, '\x00GS\x00')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\x00GSD\x00/g, '(?:.*/)?')
    .replace(/\x00GS\x00/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function matchesAny(filePath, patterns = []) {
  return patterns.some(p => globToRegex(p).test(filePath));
}

const ROLE_CANONICAL_ALIASES = {
  researcher: 'research',
};

export function resolveRolePolicy(rolesMap, roleId) {
  if (!rolesMap || typeof rolesMap !== 'object' || !roleId) return null;
  const raw = String(roleId).trim();
  if (rolesMap[raw]) return rolesMap[raw];
  const base = raw.replace(/-\d+$/, '');
  if (base && rolesMap[base]) return rolesMap[base];
  const alias = ROLE_CANONICAL_ALIASES[base] ?? ROLE_CANONICAL_ALIASES[raw];
  if (alias && rolesMap[alias]) return rolesMap[alias];
  return null;
}

// changes: [{ status: 'A'|'M'|'D'|'R', path: 'relative/path' }]
export function evaluateMergeGate({
  envelope,
  policy,
  currentClaimEpoch = null,
  currentClaim = null,
  branchName = null,
  changes = [],
  diffBytes = 0,
  hmacSecret = '',
  targetBranch = null,
}) {
  const violations = [];

  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, violations: ['Missing or invalid .worker-envelope.json'] };
  }
  if (envelope.schemaVersion !== 1) {
    violations.push(`Unsupported envelope schemaVersion: ${envelope.schemaVersion}`);
  }
  if (!['done', 'partial', 'blocked'].includes(envelope.status)) {
    violations.push(`Unexpected envelope status for merge-task: ${envelope.status}`);
  }

  // Optional HMAC-SHA256 verification (enforced when policy.requireEnvelopeSignature=true or hmacSecret is set)
  if (policy.requireEnvelopeSignature === true || Boolean(hmacSecret)) {
    if (!hmacSecret) {
      violations.push('Envelope signature required by policy, but ENVELOPE_HMAC_SECRET is missing');
    } else {
      const sigRes = verifyEnvelopeHmac(envelope, hmacSecret);
      if (!sigRes.ok) {
        violations.push(`Invalid envelope signature (${sigRes.reason})`);
      }
    }
  }

  // Mandatory active claim & Fencing Token verification (prevents zombie/unleased merges)
  const rawEpoch = currentClaimEpoch !== null && currentClaimEpoch !== undefined
    ? Number(currentClaimEpoch)
    : (currentClaim?.epoch !== undefined && currentClaim?.epoch !== null ? Number(currentClaim.epoch) : null);
  const effectiveEpoch = rawEpoch !== null && Number.isFinite(rawEpoch) ? rawEpoch : null;
  if (policy.requireActiveClaim !== false && (effectiveEpoch === null || !Number.isInteger(effectiveEpoch) || effectiveEpoch <= 0)) {
    violations.push('Missing or invalid active claim (refs/claims/<task>); refusing unleased merge');
  } else if (effectiveEpoch !== null && Number(envelope.epoch) !== Number(effectiveEpoch)) {
    violations.push(`Stale fencing token: envelope epoch=${envelope.epoch} != current claim epoch=${effectiveEpoch}`);
  }

  // Verify branch naming aligns with envelope task & epoch when branchName is provided
  if (branchName) {
    const bm = /^task\/(\d+)-e(\d+)$/.exec(String(branchName).trim());
    if (!bm) {
      violations.push(`Unexpected task branch name: ${branchName}`);
    } else {
      if (Number(bm[1]) !== Number(envelope.task)) {
        violations.push(`Branch task mismatch: branch=${bm[1]} != envelope task=${envelope.task}`);
      }
      if (Number(bm[2]) !== Number(envelope.epoch)) {
        violations.push(`Branch epoch mismatch: branch=${bm[2]} != envelope epoch=${envelope.epoch}`);
      }
    }
  }

  // Cross-check envelope metadata against the Git claim object when available
  if (currentClaim && typeof currentClaim === 'object') {
    if (currentClaim.status === 'quota_wait') {
      violations.push('Active claim is parked in quota_wait; refusing unresumed merge');
    }
    if (currentClaim.task !== undefined && currentClaim.task !== null && Number(currentClaim.task) !== Number(envelope.task)) {
      violations.push(`Claim task mismatch: claim task=${currentClaim.task} != envelope task=${envelope.task}`);
    }
    if (currentClaim.role && String(currentClaim.role) !== String(envelope.role)) {
      violations.push(`Claim role mismatch: claim role=${currentClaim.role} != envelope role=${envelope.role}`);
    }
    // A released task starts again at epoch 1, so only the run id tells a late delivery from the current one.
    if (String(currentClaim.runId ?? '') !== String(envelope.runId ?? '')) {
      violations.push(`Claim run mismatch: claim run=${currentClaim.runId ?? 'none'} != envelope run=${envelope.runId ?? 'none'}`);
    }
  }

  // Everything above proves who is delivering. Later violations are about the change itself.
  const trusted = violations.length === 0;

  if (targetBranch && policy.targetBranch && policy.targetBranch !== targetBranch) {
    violations.push(`policy.targetBranch is ${policy.targetBranch}, but merge-task.yml merges into ${targetBranch}`);
  }

  // Optional strict role whitelist
  if (Array.isArray(policy.allowedRoles) && policy.allowedRoles.length > 0 && !policy.allowedRoles.includes(envelope.role)) {
    violations.push(`Role "${envelope.role}" is not in policy.allowedRoles`);
  }

  const businessChanges = changes.filter(c => c.path !== '.worker-envelope.json');
  if (businessChanges.length > (policy.maxFilesChanged ?? 60)) {
    violations.push(`Too many files changed: ${businessChanges.length} > ${policy.maxFilesChanged}`);
  }
  if (diffBytes > (policy.maxDiffBytes ?? 524288)) {
    violations.push(`Diff size exceeds limit: ${diffBytes} > ${policy.maxDiffBytes}`);
  }

  const protectedPatterns = policy.protectedPaths ?? [];
  const rolePolicy = resolveRolePolicy(policy.roles, envelope.role);

  if (policy.requireRolePolicy === true && !rolePolicy) {
    violations.push(`Role "${envelope.role}" has no entry in policy.roles`);
  }

  for (const ch of businessChanges) {
    // git quotes a path it cannot write plainly; no rule would match it, so it must not pass as harmless.
    if (ch.path?.startsWith('"')) {
      violations.push(`Unreadable file name: ${ch.path}`);
      continue;
    }
    if (matchesAny(ch.path, protectedPatterns)) {
      violations.push(`Protected path touched: ${ch.path}`);
      continue;
    }

    if (policy.forbidTestDeletion !== false && ch.status === 'D' && matchesAny(ch.path, policy.testPathPatterns ?? [])) {
      violations.push(`Deleting existing test file is forbidden: ${ch.path}`);
    }

    if (rolePolicy) {
      if (rolePolicy.allowedPaths?.length && !matchesAny(ch.path, rolePolicy.allowedPaths)) {
        violations.push(`Role "${envelope.role}" may not modify: ${ch.path}`);
      }
      if (rolePolicy.addOnly && ch.status !== 'A') {
        violations.push(`Role "${envelope.role}" is add-only (cannot ${ch.status}): ${ch.path}`);
      }
      const ext = path.extname(ch.path).toLowerCase();
      const base = path.basename(ch.path);
      if (rolePolicy.forbiddenExtensions?.includes(ext)) {
        violations.push(`Forbidden file extension for role "${envelope.role}": ${ch.path}`);
      }
      const extOk = !rolePolicy.allowedExtensions?.length || rolePolicy.allowedExtensions.includes(ext);
      const nameOk = rolePolicy.allowedExactNames?.includes(base) ?? false;
      if (!extOk && !nameOk) {
        violations.push(`Disallowed file type for role "${envelope.role}": ${ch.path}`);
      }
    }
  }

  if (envelope.status === 'done' && policy.verifyMode === 'ci_lint_plus_local_attest') {
    if (envelope.localTestExitCode !== null && envelope.localTestExitCode !== 0) {
      violations.push(`Local test exit code was non-zero: ${envelope.localTestExitCode}`);
    }
  }

  return { ok: violations.length === 0, trusted, violations, businessFiles: businessChanges.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const getFlag = name => {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
  };
  const envFile = getFlag('--envelope') ?? '.worker-envelope.json';
  const policyFile = getFlag('--policy') ?? '.agent-fleet/policy.json';
  const changesFile = getFlag('--changes');
  const claimEpochRaw = getFlag('--claim-epoch');
  const claimJsonFile = getFlag('--claim-json');
  const branchName = getFlag('--branch');
  const diffBytes = Number(getFlag('--diff-bytes') ?? 0);
  const hmacSecret = process.env.ENVELOPE_HMAC_SECRET || '';

  const envelope = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const changes = changesFile
    ? fs.readFileSync(changesFile, 'utf8').trim().split('\n').filter(Boolean).map(line => {
        const [st, filePath] = line.split('\t');
        return { status: (st ?? 'M')[0], path: filePath };
      })
    : [];
  const currentClaimEpoch = claimEpochRaw !== null && claimEpochRaw !== '' ? Number(claimEpochRaw) : null;
  let currentClaim = null;
  if (claimJsonFile && fs.existsSync(claimJsonFile)) {
    try { currentClaim = JSON.parse(fs.readFileSync(claimJsonFile, 'utf8')); } catch { currentClaim = null; }
  }
  const result = evaluateMergeGate({
    envelope,
    policy,
    currentClaimEpoch,
    currentClaim,
    branchName,
    changes,
    diffBytes,
    hmacSecret,
    targetBranch: getFlag('--target'),
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok && result.trusted && process.argv.includes('--block-on-violation')) {
    // The current worker delivered a change the policy forbids. Failing here would leave the task
    // claimable and have it redone forever, so hand it over as blocked instead.
    const reason = `改动不符合仓库规则，没有合并：${result.violations.slice(0, 3).join('; ')}。`;
    fs.writeFileSync(envFile, JSON.stringify({ ...envelope, status: 'blocked', headline: reason.trim(), summary: `${reason}${envelope.summary ?? ''}` }, null, 2));
    process.exit(0);
  }
  process.exit(result.ok ? 0 : 1);
}
