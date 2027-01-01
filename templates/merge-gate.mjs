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

const some = (list, n) => `${list.slice(0, n).join('、')}${list.length > n ? ` 等 ${list.length} 个` : ''}`;

// Told to the AI that has to redo it, and shown to the user on the task.
function howToFix(broken, rolePolicy) {
  const scope = rolePolicy?.allowedPaths?.length ? `这个岗位能改的范围：${some(rolePolicy.allowedPaths, 8)}。` : '';
  return `改动碰了不能改的地方，没有合并：${some([...new Set(broken.map(b => b.plain))], 4)}。${scope}把内容放到允许的位置；非改不可就用提问的办法问负责人，不要硬改`;
}

// A delivery the rules refuse becomes blocked; `retry` lets the merge send it back to the AI instead (merge-finish.mjs).
export function heldByRules(envelope, gate) {
  const why = gate.fixable ? gate.how : `改动不符合仓库规则，没有合并：${gate.reasons.slice(0, 3).join('；')}`;
  const retry = gate.fixable && ['done', 'partial'].includes(envelope.status) ? { why, said: envelope.headline ?? '' } : null;
  return { ...envelope, status: 'blocked', headline: `${why}。`, summary: `${why}。${envelope.summary ?? ''}`, ...(retry ? { retry } : {}) };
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
  // `violations` is for the log of the gate, `reasons` says the same to the user. `rules` counts those an AI can
  // put right by itself: where and what kind of files it changed.
  const violations = [];
  const reasons = [];
  const broken = [];
  let rules = 0;
  const violate = (text, plain) => { violations.push(text); reasons.push(plain); };
  const rule = (file, text, plain) => { violate(text, plain); broken.push({ file, plain }); rules += 1; };

  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, violations: ['Missing or invalid .worker-envelope.json'], reasons: ['没有交接单'] };
  }
  if (envelope.schemaVersion !== 1) {
    violate(`Unsupported envelope schemaVersion: ${envelope.schemaVersion}`, '交接单的版本不认识，把这台电脑的程序更新一下');
  }
  if (!['done', 'partial', 'blocked'].includes(envelope.status)) {
    violate(`Unexpected envelope status for merge-task: ${envelope.status}`, '交接单的状态不对');
  }

  // Optional HMAC-SHA256 verification (enforced when policy.requireEnvelopeSignature=true or hmacSecret is set)
  if (policy.requireEnvelopeSignature === true || Boolean(hmacSecret)) {
    if (!hmacSecret) {
      violate('Envelope signature required by policy, but ENVELOPE_HMAC_SECRET is missing', '项目要求核对签名，但没有核对用的密钥');
    } else {
      const sigRes = verifyEnvelopeHmac(envelope, hmacSecret);
      if (!sigRes.ok) {
        violate(`Invalid envelope signature (${sigRes.reason})`, '交接单的签名对不上');
      }
    }
  }

  // Mandatory active claim & Fencing Token verification (prevents zombie/unleased merges)
  const rawEpoch = currentClaimEpoch !== null && currentClaimEpoch !== undefined
    ? Number(currentClaimEpoch)
    : (currentClaim?.epoch !== undefined && currentClaim?.epoch !== null ? Number(currentClaim.epoch) : null);
  const effectiveEpoch = rawEpoch !== null && Number.isFinite(rawEpoch) ? rawEpoch : null;
  if (policy.requireActiveClaim !== false && (effectiveEpoch === null || !Number.isInteger(effectiveEpoch) || effectiveEpoch <= 0)) {
    violate('Missing or invalid active claim (refs/claims/<task>); refusing unleased merge', '这个任务现在没有记着是谁在做');
  } else if (effectiveEpoch !== null && Number(envelope.epoch) !== Number(effectiveEpoch)) {
    violate(`Stale fencing token: envelope epoch=${envelope.epoch} != current claim epoch=${effectiveEpoch}`, '这是旧一轮的成果');
  }

  // Verify branch naming aligns with envelope task & epoch when branchName is provided
  if (branchName) {
    const bm = /^task\/(\d+)-e(\d+)$/.exec(String(branchName).trim());
    if (!bm) {
      violate(`Unexpected task branch name: ${branchName}`, '成果分支的名字不对');
    } else {
      if (Number(bm[1]) !== Number(envelope.task)) {
        violate(`Branch task mismatch: branch=${bm[1]} != envelope task=${envelope.task}`, '成果分支和交接单写的不是同一个任务');
      }
      if (Number(bm[2]) !== Number(envelope.epoch)) {
        violate(`Branch epoch mismatch: branch=${bm[2]} != envelope epoch=${envelope.epoch}`, '这是旧一轮的成果');
      }
    }
  }

  // Cross-check envelope metadata against the Git claim object when available
  if (currentClaim && typeof currentClaim === 'object') {
    if (currentClaim.status === 'quota_wait') {
      violate('Active claim is parked in quota_wait; refusing unresumed merge', '这个任务还在等额度恢复');
    }
    if (currentClaim.task !== undefined && currentClaim.task !== null && Number(currentClaim.task) !== Number(envelope.task)) {
      violate(`Claim task mismatch: claim task=${currentClaim.task} != envelope task=${envelope.task}`, '任务已经换人做了');
    }
    if (currentClaim.role && String(currentClaim.role) !== String(envelope.role)) {
      violate(`Claim role mismatch: claim role=${currentClaim.role} != envelope role=${envelope.role}`, '任务已经换人做了');
    }
    // A released task starts again at epoch 1, so only the run id tells a late delivery from the current one.
    if (String(currentClaim.runId ?? '') !== String(envelope.runId ?? '')) {
      violate(`Claim run mismatch: claim run=${currentClaim.runId ?? 'none'} != envelope run=${envelope.runId ?? 'none'}`, '任务已经换人做了');
    }
  }

  // Everything above proves who is delivering. Later violations are about the change itself.
  const trusted = violations.length === 0;

  if (targetBranch && policy.targetBranch && policy.targetBranch !== targetBranch) {
    violate(`policy.targetBranch is ${policy.targetBranch}, but merge-task.yml merges into ${targetBranch}`, `项目规则写的合并到 ${policy.targetBranch}，实际要合并到 ${targetBranch}，两边要改成一样`);
  }

  // Optional strict role whitelist
  if (Array.isArray(policy.allowedRoles) && policy.allowedRoles.length > 0 && !policy.allowedRoles.includes(envelope.role)) {
    violate(`Role "${envelope.role}" is not in policy.allowedRoles`, `项目规则里不让岗位 ${envelope.role} 交活`);
  }

  const businessChanges = changes.filter(c => c.path !== '.worker-envelope.json');
  if (businessChanges.length > (policy.maxFilesChanged ?? 60)) {
    violate(`Too many files changed: ${businessChanges.length} > ${policy.maxFilesChanged}`, `改的文件太多（${businessChanges.length} 个，上限 ${policy.maxFilesChanged ?? 60}）`);
  }
  if (diffBytes > (policy.maxDiffBytes ?? 524288)) {
    violate(`Diff size exceeds limit: ${diffBytes} > ${policy.maxDiffBytes}`, '改动太大，超过了项目规则的上限');
  }

  const protectedPatterns = policy.protectedPaths ?? [];
  const rolePolicy = resolveRolePolicy(policy.roles, envelope.role);

  if (policy.requireRolePolicy === true && !rolePolicy) {
    violate(`Role "${envelope.role}" has no entry in policy.roles`, `项目规则里没写岗位 ${envelope.role} 能改什么`);
  }

  for (const ch of businessChanges) {
    // git quotes a path it cannot write plainly; no rule would match it, so it must not pass as harmless.
    if (ch.path?.startsWith('"')) {
      violate(`Unreadable file name: ${ch.path}`, `文件名认不出来：${ch.path}`);
      continue;
    }
    if (matchesAny(ch.path, protectedPatterns)) {
      rule(ch.path, `Protected path touched: ${ch.path}`, `${ch.path} 是谁都不能改的文件`);
      continue;
    }

    if (policy.forbidTestDeletion !== false && ch.status === 'D' && matchesAny(ch.path, policy.testPathPatterns ?? [])) {
      violate(`Deleting existing test file is forbidden: ${ch.path}`, `不许删已有的测试文件：${ch.path}`);
    }

    if (rolePolicy) {
      if (rolePolicy.allowedPaths?.length && !matchesAny(ch.path, rolePolicy.allowedPaths)) {
        rule(ch.path, `Role "${envelope.role}" may not modify: ${ch.path}`, `${ch.path} 不在岗位 ${envelope.role} 能改的范围里`);
      }
      if (rolePolicy.addOnly && ch.status !== 'A') {
        rule(ch.path, `Role "${envelope.role}" is add-only (cannot ${ch.status}): ${ch.path}`, `${ch.path}：这个岗位只能新增文件，不能改或删已有的`);
      }
      const ext = path.extname(ch.path).toLowerCase();
      const base = path.basename(ch.path);
      if (rolePolicy.forbiddenExtensions?.includes(ext)) {
        rule(ch.path, `Forbidden file extension for role "${envelope.role}": ${ch.path}`, `${ch.path}：这个岗位不能交这种类型的文件`);
      }
      const extOk = !rolePolicy.allowedExtensions?.length || rolePolicy.allowedExtensions.includes(ext);
      const nameOk = rolePolicy.allowedExactNames?.includes(base) ?? false;
      if (!extOk && !nameOk) {
        rule(ch.path, `Disallowed file type for role "${envelope.role}": ${ch.path}`, `${ch.path}：这个岗位不能交这种类型的文件`);
      }
    }
  }

  if (envelope.status === 'done' && policy.verifyMode === 'ci_lint_plus_local_attest') {
    if (envelope.localTestExitCode !== null && envelope.localTestExitCode !== 0) {
      violate(`Local test exit code was non-zero: ${envelope.localTestExitCode}`, '做的人自己跑测试没通过');
    }
  }

  // Only when nothing else is wrong can the AI be sent back to put it right by itself.
  const fixable = trusted && rules > 0 && rules === violations.length;
  return { ok: violations.length === 0, trusted, violations, reasons, businessFiles: businessChanges.length, fixable, ...(fixable ? { how: howToFix(broken, rolePolicy) } : {}) };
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
    fs.writeFileSync(envFile, JSON.stringify(heldByRules(envelope, result), null, 2));
    process.exit(0);
  }
  process.exit(result.ok ? 0 : 1);
}
