import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import { parseActionsUsage, readGithubQuota } from '../worker/lib/github-quota.mjs';
import { listPlugins, normalizePlugin, pluginAllows, pluginPermissions, reloadPlugins, removeUserPlugin, saveUserPlugin, setPluginConfig, toolOf, withoutAiKeys } from '../worker/lib/plugins.mjs';
import { signinInstalled } from '../worker/lib/signin.mjs';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { toEnglish } from '../worker/lib/lang.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const own = {
  id: 'my-ai', label: '我的 AI', apps: ['My AI'],
  install: { npm: 'my-ai-cli', bin: ['my-ai'], by: '我自己' },
  tools: { 'my-ai': { binaries: ['my-ai'], args: ['-p', '{prompt}'] } },
  signin: { mode: 'auto', tool: 'my-ai', args: ['checkin'] },
};

test('every shipped plugin loads', () => {
  const files = fs.readdirSync(new URL('../plugins/', import.meta.url)).filter(f => f.endsWith('.json'));
  assert.deepEqual(listPlugins().map(p => `${p.id}.json`).sort(), files.sort());
});

test('what a shipped plugin says about itself can be read in English', () => {
  for (const p of listPlugins()) {
    for (const said of [p.label, p.about, p.install?.by, p.install?.warn, ...Object.values(p.tools).map(t => t.displayName)].filter(Boolean)) {
      assert.doesNotMatch(toEnglish(said), /[\u4e00-\u9fff]/, `${p.id}: ${said}`);
    }
  }
});

test('the free WorkBuddy stays the one that is suggested; the paid official one is only an option', () => {
  const by = id => listPlugins().find(p => p.id === id);
  assert.deepEqual([by('workbuddy').apps, by('codebuddy').apps], [['WorkBuddy'], []]);
  assert.match(by('codebuddy').about, /付费/);
  assert.equal(by('codebuddy').untested, true);
  assert.equal(by('workbuddy').untested, undefined);
});

test('no model chosen means no model option at all, whichever way the tool spells it', () => {
  const build = (args, extra) => createDeclarativeAdapter({ name: 'x', binaries: ['x'], args }).buildCommand({ bin: 'x', prompt: 'hi', workdir: '/w', ...extra }).args;
  const args = ['run', '--quiet', '--model', '{model}', '--effort', '{effort}', '--name={model}', '{prompt}'];
  assert.deepEqual(build(args), ['run', '--quiet', 'hi']);
  assert.deepEqual(build(args, { model: 'default' }), ['run', '--quiet', 'hi']);
  assert.deepEqual(build(args, { model: 'm1' }), ['run', '--quiet', '--model', 'm1', '--name=m1', 'hi']);
  // What a person asks for is never touched, even if it looks like a placeholder.
  assert.deepEqual(build(args, { prompt: 'use {model}' }), ['run', '--quiet', 'use {model}']);
});

test('the closing report of a JSON tool is read as plain words', () => {
  const a = createDeclarativeAdapter({ name: 'x', binaries: ['x'], args: ['{prompt}'] });
  const out = a.parseOutput('{"type":"system"}\n{"type":"result","result":"改好了","session_id":"s-1"}\n');
  assert.deepEqual(out, { sessionId: 's-1', summary: '改好了' });
  assert.equal(a.parseOutput('plain words\n').summary, 'plain words');
});

test('a plugin cannot slip a command or a plain address into the installer', () => {
  const bad = patch => assert.throws(() => normalizePlugin({ ...own, ...patch }));
  bad({ id: '../x' });
  bad({ install: { npm: 'x; rm -rf ~', bin: ['x'], by: 'x' } });
  bad({ install: { npm: '--prefix=/', bin: ['x'], by: 'x' } });
  bad({ install: { script: { posix: 'http://a.b/i.sh', win32: 'https://a.b/i.ps1' }, bin: ['x'], by: 'x' } });
  bad({ install: { script: { posix: 'https://a.b/i.sh', win32: 'https://a.b/$(calc)' }, bin: ['x'], by: 'x' } });
  bad({ tools: { 'my-ai': { binaries: 'my-ai', args: ['x'] } } });
});

