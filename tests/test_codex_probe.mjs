import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  probeCodexRecovery, readCodexAccountFingerprint, resolveCodexRecoveryLimitIds,
} from '../worker/lib/codex-probe.mjs';
import { parseCodexLimits } from '../worker/lib/quota.mjs';

const fakeServer = `
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_MODE;
if (process.argv[2] !== 'app-server' || process.cwd() !== fs.realpathSync(process.env.FAKE_CWD)) process.exit(1);
const window = { usedPercent: 5, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 60 };
const primary = { limitId: 'codex', primary: window, secondary: window, rateLimitReachedType: null };
let accountReads = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(process.env.FAKE_LOG, method + '\\n');
  let result;
  if (method === 'initialize') result = { userAgent: 'fake' };
  else if (method === 'initialized') continue;
  else if (method === 'config/read') {
    if (params.cwd !== process.env.FAKE_CWD || params.includeLayers !== false) process.exit(1);
    result = { config: { model_provider: mode === 'custom' ? 'custom' : null } };
  } else if (method === 'account/read') {
    if (params.refreshToken !== false) process.exit(1);
    accountReads++;
    const chatgptAccountId = mode === 'different-workspace' || (mode === 'switch' && accountReads === 2)
      ? 'fake-other-workspace' : 'fake-workspace';
    result = {
      account: { type: mode === 'key' ? 'apiKey' : 'chatgpt', email: 'fake@example.invalid' },
      userId: mode === 'different-user' ? 'fake-other-user' : 'fake-user',
      workspaceRouting: mode === 'missing' ? null : { chatgptAccountId, backendOrigin: 'https://example.invalid' },
    };
  } else if (method === 'account/rateLimits/read') {
    if (mode === 'hang') continue;
    if (mode === 'close') process.exit(0);
    if (mode === 'malformed') {
      console.log('[');
      continue;
    }
    if (mode === 'error') {
      console.log(JSON.stringify({ id, error: { code: -1, message: 'fake backend error' } }));
      continue;
    }
    if (mode === 'auth-event') console.log(JSON.stringify({ method: 'account/updated' }));
    result = { rateLimits: primary, rateLimitResetCredits: { privateField: 'fake-reset-id' } };
    if (mode === 'multiple') {
      result.rateLimitsByLimitId = { codex: primary, codex_special: {
        ...primary, limitId: 'codex_special', rateLimitReachedType: 'rate_limit_reached',
      } };
    }
  } else process.exit(1);
  console.log(JSON.stringify({ id, result }));
}
`;

async function fixture(t) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fleet-fake-codex-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const script = path.join(cwd, 'fake-codex.mjs');
  const bin = path.join(cwd, process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex');
  await writeFile(script, fakeServer);
  if (process.platform === 'win32') await writeFile(bin, '@"%~dp0fake-codex.mjs" %*\r\n');
  else {
    await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(bin, 0o700);
  }
  const log = path.join(cwd, 'rpc.log');
  const env = { ...process.env, OPENAI_API_KEY: '', OPENAI_BASE_URL: '', FAKE_LOG: log, FAKE_CWD: cwd };
  const options = { cwd, bin, env, timeoutMs: 2000, sandboxOpts: { useBwrap: false, sandboxBackend: 'env-only' } };
  const accountFingerprint = await readCodexAccountFingerprint(options);
  assert.match(accountFingerprint, /^[\da-f]{64}$/);
  const recovery = { ...options, model: 'explicit-codex-model', accountId: 'fixture', accountFingerprint, limitIds: ['codex'] };
  return { log, options, recovery, withMode: mode => ({ ...recovery, env: { ...env, FAKE_MODE: mode } }) };
}

test('Codex recovery uses a fresh read between two checks of the original account and workspace', async t => {
  const { log, recovery } = await fixture(t);
  const start = Date.now();
  const sample = await probeCodexRecovery(recovery);
  assert.equal(sample.accountId, recovery.accountId);
  assert.equal(sample.model, recovery.model);
  assert.ok(sample.sampledAtMs >= start && sample.sampledAtMs <= Date.now());
  assert.equal(sample.result.rateLimits.primary.usedPercent, 5);
  assert.equal(parseCodexLimits(sample.result).windows[0].remainingPct, 95);
  assert.doesNotMatch(JSON.stringify(sample), /fake-user|fake-workspace|fake@example|fake-reset-id/);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [
    'initialize', 'initialized', 'config/read', 'account/read',
    'initialize', 'initialized', 'config/read', 'account/read', 'account/rateLimits/read', 'account/read',
  ]);
});

test('Codex recovery fails closed for missing or changed identity, nondefault provider and RPC failures', async t => {
  const { withMode, options, recovery } = await fixture(t);
  for (const mode of ['missing', 'key', 'different-workspace', 'different-user', 'switch', 'custom',
    'error', 'malformed', 'close', 'auth-event']) {
    assert.equal(await probeCodexRecovery(withMode(mode)), null, mode);
  }
  assert.equal(await probeCodexRecovery({ ...withMode('hang'), timeoutMs: 250 }), null);
  assert.equal(await probeCodexRecovery({ ...recovery, cwd: path.join(options.cwd, 'missing') }), null);
  assert.equal(await readCodexAccountFingerprint({ ...options, env: { ...options.env, FAKE_MODE: 'missing' } }), null);
});

test('Codex recovery requires explicit model evidence and all reported quota buckets', async t => {
  const { recovery, withMode } = await fixture(t);
  assert.equal(resolveCodexRecoveryLimitIds({ model: 'default' }), null);
  assert.equal(resolveCodexRecoveryLimitIds({ model: '' }), null);
  assert.equal(resolveCodexRecoveryLimitIds({ model: recovery.model, limitId: '../codex' }), null);
  assert.deepEqual(resolveCodexRecoveryLimitIds({ model: recovery.model }), ['codex']);
  assert.equal(await probeCodexRecovery({ ...recovery, model: 'native' }), null);
  assert.equal(await probeCodexRecovery(withMode('multiple')), null);
  const limitIds = resolveCodexRecoveryLimitIds({ model: recovery.model, limitId: 'codex_special' });
  assert.deepEqual(limitIds, ['codex', 'codex_special']);
  assert.equal(await probeCodexRecovery({ ...recovery, limitIds }), null);
  const sample = await probeCodexRecovery({ ...withMode('multiple'), limitIds });
  assert.equal(sample.result.rateLimitsByLimitId.codex_special.rateLimitReachedType, 'blocked');
});
