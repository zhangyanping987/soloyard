import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  gitExec, listActiveClaims, parkQuotaClaim, readClaim, releaseClaim, renewClaim, resumeQuotaClaim, tryClaim,
} from '../worker/lib/git-engine.mjs';

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-quota-fence-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bare = path.join(tmp, 'remote.git');
  const first = path.join(tmp, 'first');
  const second = path.join(tmp, 'second');
  gitExec(tmp, ['init', '-q', '--bare', bare]);
  gitExec(tmp, ['clone', '-q', bare, first]);
  gitExec(tmp, ['clone', '-q', bare, second]);
  return { bare, first, second };
}

const task = 7;
const owner = { pc: 'pc-a', role: 'dev', runId: 'run-1' };
const start = Date.parse('2030-12-31T23:55:00Z');
const parkedAt = start + 60_000;
const later = start + 7 * 24 * 60 * 60_000;

test('parked claims survive the original expiration and block other computers and renewal', async t => {
  const { bare, first, second } = fixture(t);
  const running = await tryClaim(first, task, { ...owner, now: start });
  assert.equal(running.acquired, true);
  const parked = await parkQuotaClaim(first, task, {
    ...owner, expectedSha: running.sha, now: parkedAt, sessionId: 'do-not-publish',
  });
  assert.equal(parked.acquired, true);
  assert.equal(parked.epoch, running.epoch);
  assert.equal(parked.claim.status, 'quota_wait');
  assert.equal(parked.claim.runId, owner.runId);
  assert.ok(Date.parse(parked.claim.expiresAt) > later, 'legacy readers check only the expiry');
  assert.doesNotMatch(gitExec(bare, ['log', '-1', '--format=%B', 'refs/claims/7']), /do-not-publish/);
  const [listed] = await listActiveClaims(second, { now: later, strict: true });
  assert.equal(listed.sha, parked.sha);

  const other = await tryClaim(second, task, { ...owner, pc: 'pc-b', runId: 'other', now: later });
  assert.equal(other.acquired, false);
  assert.equal(other.reason, 'active_lease');
  const renewal = await renewClaim(first, task, { ...owner, epoch: running.epoch, now: later });
  assert.equal(renewal.kind, 'preempted');
  await assert.rejects(releaseClaim(first, task, { expectedSha: running.sha }));
  assert.equal((await readClaim(second, task)).sha, parked.sha);
});

test('only one same-owner Git transition wins under concurrency and replay', async t => {
  const { first, second } = fixture(t);
  const running = await tryClaim(first, task, { ...owner, now: start });
  const park = { ...owner, expectedSha: running.sha, now: parkedAt };
  const parks = await Promise.all([first, second].map(repo => parkQuotaClaim(repo, task, park)));
  assert.equal(parks.filter(result => result.acquired).length, 1);
  const parked = parks.find(result => result.acquired);
  assert.equal((await parkQuotaClaim(second, task, park)).acquired, false);
  const resume = { ...owner, previousRunId: owner.runId, runId: 'run-2', expectedSha: parked.sha, now: later };

  for (const changes of [{ pc: 'pc-b' }, { role: 'qa' }, { previousRunId: 'old' }, { runId: owner.runId }]) {
    assert.equal((await resumeQuotaClaim(second, task, { ...resume, ...changes })).acquired, false);
    assert.equal((await readClaim(second, task)).sha, parked.sha);
  }
  const results = await Promise.all([first, second].map(repo => resumeQuotaClaim(repo, task, resume)));
  assert.equal(results.filter(result => result.acquired).length, 1);
  const resumed = results.find(result => result.acquired);
  assert.equal(resumed.epoch, running.epoch + 1);
  assert.equal(resumed.claim.status, 'running');
  assert.equal(resumed.claim.runId, 'run-2');
  assert.equal((await resumeQuotaClaim(first, task, resume)).acquired, false);
  await assert.rejects(releaseClaim(first, task, { expectedSha: parked.sha }));
  assert.equal((await readClaim(second, task)).sha, resumed.sha);
});

test('expired, absent and replaced claims cannot be parked or resumed', async t => {
  const { first, second } = fixture(t);
  const running = await tryClaim(first, task, { ...owner, now: start, leaseMinutes: 5 });
  const expired = start + 5 * 60_000;
  const park = { ...owner, expectedSha: running.sha, now: expired };
  assert.equal((await parkQuotaClaim(first, task, park)).reason, 'lease_expired');
  const newer = await tryClaim(second, task, { ...owner, pc: 'pc-b', runId: 'new', now: expired });
  assert.equal(newer.acquired, true);
  assert.equal((await parkQuotaClaim(first, task, { ...park, now: parkedAt })).reason, 'cas_lost');
  assert.equal((await readClaim(second, task)).sha, newer.sha);

  const parked = await parkQuotaClaim(second, task, {
    ...newer.claim, expectedSha: newer.sha, now: expired + 60_000,
  });
  assert.equal(parked.acquired, true);
  await releaseClaim(second, task, { expectedSha: parked.sha });
  const resume = { ...newer.claim, previousRunId: 'new', runId: 'next', expectedSha: parked.sha, now: later };
  assert.equal((await resumeQuotaClaim(second, task, resume)).reason, 'cas_lost');
  const replacement = await tryClaim(first, task, { ...owner, runId: 'replacement', now: later });
  assert.equal(replacement.acquired, true);
  assert.equal((await resumeQuotaClaim(second, task, { ...resume, expectedSha: replacement.sha })).acquired, false);
  assert.equal((await readClaim(first, task)).sha, replacement.sha);
});
