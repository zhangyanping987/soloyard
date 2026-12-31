import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { FIXES, loadFeedback, newFeedback, pickDiagnosers, problemContext, readDiagnosis, runDiagnosis, saveFeedback, scrub } from '../worker/lib/feedback.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { handleFeedbackRoutes } from '../worker/ui/feedback-routes.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-feedback-test-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => { setTimeout(r, 30); });
  }
  throw new Error('timed out');
};

test('keys, addresses and mail are removed before anything is kept or shown to an AI', () => {
  const fakeKey = ['ghp', 'a'.repeat(30)].join('_');
  const out = scrub(`x ${fakeKey} Bearer abc.def-123 {"token":"s3cretvalue"} me@example.com 10.1.2.3 127.0.0.1 https://u:p@example.com/a`);
  for (const bad of [fakeKey, 'abc.def-123', 's3cretvalue', 'me@example.com', '10.1.2.3', 'u:p@']) assert.ok(!out.includes(bad), bad);
  assert.ok(out.includes('127.0.0.1') && out.includes('https://example.com/a'));
  assert.equal(newFeedback({ error: `坏了 ${fakeKey}` }).error, '坏了 [密钥]');
  const d = tmpDir();
  try {
    fs.writeFileSync(path.join(d, 'audit.log'), `{"x":1}\n{"token":"s3cretvalue"}\n`);
    assert.ok(!JSON.stringify(problemContext({ dataDir: d, runtimeDir: d, runId: '../..' })).includes('s3cretvalue'));
  } finally { drop(d); }
});

