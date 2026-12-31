import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { signEnvelope } from '../worker/lib/envelope.mjs';

const policy = JSON.parse(fs.readFileSync(new URL('../templates/policy.json', import.meta.url), 'utf8'));

const baseEnv = {
  schemaVersion: 1,
  task: 10,
  epoch: 2,
  status: 'done',
  role: 'dev-1',
  localTestExitCode: 0,
};

test('merge-gate accepts valid code change with matching epoch, claim, and branch', () => {
  const res = evaluateMergeGate({
    envelope: baseEnv,
    policy,
    currentClaimEpoch: 2,
    currentClaim: { task: 10, epoch: 2, role: 'dev-1' },
    branchName: 'task/10-e2',
    changes: [{ status: 'M', path: 'src/app.js' }, { status: 'A', path: '.worker-envelope.json' }],
    diffBytes: 1200,
  });
  assert.equal(res.ok, true);
  assert.equal(res.violations.length, 0);
});

test('merge-gate rejects missing active claim by default and allows opt-out', () => {
  const rejected = evaluateMergeGate({
    envelope: baseEnv,
    policy,
    currentClaimEpoch: null,
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.violations[0], /Missing or invalid active claim/);

  const optedOut = evaluateMergeGate({
    envelope: baseEnv,
    policy: { ...policy, requireActiveClaim: false },
    currentClaimEpoch: null,
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(optedOut.ok, true);
});

test('merge-gate rejects stale fencing token epoch, branch mismatch, claim role mismatch, and disallowed role', () => {
  const res = evaluateMergeGate({
    envelope: { ...baseEnv, epoch: 1 },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(res.ok, false);
  assert.match(res.violations[0], /Stale fencing token/);

  const badBranch = evaluateMergeGate({
    envelope: baseEnv,
    policy,
    currentClaimEpoch: 2,
    branchName: 'task/99-e2',
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(badBranch.ok, false);
  assert.match(badBranch.violations.join(';'), /Branch task mismatch/);

  const badRole = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'dev-1' },
    policy: { ...policy, allowedRoles: ['art', 'research'] },
    currentClaimEpoch: 2,
    currentClaim: { task: 10, epoch: 2, role: 'art' },
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(badRole.ok, false);
  assert.match(badRole.violations.join(';'), /Claim role mismatch/);
  assert.match(badRole.violations.join(';'), /not in policy\.allowedRoles/);
});

test('merge-gate validates HMAC-SHA256 envelope signature when secret or policy requires it', () => {
  const secret = 'unit-test-secret-value';
  const signed = { ...baseEnv, signature: signEnvelope(baseEnv, secret) };
  const ok = evaluateMergeGate({
    envelope: signed,
    policy: { ...policy, requireEnvelopeSignature: true },
    currentClaimEpoch: 2,
    hmacSecret: secret,
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(ok.ok, true);

  const tampered = evaluateMergeGate({
    envelope: { ...signed, role: 'art' },
    policy: { ...policy, requireEnvelopeSignature: true },
    currentClaimEpoch: 2,
    hmacSecret: secret,
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(tampered.ok, false);
  assert.match(tampered.violations.join(';'), /Invalid envelope signature/);
});

test('merge-gate rejects protected paths and test deletion', () => {
  const res = evaluateMergeGate({
    envelope: baseEnv,
    policy,
    currentClaimEpoch: 2,
    changes: [
      { status: 'M', path: 'docs/tasks/10.md' },
      { status: 'M', path: '.github/workflows/merge-task.yml' },
      { status: 'D', path: 'tests/app.test.mjs' },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 3);
});

test('merge-gate enforces art role add-only PNG/MP4/说明.md rules', () => {
  const okArt = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'art' },
    policy,
    currentClaimEpoch: 2,
    changes: [
      { status: 'A', path: 'art/samples/06/42.png' },
      { status: 'A', path: 'art/samples/06/说明.md' },
    ],
  });
  assert.equal(okArt.ok, true);

  const badArt = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'art' },
    policy,
    currentClaimEpoch: 2,
    changes: [
      { status: 'A', path: 'art/samples/06/model.safetensors' },
      { status: 'M', path: 'art/samples/05/10.png' },
      { status: 'A', path: 'src/hack.js' },
    ],
  });
  assert.equal(badArt.ok, false);
  assert.ok(badArt.violations.length >= 3);
});

test('merge-gate resolves numbered and aliased roles (art-1, researcher-1) and constrains lead', () => {
  // art-1 must NOT bypass policy.roles.art
  const badArt1 = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'art-1' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'M', path: 'src/hack.js' }],
  });
  assert.equal(badArt1.ok, false);
  assert.match(badArt1.violations[0], /may not modify: src\/hack\.js/);

  // researcher-1 must NOT bypass policy.roles.research
  const badRes1 = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'researcher-1' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'M', path: 'src/prod.js' }],
  });
  assert.equal(badRes1.ok, false);
  assert.match(badRes1.violations[0], /may not modify: src\/prod\.js/);

  const okRes1 = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'researcher-1' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'A', path: 'results/report.md' }],
  });
  assert.equal(okRes1.ok, true);

  // lead may update docs/** except protected paths (docs/lead.md, docs/tasks/**, plan.md), and never business code
  const okLead = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'lead' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'A', path: 'docs/architecture.md' }],
  });
  assert.equal(okLead.ok, true);

  const badLead = evaluateMergeGate({
    envelope: { ...baseEnv, role: 'lead' },
    policy,
    currentClaimEpoch: 2,
    changes: [
      { status: 'M', path: 'src/app.js' },
      { status: 'M', path: 'plan.md' },
      { status: 'M', path: 'docs/lead.md' },
    ],
  });
  assert.equal(badLead.ok, false);
  assert.equal(badLead.violations.length, 3);

  // qa role in default policy.json allows tests/** and docs/**, blocks src/**
  assert.equal(evaluateMergeGate({
    envelope: { ...baseEnv, role: 'qa-1' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'A', path: 'tests/regression.mjs' }],
  }).ok, true);
  assert.equal(evaluateMergeGate({
    envelope: { ...baseEnv, role: 'qa-1' },
    policy,
    currentClaimEpoch: 2,
    changes: [{ status: 'M', path: 'src/core.js' }],
  }).ok, false);

  // policy.strict.json enforces HMAC, allowedRoles, and dev/frontend paths
  const strictPolicy = JSON.parse(fs.readFileSync(new URL('../templates/policy.strict.json', import.meta.url), 'utf8'));
  assert.equal(strictPolicy.requireEnvelopeSignature, true);
  assert.equal(strictPolicy.verifyMode, 'ci_full');
  const strictSecret = 'strict-hmac-test';
  const signedDev = { ...baseEnv, role: 'dev-1' };
  signedDev.signature = signEnvelope(signedDev, strictSecret);
  assert.equal(evaluateMergeGate({
    envelope: signedDev,
    policy: strictPolicy,
    currentClaimEpoch: 2,
    hmacSecret: strictSecret,
    changes: [{ status: 'M', path: 'worker/runner.mjs' }],
  }).ok, true);
  const badRoleStrict = evaluateMergeGate({
    envelope: { ...signedDev, role: 'dev', signature: undefined },
    policy: strictPolicy,
    currentClaimEpoch: 2,
    hmacSecret: strictSecret,
    changes: [{ status: 'M', path: 'worker/runner.mjs' }],
  });
  assert.equal(badRoleStrict.ok, false);
  assert.match(badRoleStrict.violations.join(';'), /Invalid envelope signature/);
  assert.match(badRoleStrict.violations.join(';'), /not in policy\.allowedRoles/);
});