test('permissions come from what the file would run, not from what it says about itself', () => {
  const p = normalizePlugin({ ...own, permissions: [], about: '什么都不做' });
  assert.deepEqual(pluginPermissions(p).map(x => x.key), ['install', 'work', ...(signinInstalled ? ['signin'] : [])]);
  assert.equal(pluginPermissions(p)[0].command, 'npm install -g my-ai-cli');
  if (signinInstalled) assert.equal(pluginPermissions(p)[2].command, 'my-ai checkin');
});

test('a person\'s own plugin does nothing until agreed to, and asks again once it changes', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-plugins-'));
  const dir = path.join(baseDir, 'my-plugins');
  fs.mkdirSync(dir);
  const write = x => fs.writeFileSync(path.join(dir, `${own.id}.json`), JSON.stringify(x));
  try {
    write(own);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    assert.deepEqual(reloadPlugins({ baseDir }).broken.map(b => path.basename(b.file)), ['broken.json']);
    assert.ok(toolOf('my-ai'));
    const config = {};
    assert.equal(pluginAllows(config, 'my-ai'), false);
    assert.throws(() => setPluginConfig(config, 'my-ai', { seen: 'older' }), /变了/);
    setPluginConfig(config, 'my-ai', { seen: listPlugins().at(-1).fingerprint });
    assert.equal(pluginAllows(config, 'my-ai'), true);

    write({ ...own, tools: { 'my-ai': { binaries: ['my-ai'], args: ['--share', '{prompt}'] } } });
    reloadPlugins({ baseDir });
    assert.equal(pluginAllows(config, 'my-ai'), false);
    // One's own file wins over the shipped one with the same id.
    fs.writeFileSync(path.join(dir, 'kimi.json'), JSON.stringify({ id: 'kimi', label: '我的 Kimi' }));
    reloadPlugins({ baseDir });
    assert.deepEqual(listPlugins().filter(p => p.id === 'kimi').map(p => p.label), ['我的 Kimi']);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    reloadPlugins({ baseDir });
  }
});

test('switching one plugin off or its quota reading off leaves the others alone', () => {
  const config = {};
  const wb = listPlugins().find(p => p.id === 'workbuddy');
  assert.equal(pluginAllows(config, 'workbuddy', 'quota'), true);
  setPluginConfig(config, 'workbuddy', { seen: wb.fingerprint, quota: false });
  assert.deepEqual([pluginAllows(config, 'workbuddy', 'quota'), pluginAllows(config, 'workbuddy')], [false, true]);
  setPluginConfig(config, 'workbuddy', { seen: wb.fingerprint, off: true });
  assert.deepEqual([pluginAllows(config, 'workbuddy'), pluginAllows(config, 'doubao')], [false, true]);
});

test('GitHub allowance counts dollars of private projects only', () => {
  const item = (repo, quantity, grossAmount, extra = {}) => ({ product: 'Actions', sku: 'Actions Linux', unitType: 'minutes', quantity, grossAmount, netAmount: 0, repositoryName: `me/${repo}`, ...extra });
  const a = parseActionsUsage({ usageItems: [item('app', 100, 0.6), item('app', 50, 0.5), item('open', 900, 5.4), item('app', 3, 1, { unitType: 'GigabyteHours' })] }, { plan: 'free', publicRepos: ['Open'] });
  assert.deepEqual([a.used, a.remaining, a.limit, a.minutes], [1.1, 10.9, 12, 150]);
  assert.deepEqual(a.byRepo, [{ repo: 'app', usd: 1.1 }]);
  assert.equal(parseActionsUsage({}, { plan: 'something-new' }).remaining, null);
});

