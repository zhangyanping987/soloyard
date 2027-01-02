import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';
import { withWebhookAlerts } from '../worker/ui/peers-routes.mjs';
import { detectLocalCliAuth, loadCliEnv } from '../worker/lib/cli-auth.mjs';
import { classifyWebhookError, webhookFingerprint } from '../worker/lib/webhook-job.mjs';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t, runner, requireAuthForAll = false) {
  const ui = createUiServer({ runner, requireAuthForAll });
  const addr = await ui.listen(0);
  t.after(() => ui.close());
  return 'http://127.0.0.1:' + addr.port;
}

for (const remote of [true, false]) {
  test('management rejects ' + (remote ? 'peer' : 'tunnel') + ' writes before effects, allows diagnosis', async t => {
    const runner = {
      config: { pc: 'test', ui: { accessToken: 'fixture' } }, dataDir: temporary(t),
      getProblemContext: () => ({ ok: true }),
      startDiagnosis: () => ({ id: 'job' }),
      getDiagnosis: () => ({ id: 'job', state: 'done' }),
    };
    const base = await serve(t, runner, remote);
    const call = (method, route) => fetch(base + '/api/' + route, {
      method, headers: { Authorization: 'Bearer fixture', ...(!remote && { 'X-AF-Tunnel': '1' }) },
      body: method === 'POST' ? '{"mode":"auto"}' : undefined,
    });
    for (const route of ['advice', 'advice/mode', 'advice/apply', 'feedback', 'feedback/fix', 'feedback/update']) {
      assert.equal((await call('POST', route)).status, 403, route);
    }
    for (const route of ['feedback?all=1', 'feedback/patch?id=x', 'advice']) {
      assert.equal((await call('GET', route)).status, 403, route);
    }
    assert.equal(runner.config.advice, undefined);
    assert.deepEqual(fs.readdirSync(runner.dataDir), []);
    for (const route of ['feedback', 'feedback/context', 'feedback/diagnose?id=job']) {
      assert.equal((await call('GET', route)).status, 200, route);
    }
    assert.equal((await call('POST', 'feedback/diagnose')).status, 200);
  });
}

test('two local profiles can use separate bots, with no secrets in responses or adapter definitions', async t => {
  const dir = temporary(t);
  const runner = new FleetRunner({ pc: 'test', dataDir: dir, projects: [], customAdaptersDir: 'bots' }, { baseDir: dir });
  const base = await serve(t, runner);
  const save = async (name, url, edit = false) => {
    const r = await fetch(base + '/api/config/adapter/webhook', {
      method: 'POST', body: JSON.stringify({ name, displayName: name + ' label', url, key: 'private-fixture', edit }),
    });
    const body = await r.text();
    assert.doesNotMatch(body, /private-fixture|secret-endpoint/);
    return { status: r.status, ...JSON.parse(body) };
  };
  const a = 'https://example.invalid/secret-endpoint?bot=1';
  const b = 'https://example.invalid/secret-endpoint?bot=2';
  assert.equal((await save('grok-bot', a)).status, 200);
  const second = await save('writer', b);
  assert.equal(second.status, 200);
  const bots = second.doctor.clis.filter(c => c.protocol === 'webhook');
  assert.deepEqual(bots.map(c => c.webhookHash).sort(), [a, b].map(webhookFingerprint).sort());
  assert.ok(bots.every(c => c.loginMeta.loginMode === 'key' && !c.loginMeta.canWebLogin));
  assert.equal((await save('codex', b)).status, 400);
  assert.equal((await save('writer', a, true)).status, 400);
  assert.equal((await save('writer2', a + '#unused')).status, 400);
  assert.equal((await save('writer', b + '3')).status, 400);
  assert.equal(loadCliEnv(dir, 'writer').GROK_BOT_URL, b);
  assert.equal((await save('writer', b + '3', true)).status, 200);
  assert.equal(loadCliEnv(dir, 'writer').GROK_BOT_URL, b + '3');
  assert.equal(loadCliEnv(dir, 'grok-bot').GROK_BOT_URL, a);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'bots', 'writer.json'), 'utf8'), /private-fixture|secret-endpoint/);
});

