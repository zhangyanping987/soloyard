import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateCodexQuotaRecovery } from '../worker/lib/quota-recovery.mjs';

const midnight = Date.parse('2026-12-30T00:00:00+08:00');
const defaultWait = {
  accountId: 'account-a',
  model: 'model-a',
  limitIds: ['codex'],
  failedAtMs: midnight - 60_000,
  recheckAtMs: midnight,
};

function window(usedPercent, resetsAtMs, windowDurationMins = 300) {
  return { usedPercent, resetsAt: resetsAtMs / 1000, windowDurationMins };
}

function bucket({
  primary = window(5, midnight + 60_000),
  secondary = window(5, midnight + 300_000, 10_080),
  limitId = 'codex',
  rateLimitReachedType = null,
} = {}) {
  return { limitId, primary, secondary, rateLimitReachedType };
}

function sample(result, sampledAtMs = midnight - 1000) {
  return { accountId: 'account-a', model: 'model-a', sampledAtMs, result };
}

function evaluate(result, { nowMs = midnight, sampledAtMs, wait = defaultWait } = {}) {
  return evaluateCodexQuotaRecovery({ wait, sample: sample(result, sampledAtMs), nowMs });
}

test('positive real usage qualifies even before the advised recheck time', () => {
  const nowMs = midnight - 500;
  assert.deepEqual(evaluate({ rateLimits: bucket() }, { nowMs }), {
    status: 'ready', reason: 'fresh_positive_quota', sampledAtMs: midnight - 1000,
  });
});

test('uses absolute seconds across a local midnight and differing date offsets', () => {
  const resetAt = Date.parse('2026-12-29T08:01:00-08:00');
  assert.equal(resetAt, midnight + 60_000);
  assert.equal(evaluate({
    rateLimits: bucket({ primary: window(0, resetAt) }),
  }, { nowMs: Date.parse('2026-12-30T00:00:10+08:00') }).status, 'ready');
  assert.equal(evaluate({
    rateLimits: bucket({ primary: window(0, resetAt) }),
  }, { nowMs: Date.parse('2026-12-29T08:00:10-08:00') }).status, 'ready');
});

test('exhausted windows keep blocking at and after their reported reset time', () => {
  const result = {
    rateLimits: bucket({ primary: window(100, midnight) }),
    rateLimitResetCredits: { availableCount: 2 },
  };
  for (const offset of [-500, 0, 500]) {
    const decision = evaluate(result, { nowMs: midnight + offset });
    assert.equal(decision.reason, 'limit_reached');
    assert.ok(decision.nextCheckAtMs > midnight + offset);
    if (offset < 0) assert.equal(decision.nextCheckAtMs, midnight);
  }
  assert.equal(evaluate(result, {
    nowMs: midnight + 20_000, sampledAtMs: midnight + 19_000,
  }).reason, 'limit_reached');

  const recovered = evaluate({ rateLimits: bucket({ primary: window(3, midnight + 300_000) }) }, {
    nowMs: midnight + 20_000, sampledAtMs: midnight + 19_000,
  });
  assert.equal(recovered.status, 'ready');
});

test('positive primary quota does not suffice if the secondary window is exhausted', () => {
  const result = { rateLimits: bucket({ secondary: window(100, midnight + 45_000, 10_080) }) };
  const decision = evaluate(result);
  assert.equal(decision.reason, 'limit_reached');
  assert.equal(decision.nextCheckAtMs, midnight + 45_000);
});

test('a server-classified reached state blocks even when both percentages are positive', () => {
  assert.equal(evaluate({
    rateLimits: bucket({ rateLimitReachedType: 'workspaceOwnerCreditsDepleted' }),
  }).reason, 'limit_reached');
});

test('an offline probe or missing response never qualifies, even after the hint', () => {
  const nowMs = midnight + 120_000;
  const wait = { ...defaultWait, lastSampledAtMs: midnight - 1000 };
  for (const missing of [undefined, null, { error: 'disconnected' }]) {
    assert.deepEqual(evaluateCodexQuotaRecovery({ wait, sample: missing, nowMs }), {
      status: 'waiting', reason: 'sample_unavailable', nextCheckAtMs: nowMs + 60_000,
    });
  }
});