test('an answer can only name a listed fix or window', () => {
  assert.equal(readDiagnosis(null), null);
  assert.equal(readDiagnosis({ who: 'fix', fix: 'restart' }), null);
  assert.deepEqual([readDiagnosis({ cause: 'a', who: 'fix', fix: 'restart' }).fix, readDiagnosis({ cause: 'a', who: 'fix', fix: 'rm -rf' }).who], ['restart', 'unsure']);
  assert.equal(readDiagnosis({ cause: 'a', who: 'fix', fix: 'constructor' }).who, 'unsure');
  const u = readDiagnosis({ cause: 'a', who: 'user', steps: ['登录'], go: 'login', goCli: 'codex' });
  assert.deepEqual([u.go, u.goCli], ['login', 'codex']);
  assert.equal(readDiagnosis({ cause: 'a', who: 'user', steps: ['x'], go: 'javascript:1', goCli: '<b>' }).go, '');
  for (const f of Object.values(FIXES)) for (const [, p] of f.calls) assert.match(p, /^\/api\//);
});

test('only an AI that works, has quota and is not the one that failed is asked', () => {
  const ok = { installed: true, lastSmoke: { kind: 'ready_code' } };
  const doctor = { clis: [
    { ...ok, name: 'slow' }, { ...ok, name: 'fast' }, { ...ok, name: 'failed' }, { ...ok, name: 'off', disabled: true },
    { ...ok, name: 'empty', accountSummary: { status: 'ready_code', quotaWindows: [{ remainingPct: 80 }, { remainingPct: 1.2 }] } },
    { name: 'untested', installed: true },
  ] };
  const selfChecks = { slow: { ok: true, durationMs: 90 }, fast: { ok: true, durationMs: 20 } };
  assert.deepEqual(pickDiagnosers({ doctor, selfChecks, exclude: 'failed' }), ['fast', 'slow']);
  assert.deepEqual(pickDiagnosers({ doctor, selfChecks, exclude: 'failed', busy: ['fast'] }), ['slow', 'fast']);
});

test('the AI works in a copy without settings, and its change comes back as a patch', async () => {
  const d = tmpDir();
  try {
    const code = path.join(d, 'code');
    fs.mkdirSync(path.join(code, 'worker'), { recursive: true });
    fs.mkdirSync(path.join(code, 'my-adapters'));
    fs.writeFileSync(path.join(code, 'worker', 'a.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(code, 'worker.json'), '{"secret":1}');
    const ai = `const fs=require('fs');const p=JSON.parse(fs.readFileSync('problem.json','utf8'));
if(fs.existsSync('source/worker.json')||fs.existsSync('source/my-adapters'))process.exit(3);
fs.writeFileSync('source/worker/a.mjs','export const a = 2;\\n');
fs.writeFileSync('diagnosis.json',JSON.stringify({cause:'写错了 '+p.error,who:'code',detail:'a.mjs:1'}));`;
    fs.mkdirSync(path.join(d, 'my-adapters'));
    fs.writeFileSync(path.join(d, 'my-adapters', 'fake.json'), JSON.stringify({ name: 'fake', binaries: [process.execPath], args: ['-e', ai, '{prompt}'] }));
    const out = await runDiagnosis('fake', { error: '坏了' }, { customAdaptersDir: './my-adapters', useBwrap: false }, { baseDir: d, dataDir: d, codeRoot: code });
    assert.deepEqual([out.who, out.cause], ['code', '写错了 坏了']);
    assert.match(out.patch, /-export const a = 1;\n\+export const a = 2;/);
    assert.equal(fs.readFileSync(path.join(code, 'worker', 'a.mjs'), 'utf8'), 'export const a = 1;\n');
  } finally { drop(d); }
});

test('a report is looked into, falls back to a second AI, and ends with a fix or the GM', async () => {
  const d = tmpDir();
  let ui;
  try {
    const runner = new FleetRunner({ pc: 't', dataDir: path.join(d, 'data'), projects: [] }, { baseDir: d, configPath: path.join(d, 'worker.json') });
    const ok = { installed: true, lastSmoke: { kind: 'ready_code' } };
    runner.doctorReport = { clis: [{ ...ok, name: 'one', displayName: 'One' }, { ...ok, name: 'two', displayName: 'Two' }], alerts: [] };
    const answers = { one: () => { throw new Error('没额度'); }, two: () => ({ cause: '后台卡住了', who: 'fix', fix: 'resume', steps: [], detail: '', patch: '' }) };
    const asked = [];
    const real = runner.startDiagnosis.bind(runner);
    runner.startDiagnosis = p => real(p, { diagnose: async (cli, problem) => { asked.push([cli, Boolean(problem.context)]); return answers[cli](); } });
    ui = createUiServer({ runner });
    const { port } = await ui.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const call = async (p, body) => (await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined)).json();
    // The route is driven directly so that polling does not slow the test down.
    const inFlight = new Set();
    const post = (route, body) => new Promise(resolve => {
      handleFeedbackRoutes({ method: 'POST', headers: {} }, {}, new URL(`http://x${route}`), route, {
        loopback: true, inFlight, runner, port, sendJson: (_r, status, obj) => resolve({ status, ...obj }), readJsonBody: async () => body, getStatus: () => ({}), pollMs: 20,
      });
    });
    const { id } = await post('/api/feedback', { error: '没反应' });
    const rec = await until(() => loadFeedback(runner.dataDir).find(r => r.id === id && r.state !== 'checking'));
    assert.deepEqual([rec.state, rec.result.fix, rec.ai], ['answered', 'resume', 'two@t']);
    assert.deepEqual(asked, [['one', true], ['two', true]]);

    runner.setPaused(true);
    assert.equal((await post('/api/feedback/fix', { id })).items[0].state, 'fixed');
    assert.equal(runner.paused, false);
    assert.equal((await post('/api/feedback/update', { id, action: 'done', note: '好了' })).items[0].note, '好了');

    answers.two = answers.one;
    const second = await post('/api/feedback', { error: '又坏了' });
    const gm = await until(() => loadFeedback(runner.dataDir).find(r => r.id === second.id && r.state === 'gm'));
    assert.match(gm.reason, /没额度/);
    assert.equal((await post('/api/feedback/fix', { id: gm.id })).status, 400);
    assert.equal((await post('/api/feedback', { error: '' })).status, 400);

    saveFeedback(runner.dataDir, { ...newFeedback({ error: '断了' }), id: 'lost' });
    assert.equal((await call('/api/feedback')).items.find(r => r.id === 'lost').state, 'gm');
  } finally {
    ui?.server.close();
    ui?.server.closeAllConnections?.();
    drop(d);
  }
});

test('the main console reads peer feedback but cannot write through the proxy', async () => {
  const d = tmpDir();
  const uis = [];
  const open = async (pc, ui = {}) => {
    const runner = new FleetRunner({ pc, dataDir: path.join(d, pc), projects: [], ui }, { baseDir: d, configPath: path.join(d, `${pc}.json`) });
    runner.doctorReport = { clis: [], alerts: [] };
    const server = createUiServer({ runner });
    uis.push(server);
    return { runner, base: `http://127.0.0.1:${(await server.listen(0, '127.0.0.1')).port}` };
  };
  try {
    const far = await open('far', { accessToken: 'x' });
    saveFeedback(far.runner.dataDir, { ...newFeedback({ error: '那台坏了' }), id: 'f1', state: 'gm' });
    const hub = await open('hub', { peers: [{ id: 'far', name: '远处', url: far.base, token: 'x' }, { id: 'off', name: '关机', url: 'http://127.0.0.1:9', token: 'x' }] });
    const get = async q => (await (await fetch(`${hub.base}/api/feedback${q}`)).json()).items;
    assert.deepEqual(await get(''), []);
    const [item] = await get('?all=1');
    assert.deepEqual([item.id, item.onNode, item.node, item.nodeName, item.state], ['f1', 'far', 'far', 'far', 'gm']);
    const update = await fetch(`${hub.base}/api/node/far/api/feedback/update`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"f1","action":"done"}' });
    assert.equal(update.status, 403);
    assert.equal((await get('?all=1'))[0].state, 'gm');
  } finally {
    for (const u of uis) { u.server.close(); u.server.closeAllConnections?.(); }
    drop(d);
  }
});

test('errors get the right shortcut, and a hint about a field gets none', () => {
  const window = { fetch: async () => ({}) };
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/feedback.js', import.meta.url), 'utf8'), {
    window, document: { addEventListener() {} }, location: { hash: '' }, URLSearchParams, setTimeout, clearTimeout,
  });
  const help = window.FleetHelp;
  const to = p => help.jumpFor(p)?.target ?? '';
  assert.equal(to({ code: 'cli_login:codex', error: 'x' }), 'login');
  assert.equal(help.jumpFor({ code: 'cli_login:codex' }).cli, 'codex');
  assert.equal(to({ error: 'Codex 登录过期' }), 'login');
  assert.equal(to({ error: 'GitHub 没登录' }), 'github');
  assert.equal(to({ error: '额度用完了' }), 'accounts');
  assert.equal(to({ error: '豆包尚未安装' }), 'tools');
  assert.equal(to({ error: '莫名其妙' }), '');
  assert.equal(help.buttons({ error: '请填写名字' }), '');
  assert.ok(help.buttons({ error: '<img src=x>坏了' }).includes('让 AI 处理'));
  assert.ok(!help.buttons({ error: '<img src=x>坏了' }).includes('<img'));
});