test('overview flags matching active Webhooks in both health reports and drops stale warnings', async t => {
  const hash = webhookFingerprint('https://EXAMPLE.invalid:443/test#fragment');
  assert.equal(hash, webhookFingerprint('https://example.invalid/test'));
  assert.match(hash, /^[a-f0-9]{24}$/);
  assert.equal(webhookFingerprint('invalid'), null);
  const node = id => ({ id, name: id, online: true, doctor: { alerts: [], clis: [{ name: 'bot-' + id, protocol: 'webhook', webhookHash: hash }] } });
  const a = node('a'), b = node('b');
  assert.equal(withWebhookAlerts([a, b])[0].doctor.alerts[0].code, 'webhook_duplicate');
  assert.deepEqual(a.doctor.alerts, []);
  b.online = false;
  assert.deepEqual(withWebhookAlerts([a, b])[0].doctor.alerts, []);
  b.online = true;
  b.doctor.clis[0].disabled = true;
  assert.deepEqual(withWebhookAlerts([a, b])[0].doctor.alerts, []);
  b.doctor.clis[0].disabled = false;
  const runner = (n, ui) => {
    const r = new FleetRunner({ pc: n.id, dataDir: temporary(t), projects: [], ui });
    r.doctorReport = n.doctor;
    return r;
  };
  const far = await serve(t, runner(b, { accessToken: 'fixture' }), true);
  const hub = await serve(t, runner(a, { peers: [{ id: 'b', name: 'b', url: far, token: 'fixture' }] }));
  const ov = await (await fetch(hub + '/api/fleet/overview')).json();
  assert.deepEqual(ov.alerts.filter(x => x.code === 'webhook_duplicate').map(x => x.nodeId), ['local', 'b']);
  assert.ok(ov.nodes.every(n => n.doctor.alerts.some(x => x.code === 'webhook_duplicate')));
  assert.ok(!JSON.stringify(ov.alerts).includes(hash));
});

test('Bot dialog adds a second ID, preserves the selected Bot on edit and tests only that ID', async () => {
  const elements = {}, calls = [];
  const document = { getElementById: id => elements[id] ??= { addEventListener() {}, showModal() {}, close() {} } };
  const noop = () => {};
  const bot = { name: 'grok-bot', displayName: 'Existing' };
  const context = { document, state: { activeNode: 'local' }, nodeClis: () => [bot], realNode: x => x,
    nodeName: x => x, apiUrl: x => x, showBoxError: noop, setNodeDoctor: noop, refreshAcctLists: noop, showToast: noop,
    postJson: async (route, body) => { calls.push([route, body.name, body.edit]); return { result: { ok: true } }; } };
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/bot-view.js', import.meta.url), 'utf8'), context);
  context.openGrokBotModal();
  assert.equal(elements.gbId.value, 'grok-bot-2');
  elements.gbUrl.value = 'https://example.invalid/second';
  elements.gbKey.value = 'fixture';
  await elements.gbSave.onclick();
  assert.deepEqual(calls, [['/api/config/adapter/webhook', 'grok-bot-2', false], ['/api/config/adapter/smoke', 'grok-bot-2', undefined]]);
  assert.equal(elements.gbKey.value, '');
  context.openGrokBotModal('local', bot);
  assert.equal(elements.gbId.readOnly, true);
  assert.equal(elements.gbId.value, bot.name);
  assert.equal(elements.gbName.value, bot.displayName);
  assert.match(classifyWebhookError('[webhook:busy] HTTP 429', 1, 'bot').action, /额度/);
  assert.match(classifyWebhookError('[webhook:silent]', 1, 'bot').action, /批准/);
});

test('Doubao session detection covers Windows roaming and local profiles without exposing content', t => {
  for (const location of ['Roaming', 'Local']) {
    const homeDir = temporary(t);
    const dir = path.join(homeDir, 'AppData', location, 'doubao_cli', 'doubao-cli-pc-login');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'account'), '');
    assert.equal(detectLocalCliAuth('doubao', { homeDir, env: {} }).detected, false);
    fs.writeFileSync(path.join(dir, 'account'), 'not-disclosed');
    const report = detectLocalCliAuth('doubao', { homeDir, env: {} });
    assert.equal(report.detected, true);
    assert.doesNotMatch(JSON.stringify(report), /not-disclosed/);
  }
});

