import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildBatchReport, trackBatchCompletion, saveBatchReport, listBatchReports } from '../worker/lib/batch-report.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { handleTaskRoutes } from '../worker/ui/tasks-routes.mjs';
import { handleToolRoutes } from '../worker/ui/tools-routes.mjs';
import { mayApplyAlone } from '../worker/lib/advice.mjs';
import { importPlugin, removePlugin } from '../worker/cli-ops.mjs';
import { saveUserPlugin, removeUserPlugin, pluginAllows, setPluginConfig } from '../worker/lib/plugins.mjs';

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('completion survives a restart, excludes history and waits for blocked tasks, retries failed writes once', t => {
  const dir = temp(t), repo = 'org/project';
  const tasks = [{ repo, id: 1, status: 'done' }, { repo, id: 2, status: 'done' }, { repo, id: 3, status: 'todo', inPerson: true }];
  assert.equal(trackBatchCompletion(dir, repo, tasks), null);
  for (const status of ['todo', 'review', 'blocked']) {
    tasks[1].status = status;
    assert.equal(trackBatchCompletion(dir, repo, tasks), null);
  }
  tasks[1].status = 'done';
  assert.throws(() => trackBatchCompletion(dir, repo, tasks, () => { throw new Error('offline'); }));
  const report = trackBatchCompletion(dir, repo, tasks, () => [
    { repo, task: 2, verdict: 'accept', startedAt: '2026-01-02' },
    { repo, task: 2, verdict: 'redo', startedAt: '2026-01-01' },
    { repo, task: 1, verdict: 'redo' },
  ]);
  assert.deepEqual(report.tasks.map(r => r.id), [2]);
  assert.equal(report.firstPassRate, 0);
  assert.equal(report.reworkCount, 1);
  assert.equal(trackBatchCompletion(dir, repo, tasks), null);
  assert.equal(listBatchReports(dir).length, 1);
});

test('reports sort and prune by time across repositories, preserving unrelated JSON and simultaneous saves', t => {
  const dir = temp(t);
  const write = (repo, now) => saveBatchReport(dir, buildBatchReport({ repo, now }));
  write('z/early', 1);
  const file = path.join(dir, 'reports', 'custom.json');
  fs.writeFileSync(file, '{}');
  for (let i = 2; i <= 51; i++) write('a/late', i);
  write('a/late', 51);
  const reports = listBatchReports(dir, { limit: 100 });
  assert.equal(reports.length, 50);
  assert.equal(reports[0].generatedAt, reports[1].generatedAt);
  assert.notEqual(reports[0].id, reports[1].id);
  assert.equal(reports.some(r => r.repo === 'z/early'), false);
  assert.ok(fs.existsSync(file));
  const aggregate = buildBatchReport({ runs: [{ repo: 'a', task: 1, verdict: 'accept' }, { repo: 'b', task: 1, verdict: 'redo' }] });
  assert.equal(aggregate.firstPassRate, 50);
});

test('relay updates do not partially apply on failed validation or disk failure, unrelated settings round-trip', t => {
  const dir = temp(t);
  const configPath = path.join(dir, 'worker.json');
  const extras = { disabledClis: ['other'], hooks: {}, containerSandbox: { enabled: false }, signin: { enabled: false },
    modelProfiles: { codex: { defaultModel: 'sample' } }, reviewPolicy: { autoRework: false } };
  const original = { pc: 'test', projects: [], dataDir: dir, ...structuredClone(extras) };
  const runner = new FleetRunner(original, { configPath, baseDir: dir });
  assert.throws(() => runner.updateRelay({ runGuard: { idleMinutes: 7 }, reviewPolicy: { defaultMode: 'invalid' } }));
  assert.equal(original.runGuard, undefined);
  runner.updateRelay({ slotsTotal: 4 });
  const stored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  for (const [k, v] of Object.entries(extras)) assert.deepEqual(stored[k], v);
  runner.configPath = path.join(configPath, 'cannot-write.json');
  assert.throws(() => runner.updateRelay({ slotsTotal: 8 }));
  assert.equal(original.slots.total, 4);
});

