const DEFAULT_MAX_SAMPLE_AGE_MS = 30_000;
const RECHECK_INTERVAL_MS = 60_000;

const isTimestamp = value => Number.isSafeInteger(value) && value > 0;
const isIdentifier = value => typeof value === 'string' && value.length > 0 && value.trim() === value;

function parseWindow(window, sampledAtMs) {
  const { usedPercent, windowDurationMins, resetsAt } = window ?? {};
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
      !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0 ||
      !isTimestamp(resetsAt)) return null;

  const resetAtMs = resetsAt * 1000;
  const durationMs = windowDurationMins * 60_000;
  if (!isTimestamp(resetAtMs) || !isTimestamp(durationMs) ||
      resetAtMs - sampledAtMs > durationMs) return null;
  return { remainingPct: 100 - usedPercent, resetAtMs };
}

function getBucket(result, limitId) {
  const buckets = result?.rateLimitsByLimitId;
  if (buckets != null) {
    return Object.hasOwn(buckets, limitId) ? buckets[limitId] : null;
  }
  return (result?.rateLimits?.limitId ?? 'codex') === limitId ? result?.rateLimits : null;
}

// The caller binds the sample to the verified account and model and supplies every
// applicable metered limit ID. It records the UTC millisecond sampling time from
// the live RPC, so a cache hit or a failed poll must never receive a fresh time.
// Persist sampledAtMs as the watermark for subsequent checks of this wait.
export function evaluateCodexQuotaRecovery({
  wait, sample, nowMs, maxSampleAgeMs = DEFAULT_MAX_SAMPLE_AGE_MS,
} = {}) {
  if (!isTimestamp(nowMs) || !isTimestamp(maxSampleAgeMs) ||
      !isTimestamp(wait?.failedAtMs) || wait.failedAtMs > nowMs ||
      !isIdentifier(wait.accountId) || !isIdentifier(wait.model) ||
      !Array.isArray(wait.limitIds) || !wait.limitIds.length ||
      !Array.from(wait.limitIds).every(isIdentifier) ||
      (wait.lastSampledAtMs != null && (!isTimestamp(wait.lastSampledAtMs) || wait.lastSampledAtMs > nowMs))) {
    return { status: 'waiting', reason: 'invalid_context' };
  }

  const nextCheck = (...hints) => Math.min(nowMs + RECHECK_INTERVAL_MS, ...hints.filter(
    hint => isTimestamp(hint) && hint > nowMs,
  ));
  const waiting = (reason, ...hints) => ({
    status: 'waiting', reason, nextCheckAtMs: nextCheck(wait.recheckAtMs, ...hints),
  });

  if (!sample?.result) return waiting('sample_unavailable');
  if (sample.accountId !== wait.accountId || sample.model !== wait.model) return waiting('identity_mismatch');
  const { sampledAtMs } = sample;
  if (!isTimestamp(sampledAtMs) || sampledAtMs > nowMs ||
      sampledAtMs <= wait.failedAtMs || nowMs - sampledAtMs > maxSampleAgeMs) {
    return waiting('stale_sample');
  }
  if (sampledAtMs <= (wait.lastSampledAtMs ?? wait.failedAtMs)) return waiting('replayed_sample');

  const buckets = Array.from(new Set(wait.limitIds), limitId => ({ limitId, bucket: getBucket(sample.result, limitId) }));
  const windows = [];
  let limitReached = false;
  for (const { limitId, bucket } of buckets) {
    if (!bucket || (bucket.limitId != null && bucket.limitId !== limitId)) {
      return { ...waiting('missing_bucket'), sampledAtMs };
    }
    const primary = parseWindow(bucket.primary, sampledAtMs);
    const secondary = parseWindow(bucket.secondary, sampledAtMs);
    if (!primary || !secondary) return { ...waiting('invalid_window'), sampledAtMs };
    windows.push(primary, secondary);
    limitReached ||= bucket.rateLimitReachedType != null;
  }

  const exhaustedWindows = windows.filter(window => window.remainingPct === 0);
  if (limitReached || exhaustedWindows.length) {
    return { ...waiting('limit_reached', ...exhaustedWindows.map(window => window.resetAtMs)), sampledAtMs };
  }
  if (windows.some(window => window.resetAtMs <= nowMs)) {
    return { ...waiting('expired_window'), sampledAtMs };
  }

  return { status: 'ready', reason: 'fresh_positive_quota', sampledAtMs };
}