test('all board scripts initialize in HTML order with the real control IDs', () => {
  const read = file => fs.readFileSync(new URL('../worker/ui/web/' + file, import.meta.url), 'utf8');
  const page = read('index.html');
  const noop = () => {};
  const element = () => ({ addEventListener: noop, removeAttribute: noop, setAttribute: noop,
    querySelectorAll: () => [], dataset: {}, style: { setProperty: noop }, classList: { add: noop, remove: noop, toggle: noop } });
  const ids = new Map([...page.matchAll(/\sid="([^"]+)"/g)].map(m => [m[1], element()]));
  const document = { ...element(), documentElement: element(), body: element(),
    getElementById: id => ids.get(id) ?? null, querySelector: () => null };
  const sandbox = { document, location: { hash: '', search: '' }, URLSearchParams, AbortController, console,
    setInterval: noop, clearInterval: noop, setTimeout: noop, clearTimeout: noop,
    fetch: () => new Promise(() => {}), addEventListener: noop };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const [, src] of page.matchAll(/<script src="\/([^"]+)"/g)) {
    vm.runInContext(read(src === 'signin-view.js' ? 'signin-none.js' : src), ctx, { filename: src });
  }
  assert.equal(typeof ctx.AgentFleetUI.refresh, 'function');
  assert.equal(typeof ids.get('gbSave').onclick, 'function');
  assert.equal(typeof ids.get('btnNewTask').onclick, 'function');
});

// Another computer, answering with what it knew when it was asked; `hold` delays the answer.
async function fakePeer(t, state) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST') state.paused = true;
    const answer = JSON.stringify(req.method === 'POST' ? { ok: true } : { status: { pc: 'b', paused: state.paused }, tasks: state.tasks, config: { projects: [] } });
    if (req.method === 'GET') { state.asked?.(); await state.hold; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(answer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('right after a change sent to another computer the overview shows the new state', async t => {
  const state = { paused: false, tasks: [] };
  const url = await fakePeer(t, state);
  const dir = temporary(t);
  const hub = await serve(t, new FleetRunner({ pc: 'a', dataDir: dir, projects: [], ui: { peers: [{ id: 'b', name: 'b', url, token: 'fixture' }] } }, { baseDir: dir }));
  const paused = async (query = '') => (await (await fetch(`${hub}/api/fleet/overview${query}`)).json()).nodes.find(n => n.id === 'b').status.paused;
  assert.equal(await paused(), false);

  // A reading asked for before the change is still on its way.
  let release;
  state.hold = new Promise(resolve => { release = resolve; });
  const asked = new Promise(resolve => { state.asked = resolve; });
  const older = paused('?fresh=1');
  await asked;
  state.asked = null;
  assert.equal((await fetch(`${hub}/api/node/b/api/control/pause`, { method: 'POST' })).status, 200);
  const next = paused();
  release();
  assert.equal(await next, true);
  await older;
});

test('a newer task list seen on another computer makes the main one read it once', async t => {
  const state = { tasks: [{ repo: 'o/r', id: 1, status: 'todo', planAt: 200, readAt: 200 }] };
  const url = await fakePeer(t, state);
  const dir = temporary(t);
  const runner = new FleetRunner({ pc: 'a', dataDir: dir, projects: [{ repo: 'o/r', roles: [] }], ui: { peers: [{ id: 'b', name: 'b', url, token: 'fixture' }] } }, { baseDir: dir });
  runner.tasksCache = [{ repo: 'o/r', id: 1, status: 'todo', planAt: 100, readAt: 100 }];
  const read = [];
  runner.evaluateRepo = async repo => { read.push(repo); };
  const hub = await serve(t, runner);
  const look = () => fetch(`${hub}/api/fleet/overview?fresh=1`).then(r => r.json());
  await look();
  await look();
  assert.deepEqual(read, ['o/r']);
  state.tasks[0].planAt = 300;
  await look();
  assert.deepEqual(read, ['o/r', 'o/r']);
});