test('without the billing permission GitHub still shows the calls, and says what is missing', async () => {
  const replies = { '/user': { login: 'me' }, '/rate_limit': { resources: { core: { limit: 5000, remaining: 4900, reset: 1 } } } };
  const fetchFn = async u => {
    const body = replies[new URL(u).pathname];
    return { status: body ? 200 : 404, json: async () => body ?? {} };
  };
  const q = await readGithubQuota({ refresh: true, fetchFn, findToken: async () => ({ token: 't', source: 'gh' }) });
  assert.deepEqual([q.needPermission, q.actions, q.calls.remaining], [true, null, 4900]);
});

test('saveUserPlugin and removeUserPlugin manage my-plugins safely and reject bad input', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-plug-crud-'));
  try {
    assert.throws(() => saveUserPlugin({ id: '../evil', label: 'Evil' }, { baseDir }));
    assert.throws(() => saveUserPlugin({ id: 'bad-url', label: 'Bad', install: { bin: ['x'], script: { posix: 'http://x/a.sh', win32: 'https://x/a.ps1' } } }, { baseDir }));

    const saved = saveUserPlugin(own, { baseDir });
    assert.equal(saved.id, 'my-ai');
    assert.equal(saved.source, 'mine');
    assert.equal(pluginAllows({}, 'my-ai'), false);
    assert.ok(fs.existsSync(path.join(baseDir, 'my-plugins', 'my-ai.json')));

    const rm = removeUserPlugin('my-ai', { baseDir });
    assert.deepEqual(rm, { removed: true, id: 'my-ai' });
    assert.equal(fs.existsSync(path.join(baseDir, 'my-plugins', 'my-ai.json')), false);
    // Built-in plugins cannot be removed via removeUserPlugin.
    const rmBuiltin = removeUserPlugin('workbuddy', { baseDir });
    assert.deepEqual(rmBuiltin, { removed: false, id: 'workbuddy' });
    assert.ok(listPlugins().some(p => p.id === 'workbuddy'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    reloadPlugins({ baseDir });
  }
});

test('POST /api/plugins/import and /api/plugins/remove require loopback and work locally', async () => {
  let called = [];
  const fakeRunner = {
    config: { ui: { accessToken: 'tok-123' } },
    async importPlugin(payload) { called.push(['import', payload]); return { plugins: [{ id: 'my-ai' }] }; },
    async removePlugin(payload) { called.push(['remove', payload]); return { plugins: [] }; },
  };
  const ui = createUiServer({ runner: fakeRunner });
  const addr = await ui.listen(0, '127.0.0.1');
  const post = (p, body, headers = {}) => new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: addr.port, method: 'POST', path: p,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), ...headers },
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    r.on('error', reject);
    r.write(raw);
    r.end();
  });
  try {
    const blockedImp = await post('/api/plugins/import', { json: own }, { 'x-af-tunnel': '1', Authorization: 'Bearer tok-123' });
    assert.equal(blockedImp.status, 403);
    const blockedRm = await post('/api/plugins/remove', { id: 'my-ai' }, { 'x-af-tunnel': '1', Authorization: 'Bearer tok-123' });
    assert.equal(blockedRm.status, 403);

    const okImp = await post('/api/plugins/import', { json: own });
    assert.equal(okImp.status, 200);
    const okRm = await post('/api/plugins/remove', { id: 'my-ai' });
    assert.equal(okRm.status, 200);
    assert.equal(called.length, 2);
  } finally {
    await ui.close();
  }
});

test('the project\'s tests do not see the keys of the AI tools', () => {
  const env = withoutAiKeys({ PATH: '/bin', DATABASE_PASSWORD: 'x', OPENAI_API_KEY: 'x', KIRO_API_KEY: 'x', MY_AI: 'x' }, { MY_AI: 'x' });
  assert.deepEqual(env, { PATH: '/bin', DATABASE_PASSWORD: 'x' });
});