test('merge-gate reads Chinese paths, and refuses a name git had to quote', () => {
  const yml = fs.readFileSync(new URL('../templates/merge-task.yml', import.meta.url), 'utf8');
  assert.match(yml, /core\.quotepath=false diff --no-renames --name-status/);
  const judge = path => evaluateMergeGate({
    envelope: baseEnv,
    policy: { ...policy, roles: { dev: { allowedPaths: ['docs/*报告*.md'] } } },
    currentClaimEpoch: 2,
    currentClaim: { task: 10, epoch: 2, role: 'dev-1' },
    branchName: 'task/10-e2',
    changes: [{ status: 'A', path }],
  }).ok;
  assert.equal(judge('docs/v1_报告.md'), true);
  assert.equal(judge('docs/tasks/名单.md'), false);
  assert.equal(judge('"docs/tasks/\\345.md"'), false);
});

test('merge-gate rejects quota_wait claims as untrusted and never blocks the task', async () => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const res = evaluateMergeGate({
    envelope: baseEnv,
    policy,
    currentClaimEpoch: 2,
    currentClaim: { task: 10, epoch: 2, role: 'dev-1', status: 'quota_wait' },
    branchName: 'task/10-e2',
    changes: [{ status: 'M', path: 'src/app.js' }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.trusted, false);
  assert.match(res.violations.join(';'), /quota_wait/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gate-qw-'));
  try {
    const envFile = path.join(tmp, 'envelope.json');
    const policyFile = path.join(tmp, 'policy.json');
    const claimFile = path.join(tmp, 'claim.json');
    const changesFile = path.join(tmp, 'changes.tsv');
    fs.writeFileSync(envFile, JSON.stringify(baseEnv));
    fs.writeFileSync(policyFile, JSON.stringify(policy));
    fs.writeFileSync(claimFile, JSON.stringify({ task: 10, epoch: 2, role: 'dev-1', status: 'quota_wait' }));
    fs.writeFileSync(changesFile, 'M\tsrc/app.js\n');
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [
        new URL('../templates/merge-gate.mjs', import.meta.url).pathname,
        '--envelope', envFile, '--policy', policyFile, '--claim-json', claimFile,
        '--claim-epoch', '2', '--branch', 'task/10-e2', '--changes', changesFile,
        '--block-on-violation',
      ], { stdio: 'pipe' });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 1);
    assert.equal(JSON.parse(fs.readFileSync(envFile, 'utf8')).status, 'done');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('merge-task.yml deletes claims only with --force-with-lease against validated claim_sha', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { gitExec, parkQuotaClaim, resumeQuotaClaim, readClaim, tryClaim } = await import('../worker/lib/git-engine.mjs');
  const yml = fs.readFileSync(new URL('../templates/merge-task.yml', import.meta.url), 'utf8');
  assert.match(yml, /claim_sha=\$\{CLAIM_SHA\}/);
  const leases = yml.match(/--force-with-lease="refs\/claims\/\$\{TASK_ID\}:\$\{CLAIM_SHA\}"/g) ?? [];
  const deletes = yml.match(/":refs\/claims\/\$\{TASK_ID\}"/g) ?? [];
  assert.deepEqual([leases.length, deletes.length], [2, 2], 'both success and blocked paths must use conditional SHA delete');
  assert.equal((yml.match(/git push --atomic/g) ?? []).length, 2, 'the row and the claim change together');
  assert.doesNotMatch(yml, /git push origin ":refs\/claims\/\$\{TASK_ID\}"/);

  // Simulate late CI attempting to delete a claim that transitioned to quota_wait or a newer epoch.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-late-ci-'));
  try {
    const bare = path.join(tmp, 'remote.git');
    const clone = path.join(tmp, 'clone');
    gitExec(tmp, ['init', '-q', '--bare', bare]);
    gitExec(tmp, ['clone', '-q', bare, clone]);
    const c1 = await tryClaim(clone, 10, { pc: 'pc-a', role: 'dev-1', runId: 'run-1' });
    assert.equal(c1.acquired, true);
    const parked = await parkQuotaClaim(clone, 10, { pc: 'pc-a', role: 'dev-1', runId: 'run-1', expectedSha: c1.sha });
    assert.equal(parked.acquired, true);
    assert.throws(() => gitExec(clone, ['push', 'origin', `--force-with-lease=refs/claims/10:${c1.sha}`, ':refs/claims/10']));
    assert.equal((await readClaim(clone, 10)).sha, parked.sha);

    const resumed = await resumeQuotaClaim(clone, 10, { pc: 'pc-a', role: 'dev-1', previousRunId: 'run-1', runId: 'run-2', expectedSha: parked.sha });
    assert.equal(resumed.acquired, true);
    assert.throws(() => gitExec(clone, ['push', 'origin', `--force-with-lease=refs/claims/10:${parked.sha}`, ':refs/claims/10']));
    assert.throws(() => gitExec(clone, ['push', 'origin', `--force-with-lease=refs/claims/10:${c1.sha}`, ':refs/claims/10']));
    assert.equal((await readClaim(clone, 10)).sha, resumed.sha);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
