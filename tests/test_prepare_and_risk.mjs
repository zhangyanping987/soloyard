import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FleetRunner } from '../worker/runner.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-ready-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const make = d => new FleetRunner({ pc: 't', dataDir: path.join(d, 'data'), projects: [] }, { baseDir: d, configPath: path.join(d, 'worker.json') });

test('after a login the AI is tested, and reports on itself only when it works and has quota', async () => {
  const d = tmpDir();
  try {
    const r = make(d);
    const checks = [];
    r.startSelfCheck = o => checks.push(o);
    const win = pct => ({ accountSummary: { quotaWindows: [{ remainingPct: pct }] } });
    r.doctorReport = { clis: [{ name: 'a', ...win(80) }, { name: 'low', ...win(1) }] };
    const run = async (name, result, opts = {}) => { r.prepareCli(name, { test: async () => ({ result }), ...opts }); assert.equal(r._prepare.state, 'testing'); await r._prepareJob; return r._prepare; };
    assert.equal((await run('a', { ok: true, kind: 'ready_code' })).state, 'ok');
    assert.deepEqual(checks, [{ names: ['a'], onlyNew: true, source: 'auto' }]);
    await run('low', { ok: true, kind: 'ready_code' });
    await run('a', { ok: true, kind: 'chat_only' });
    await run('a', { ok: true, kind: 'ready_code' }, { accountId: 'second' });
    const bad = await run('a', { ok: false, kind: 'need_login', conclusion: '没登录', action: '去登录' });
    assert.deepEqual([bad.state, bad.conclusion, bad.action], ['bad', '没登录', '去登录']);
    assert.equal(checks.length, 1);
    r.prepareCli('a', { test: async () => { throw new Error('坏了'); } });
    await r._prepareJob;
    assert.deepEqual([r._prepare.state, r._prepare.conclusion], ['bad', '坏了']);
  } finally { drop(d); }
});

test('the low-disk warning goes away by itself once space was cleared', () => {
  const d = tmpDir();
  try {
    const r = make(d);
    const other = { level: 'warn', code: 'x' };
    r.doctorReport = { ok: false, clis: [], environment: { freeDiskGb: 0.1 }, alerts: [{ level: 'bad', code: 'disk_low', conclusion: '旧的' }, other] };
    r.config.minFreeDiskGb = 0;
    const seen = r.getSnapshot().doctor;
    assert.deepEqual([seen.ok, seen.alerts], [true, [other]]);
    assert.notEqual(seen.environment.freeDiskGb, 0.1);
    r.config.minFreeDiskGb = 1e9;
    const low = r.getSnapshot().doctor;
    assert.deepEqual([low.ok, low.alerts.map(a => a.code)], [false, ['disk_low', 'x']]);
  } finally { drop(d); }
});

test('an AI refused by its platform stays off, also after a restart, until a test passes', () => {
  const d = tmpDir();
  try {
    const r = make(d);
    r._coolDown('busy', { kind: 'quota_exceeded', cooldownMs: 60_000, conclusion: '用完' });
    r._coolDown('shut', { kind: 'access_blocked', cooldownMs: 60_000, conclusion: '403' });
    const again = make(d);
    assert.deepEqual([...again.cliCooldowns.keys()], ['shut']);
    assert.ok(again.cliCooldowns.get('shut') > Date.now() + 365 * 86_400_000);
    assert.equal(again._liftCoolDown('shut'), true);
    assert.equal(make(d).cliCooldowns.size, 0);
  } finally { drop(d); }
});