test('hub defaults follow task, project, worker order and advice respects wait and rework limits', async () => {
  const repo = 'org/example';
  const config = { pc: 'local', projects: [{ repo, roles: [{ id: 'dev' }] }], reviewPolicy: { defaultMode: 'manual' } };
  async function add(reviewMode) {
    let response;
    await handleTaskRoutes({ method: 'POST', headers: {} }, {}, {}, '/api/tasks/add', {
      runner: { config }, readJsonBody: async () => ({ repo, title: 'title', dryRun: true, reviewMode }),
      dispatchTaskFn: async opts => ({ mode: opts.reviewMode }),
      sendJson: (_, status, body) => { response = { status, body }; },
    });
    assert.equal(response.status, 200);
    return response.body.mode;
  }
  assert.equal(await add(), 'manual');
  config.projects[0].reviewPolicy = { defaultMode: 'step' };
  assert.equal(await add(), 'step');
  assert.equal(await add('auto'), 'auto');
  assert.equal(mayApplyAlone({ sure: true, action: 'accept' }, { reviewStage: 'batch_wait' }), false);
  for (const action of ['redo', 'reassign']) assert.equal(mayApplyAlone({ sure: true, action }, { autoRework: false }), false);
});

test('plugin writes reject remote clients and shipped directory aliases, changed permissions require consent', async t => {
  for (const route of ['/api/plugins/import', '/api/plugins/remove']) {
    let status;
    await handleToolRoutes({ method: 'POST' }, {}, {}, route, { loopback: false, sendJson: (_, code) => { status = code; } });
    assert.equal(status, 403);
  }
  const baseDir = temp(t);
  const alias = path.join(baseDir, 'alias');
  fs.symlinkSync(fileURLToPath(new URL('../plugins', import.meta.url)), alias, 'junction');
  assert.throws(() => removeUserPlugin('test-only', { pluginsDir: alias }), /自带/);
  const plugin = { id: 'test-only', label: 'Test', tools: { sample: { args: ['one'], binaries: ['sample'] } } };
  const config = {};
  const saved = saveUserPlugin(plugin, { baseDir });
  assert.equal(pluginAllows(config, plugin.id), false);
  setPluginConfig(config, plugin.id, { seen: saved.fingerprint });
  assert.equal(pluginAllows(config, plugin.id), true);
  plugin.tools.sample.args = ['two'];
  saveUserPlugin(plugin, { baseDir });
  assert.equal(pluginAllows(config, plugin.id), false);
  const runner = { config, baseDir, _writeAudit() {}, getPlugins() {}, async refreshDoctor() {} };
  config.plugins.builtin = { off: true };
  await removePlugin(runner, { id: 'builtin' });
  assert.equal(config.plugins.builtin.off, true);
  await assert.rejects(importPlugin(runner, { url: 'http://example.invalid/file' }), /https/);
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = async () => ({ ok: true, body: (async function* () {
    yield Buffer.alloc(65536);
    yield Buffer.alloc(1);
    throw new Error('must stop reading');
  })() });
  await assert.rejects(importPlugin(runner, { url: 'https://example.invalid/file' }), /64KB/);
});

test('guide and console preserve language on navigation and back-forward cache restore', () => {
  const store = new Map();
  const page = search => {
    const events = {};
    const window = { addEventListener: (name, callback) => { events[name] = callback; } };
    vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/i18n.js', import.meta.url), 'utf8'), {
      window, location: { search }, URLSearchParams, localStorage: { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) },
    });
    return { lang: window.FleetI18n, events };
  };
  const consolePage = page('?lang=en');
  const guide = page('');
  assert.equal(guide.lang.getLang(), 'en');
  guide.lang.setLang('zh');
  consolePage.events.pageshow({ persisted: true });
  assert.equal(consolePage.lang.getLang(), 'zh');
});

test('scorecard attributes a fallback to the actual final model without duplicating a run', async t => {
  const { readRuns } = await import('../worker/lib/stats.mjs');
  const dir = temp(t);
  const log = [
    { event: 'run_start', runId: 'one', cli: 'a', model: 'first' },
    { event: 'model_fallback', runId: 'one', toModel: 'backup' },
    { event: 'review_start', runId: 'two', cli: 'b', model: 'judge' },
    { event: 'review_fallback', runId: 'two', toCli: 'c', model: 'second' },
  ];
  fs.writeFileSync(path.join(dir, 'audit.log'), log.map(e => JSON.stringify({ repo: 'org/repo', task: 1, ts: '2026-01-01T00:00:00Z', ...e })).join('\n') + '\n');
  assert.deepEqual(readRuns(dir).map(r => [r.cli, r.model]), [['a', 'backup'], ['c', 'second']]);
});