test('requires valid primary and secondary window data with Unix-second timestamps', () => {
  const invalidWindows = [
    null,
    {},
    { ...window(5, midnight + 60_000), resetsAt: midnight + 60_000 },
    { ...window(5, midnight + 60_000), resetsAt: (midnight + 60_000) / 1000 + 0.5 },
    { ...window(5, midnight + 60_000), resetsAt: String((midnight + 60_000) / 1000) },
    { ...window(5, midnight + 60_000), resetsAt: null },
    { ...window(5, midnight + 60_000), windowDurationMins: 0 },
    window(-1, midnight + 60_000),
    window(101, midnight + 60_000),
  ];
  for (const invalid of invalidWindows) {
    assert.equal(evaluate({ rateLimits: bucket({ primary: invalid }) }).reason, 'invalid_window');
    assert.equal(evaluate({ rateLimits: bucket({ secondary: invalid }) }).reason, 'invalid_window');
  }
});

test('positive quota from an expired window requires a new probe', () => {
  for (const resetAtMs of [midnight, midnight - 1000]) {
    assert.equal(evaluate({
      rateLimits: bucket({ primary: window(5, resetAtMs) }),
    }).reason, 'expired_window');
  }
});

test('rejects old, future, pre-failure, and repeated observations', () => {
  const result = { rateLimits: bucket() };
  for (const sampledAtMs of [midnight - 30_001, midnight + 1, defaultWait.failedAtMs, defaultWait.failedAtMs - 1]) {
    assert.equal(evaluate(result, { sampledAtMs }).reason, 'stale_sample');
  }

  const accepted = evaluate(result);
  const wait = { ...defaultWait, lastSampledAtMs: accepted.sampledAtMs };
  assert.equal(evaluate(result, { wait }).reason, 'replayed_sample');
  assert.equal(evaluate(result, { wait, sampledAtMs: midnight - 1001 }).reason, 'replayed_sample');
  assert.equal(evaluate(result, { wait, sampledAtMs: midnight }).status, 'ready');
});

test('requires the original account and model', () => {
  const original = sample({ rateLimits: bucket() });
  for (const different of [{ accountId: 'account-b' }, { model: 'model-b' }]) {
    assert.equal(evaluateCodexQuotaRecovery({
      wait: defaultWait, sample: { ...original, ...different }, nowMs: midnight,
    }).reason, 'identity_mismatch');
  }
});

test('uses all applicable metered buckets and avoids guessing from the compatibility view', () => {
  const wait = { ...defaultWait, limitIds: ['codex', 'codex_other'] };
  const codex = bucket();
  const other = bucket({ limitId: 'codex_other' });
  const exhausted = bucket({ limitId: 'codex_other', primary: window(100, midnight + 1000) });
  assert.equal(evaluate({ rateLimits: codex }, { wait }).reason, 'missing_bucket');
  assert.equal(evaluate({
    rateLimits: other, rateLimitsByLimitId: { codex },
  }, { wait }).reason, 'missing_bucket');
  assert.equal(evaluate({
    rateLimitsByLimitId: { codex, codex_other: codex },
  }, { wait }).reason, 'missing_bucket');
  assert.equal(evaluate({
    rateLimitsByLimitId: { codex, codex_other: exhausted },
  }, { wait }).reason, 'limit_reached');
  assert.equal(evaluate({
    rateLimitsByLimitId: { codex, codex_other: other, unrelated: exhausted },
  }, { wait }).status, 'ready');
});

test('uncertain model-to-bucket routing blocks recovery', () => {
  for (const limitIds of [undefined, [], [''], new Array(1)]) {
    const wait = { ...defaultWait, limitIds };
    assert.equal(evaluate({ rateLimits: bucket() }, { wait }).reason, 'invalid_context');
  }
});
