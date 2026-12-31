// Finished work tested and merged on one of the user's own computers, without GitHub Actions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitExec, listActiveClaims, releaseClaim, tryClaim } from '../worker/lib/git-engine.mjs';
import { listFinishedWork, mergeFinishedWork } from '../worker/lib/local-merge.mjs';
import { MergeDesk, githubRunState } from '../worker/lib/merge-desk.mjs';
import { prepareProject } from '../worker/lib/project-ready.mjs';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { writeJsonAtomic } from '../worker/lib/state.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { nudgePeers } from '../worker/ui/peers-routes.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = ['-c', 'user.name=T', '-c', 'user.email=t@local'];
const PLAN = rows => `| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;
const TODO = PLAN([[1, 'A', '计划', '待做', '由 dev-1 做']]);
const ENV = {
  schemaVersion: 1, runId: 'run-new', task: 1, epoch: 1, status: 'done', role: 'dev-1', pc: 'a', cli: 'x', model: 'm', headline: '加好了',
  startedAt: '2026-12-30T00:00:00Z', finishedAt: '2026-12-30T00:01:00Z', summary: '加好了', localTestExitCode: null,
};
const MINUTE = 60_000;

async function delivered(t, { branch = 'dev', plan = TODO, envelope = {}, policy = {}, claimRun = 'run-new', leasedAt = Date.now(), files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20 }));
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  gitExec(root, ['init', '-q', '--bare', '-b', branch, bare]);
  gitExec(root, ['init', '-q', '-b', branch, work]);
  const put = all => { for (const [f, text] of Object.entries(all)) { fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); fs.writeFileSync(path.join(work, f), text); } };
  const commit = msg => { gitExec(work, ['add', '.']); gitExec(work, [...ID, 'commit', '-qm', msg]); return gitExec(work, ['rev-parse', 'HEAD']).trim(); };
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/policy.json'), 'utf8'));
  put({ 'a.txt': 'a', 'plan.md': plan, '.agent-fleet/policy.json': JSON.stringify({ ...base, targetBranch: branch, mergeBy: 'computer', mergeComputer: 'main-pc', ...policy }), ...files });
  commit('init');
  gitExec(work, ['remote', 'add', 'origin', bare]);
  gitExec(work, ['push', '-q', 'origin', branch]);
  const claim = await tryClaim(work, 1, { role: 'dev-1', pc: 'a', runId: claimRun, now: leasedAt });
  gitExec(work, ['checkout', '-q', '-B', 'task/1-e1']);
  put({ 'feature.txt': 'new' });
  writeJsonAtomic(path.join(work, '.worker-envelope.json'), { ...ENV, ...envelope });
  const sha = commit('work');
  gitExec(work, ['push', '-q', 'origin', 'task/1-e1']);
  const mergeOther = (all, name = 'other') => {
    gitExec(work, ['fetch', '-q', 'origin']);
    gitExec(work, ['checkout', '-q', '-B', name, `origin/${branch}`]);
    put(all);
    commit(name);
    gitExec(work, ['push', '-q', 'origin', `${name}:${branch}`]);
  };
  const giveAway = async () => {
    await releaseClaim(work, 1, { expectedSha: claim.sha });
    gitExec(bare, ['update-ref', '-d', 'refs/heads/task/1-e1']);
    await tryClaim(work, 1, { role: 'dev-1', pc: 'b', runId: 'run-other' });
    gitExec(work, ['push', '-q', 'origin', `${sha}:refs/heads/task/1-e1`]);
  };
  const mirror = path.join(root, 'mirror.git');
  gitExec(root, ['clone', '-q', '--bare', bare, mirror]);
  const show = file => { try { return gitExec(bare, ['show', `${branch}:${file}`]); } catch { return null; } };
  const at = name => { try { return gitExec(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).trim(); } catch { return ''; } };
  const holder = () => { try { return JSON.parse(gitExec(bare, ['log', '-1', '--format=%B', 'refs/claims/1'])).runId; } catch { return null; } };
  const ran = [];
  const merge = (runTests = async () => ({ code: 0 })) => mergeFinishedWork({
    mirror, url: bare, target: branch, branch: 'task/1-e1', sha, id: 77, workRoot: path.join(root, 'merging'),
    runTests: async x => { ran.push(fs.readdirSync(x.dir).sort()); return runTests(x); },
  });
  return { root, bare, work, mirror, sha, claim, show, at, holder, merge, mergeOther, giveAway, ran, branch };
}
const leftovers = r => [fs.readdirSync(path.join(r.root, 'merging')).filter(n => n !== 'no-hooks'), gitExec(r.mirror, ['for-each-ref', 'refs/fleet']).trim()];

test('local merge: tested together with what is there, merged, the row and the claim updated in one go', async t => {
  for (const branch of ['dev', 'main']) {
    const r = await delivered(t, { branch, policy: { testCommand: ['x'] } });
    r.mergeOther({ 'other.txt': 'x' });
    gitExec(r.work, ['push', '-q', 'origin', `${r.sha}:refs/heads/task/9-e1`]); // left over from long ago
    assert.deepEqual(await listFinishedWork(r.mirror, { url: r.bare }), [{ branch: 'task/1-e1', sha: r.sha }]);
    const out = await r.merge();
    assert.deepEqual([out.result, out.tests], ['merged', 'passed']);
    assert.ok(r.ran[0].includes('other.txt') && r.ran[0].includes('feature.txt'));
    assert.deepEqual([r.show('feature.txt'), r.show('other.txt'), r.show('.worker-envelope.json')], ['new', 'x', null]);
    assert.match(r.show('plan.md'), /\| 已做 \|/);
    assert.deepEqual([r.holder(), r.at('task/1-e1')], [null, '']);
    assert.deepEqual(leftovers(r), [[], '']);
  }
});

test('local merge: failing tests, a conflict and a broken rule block the task and keep the work', async t => {
  const failed = await delivered(t, { policy: { testCommand: ['x'] } });
  assert.equal((await failed.merge(async () => ({ code: 1 }))).result, 'blocked');
  assert.match(failed.show('plan.md'), /阻塞.*合并前重跑测试没通过/);
  assert.doesNotMatch(failed.show('plan.md'), /GitHub/);

  const clash = await delivered(t);
  clash.mergeOther({ 'feature.txt': 'theirs' });
  assert.equal((await clash.merge()).result, 'blocked');
  assert.match(clash.show('plan.md'), /阻塞.*冲突/);
  assert.equal(clash.show('feature.txt'), 'theirs');

  const rule = await delivered(t, { policy: { protectedPaths: ['feature.txt'] } });
  assert.equal((await rule.merge()).result, 'blocked');
  assert.match(rule.show('plan.md'), /阻塞.*不符合仓库规则/);
  for (const r of [failed, clash, rule]) assert.deepEqual([r.at('blocked/1-77'), r.at('task/1-e1'), r.holder()], [r.sha, '', null]);
});

test('local merge: work that no longer has the task never touches its row, before or after the tests', async t => {
  const early = await delivered(t);
  await early.giveAway();
  const during = await delivered(t, { policy: { testCommand: ['x'] } });
  assert.equal((await early.merge()).result, 'late');
  assert.equal((await during.merge(async () => { await during.giveAway(); return { code: 0 }; })).result, 'late');
  for (const r of [early, during]) {
    assert.deepEqual([r.show('feature.txt'), r.show('plan.md'), r.holder()], [null, TODO, 'run-other']);
    assert.deepEqual([r.at('late/1-77'), r.at('task/1-e1')], [r.sha, '']);
  }
});

test('local merge: others merging during the tests means testing once more, and GitHub being faster is no harm', async t => {
  const r = await delivered(t, { policy: { testCommand: ['x'] } });
  let n = 0;
  const out = await r.merge(async () => { if ((n += 1) === 1) r.mergeOther({ 'other.txt': 'x' }); return { code: 0 }; });
  assert.deepEqual([out.result, out.tests, n], ['merged', 'passed', 2]);
  assert.ok(!r.ran[0].includes('other.txt') && r.ran[1].includes('other.txt'));

  const twice = await delivered(t, { policy: { testCommand: ['x'] } });
  const both = await Promise.all([twice.merge(), new Promise(done => { setTimeout(done, 60); }).then(() => mergeFinishedWork({
    mirror: (gitExec(twice.root, ['clone', '-q', '--bare', twice.bare, 'second.git']), path.join(twice.root, 'second.git')),
    url: twice.bare, target: 'dev', branch: 'task/1-e1', sha: twice.sha, id: 78, workRoot: path.join(twice.root, 'merging2'), runTests: async () => ({ code: 0 }),
  }))]);
  assert.deepEqual(both.map(b => b.result).sort(), ['gone', 'merged']);
  assert.equal(gitExec(twice.bare, ['log', '--format=%s', 'dev']).split('\n').filter(l => /^Merge task/.test(l)).length, 1);
  assert.equal(gitExec(twice.bare, ['for-each-ref', 'refs/heads/late', 'refs/heads/blocked']).trim(), '');
});

test('local merge: a computer that cannot run the tests leaves the work waiting', async t => {
  const r = await delivered(t, { policy: { testCommand: ['x'] } });
  assert.deepEqual([(await r.merge(async () => ({ cannot: 'no x' }))).result, r.at('task/1-e1'), r.holder(), r.show('plan.md')], ['cannot_test', r.sha, 'run-new', TODO]);
  const signed = await delivered(t, { policy: { requireEnvelopeSignature: true } });
  assert.deepEqual([(await signed.merge()).result, signed.at('task/1-e1')], ['cannot_test', signed.sha]);
});

test('handed-in work is not done again while it waits to be merged', async t => {
  const r = await delivered(t, { leasedAt: Date.now() - 90 * MINUTE });
  const again = await tryClaim(r.work, 1, { role: 'dev-1', pc: 'b', runId: 'run-2' });
  assert.deepEqual([again.acquired, again.reason], [false, 'waiting_merge']);
  assert.deepEqual((await listActiveClaims(r.work)).length, 0);
  assert.deepEqual((await listActiveClaims(r.work, { withHandedIn: true })).map(c => [c.task, c.handedIn]), [[1, true]]);
  gitExec(r.bare, ['update-ref', '-d', 'refs/heads/task/1-e1']);
  assert.equal((await tryClaim(r.work, 1, { role: 'dev-1', pc: 'b', runId: 'run-2' })).acquired, true);
});

function desk(r, { pc = 'main-pc', nodeRole = 'hub', state = 'not_started', project = {}, ...config } = {}) {
  const clock = { at: Date.now() };
  const events = [];
  const runner = {
    config: { pc, nodeRole, projects: [{ repo: 'me/shop', branch: r.branch, ...project }], useBwrap: false, ...config },
    dataDir: path.join(r.root, 'data'), mirrorsDir: path.join(r.root, 'mirrors'),
    _repoUrl: () => r.bare, waitsForUnlock: () => false, _writeAudit: e => events.push(e), evaluateRepo: async () => {},
  };
  gitExec(r.root, ['init', '-q', '--bare', path.join(runner.mirrorsDir, 'me_shop.git')]);
  const mirror = path.join(runner.mirrorsDir, 'me_shop.git');
  gitExec(mirror, ['remote', 'add', 'origin', r.bare]);
  gitExec(mirror, ['fetch', '-q', 'origin', `+refs/heads/${r.branch}:refs/remotes/origin/${r.branch}`]);
  const asked = [];
  const d = new MergeDesk(runner, { now: () => clock.at, runState: async x => { asked.push(x.sha); return typeof state === 'function' ? state() : state; } });
  return { d, clock, events, asked, runner };
}

test('merge desk: only the chosen computer merges, with the real tests', async t => {
  const r = await delivered(t, { policy: { testCommand: ['node', '-e', "require('fs').accessSync('feature.txt'); if (process.env.OPENAI_API_KEY) process.exit(3)"] } });
  const other = desk(r, { pc: 'laptop', nodeRole: 'worker' });
  await other.d.check();
  assert.equal(r.at('task/1-e1'), r.sha);
  process.env.OPENAI_API_KEY = 'x';
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  const main = desk({ ...r, root: fs.mkdtempSync(path.join(r.root, 'm-')) });
  await main.d.check();
  assert.equal(r.show('feature.txt'), 'new');
  assert.deepEqual(main.events.map(e => [e.event, e.result, e.by]), [['local_merge', 'merged', 'merge']]);
  assert.deepEqual(main.d.alerts(), []);
});

test('merge desk: rules changed during the tests are followed, and another computer named meanwhile takes over', async t => {
  const pass = [process.execPath, '-e', ''];
  const fail = [process.execPath, '-e', 'process.exit(1)'];
  const change = (r, extra) => r.mergeOther({ '.agent-fleet/policy.json': JSON.stringify({ ...JSON.parse(r.show('.agent-fleet/policy.json')), ...extra }) });
  const during = (d, act) => { const run = d._runTests.bind(d); let n = 0; d._runTests = async x => { const out = await run(x); if ((n += 1) === 1) act(); return out; }; };

  const tests = await delivered(t, { policy: { testCommand: pass, requireTests: true } });
  const one = desk(tests);
  during(one.d, () => change(tests, { testCommand: fail }));
  await one.d.check();
  assert.deepEqual([tests.show('feature.txt'), tests.show('plan.md'), tests.holder(), tests.at('task/1-e1')], [null, TODO, 'run-new', tests.sha], 'nothing written by the old rules');
  await one.d.check(); // without waiting for the usual pause
  assert.deepEqual([tests.show('feature.txt'), tests.holder()], [null, null]);
  assert.match(tests.show('plan.md'), /阻塞.*重跑测试没通过/);

  const moved = await delivered(t, { policy: { testCommand: pass } });
  const old = desk(moved);
  during(old.d, () => change(moved, { mergeComputer: 'other-pc' }));
  await old.d.check();
  await old.d.check();
  assert.deepEqual([moved.show('feature.txt'), moved.at('task/1-e1')], [null, moved.sha]);
  const next = desk({ ...moved, root: fs.mkdtempSync(path.join(moved.root, 'n-')) }, { pc: 'other-pc' });
  await next.d.check();
  assert.equal(moved.show('feature.txt'), 'new');
  assert.deepEqual([old.events.map(e => e.result), next.events.map(e => e.result)], [['again'], ['merged']]);
});

test('merge desk: missing programs are said out loud and tried again later', async t => {
  const r = await delivered(t, { policy: { testCommand: ['no-such-program-af'] } });
  const { d, clock } = desk(r);
  await d.check();
  assert.deepEqual(d.alerts().map(a => [a.code, a.task]), [['merge_cannot_test', 1]]);
  assert.equal(r.at('task/1-e1'), r.sha);
  clock.at += 11 * MINUTE;
  await d.check();
  assert.equal(r.at('task/1-e1'), r.sha);
});

test('merge desk: steps in for GitHub only when GitHub does not start', async t => {
  const github = { policy: { mergeBy: 'github', mergeComputer: undefined }, files: { '.github/workflows/merge-task.yml': "on: { push: { branches: ['task/**'] } }\n" } };
  const r = await delivered(t, github);
  let state = 'running';
  const { d, clock, asked } = desk(r, { state: () => state });
  const later = async ms => { clock.at += ms; await d.check(); };
  await d.check();
  assert.equal(asked.length, 0, 'GitHub gets time first');
  await later(3 * MINUTE);
  state = 'ended';
  await later(3 * MINUTE);
  state = 'none';
  await later(3 * MINUTE);
  assert.deepEqual([asked.length, r.at('task/1-e1')], [3, r.sha]);
  state = 'not_started';
  await later(3 * MINUTE);
  assert.equal(r.show('feature.txt'), 'new');
  assert.deepEqual(d.alerts().map(a => a.code), ['github_not_running']);

  const worker = desk(await delivered(t, github), { nodeRole: 'worker', pc: 'x' });
  await worker.d.check();
  assert.equal(worker.d.waiting.size, 0);
  // A project that merges in its own way is never touched.
  const own = desk(await delivered(t, github), { project: { ownMerging: true } });
  await own.d.check();
  assert.equal(own.d.waiting.size, 0);
});

test('merge desk: work that nobody merges is reported by the main computer', async t => {
  const r = await delivered(t, { policy: { mergeComputer: 'old-pc' } });
  const { d, clock } = desk(r);
  await d.check();
  assert.deepEqual(d.alerts(), []);
  clock.at += 31 * MINUTE;
  await d.check();
  assert.deepEqual([d.alerts().map(a => a.code), r.at('task/1-e1')], [['merge_waiting'], r.sha]);
});

test('GitHub without minutes left is told apart from tests that failed', async () => {
  const ask = (run, jobs = []) => githubRunState({
    repo: 'me/shop', sha: 'a', findToken: async () => ({ token: 't' }),
    fetchFn: async url => ({ status: 200, json: async () => (/jobs$/.test(url) ? { jobs } : { workflow_runs: run ? [{ id: 1, path: '.github/workflows/merge-task.yml', ...run }] : [] }) }),
  });
  const failed = { status: 'completed', conclusion: 'failure' };
  assert.equal(await ask(null), 'none');
  assert.equal(await ask({ status: 'queued' }), 'running');
  assert.equal(await ask(failed, [{ conclusion: 'failure', steps: [] }, { conclusion: 'skipped', steps: [] }]), 'not_started');
  assert.equal(await ask(failed, [{ conclusion: 'failure', steps: [{ name: 'x' }] }]), 'ended');
  assert.equal(await githubRunState({ repo: 'a/b', sha: 'a', findToken: async () => null }), 'unknown');
});

test('preparing a project: the computer is the free default, GitHub can be chosen, and switching leaves nothing behind', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-choose-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'shop.git');
  gitExec(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  const prepare = opts => prepareProject({ repo: 'me/shop', url: bare, computer: 'main-pc', ...opts });
  const has = file => { try { gitExec(bare, ['cat-file', '-e', `dev:${file}`]); return true; } catch { return false; } };
  const policy = () => { const p = JSON.parse(gitExec(bare, ['show', 'dev:.agent-fleet/policy.json'])); return [p.mergeBy, p.mergeComputer]; };
  const flow = '.github/workflows/merge-task.yml';
  const first = await prepare();
  assert.deepEqual([first.mergeBy, first.mergeComputer, policy(), has(flow)], ['computer', 'main-pc', ['computer', 'main-pc'], false]);
  assert.deepEqual((await prepare({ computer: 'another' })).files, [], 'looking again changes nothing');
  await prepare({ mergeBy: 'github' });
  assert.deepEqual([policy(), has(flow)], [['github', 'main-pc'], true]);
  assert.deepEqual((await prepare()).files, []);
  await prepare({ mergeBy: 'computer', computer: 'another' });
  assert.deepEqual([policy(), has(flow), has('.github/scripts/merge-gate.mjs')], [['computer', 'another'], false, false]);
});

test('the main computer tells the others on the same network as soon as the project changes', async t => {
  const f = await delivered(t);
  const project = { repo: 'org/lan', ownMerging: true, url: f.bare, branch: 'dev', roles: [] };
  const runner = new FleetRunner({ schemaVersion: 1, pc: 'main-pc', dataDir: path.join(f.root, 'data'), slots: { total: 1 }, projects: [project] }, { baseDir: f.root, configPath: path.join(f.root, 'worker.json') });
  const told = [];
  runner.nudgePeersFn = repo => told.push(repo);
  await runner.inspectRepo(project);
  await runner.inspectRepo(project);
  assert.deepEqual(told, [], 'nothing changed since the first look');
  f.mergeOther({ 'b.txt': 'b' });
  await runner.inspectRepo(project);
  await runner.inspectRepo(project);
  assert.deepEqual(told, ['org/lan'], 'once per change');
});

test('only computers reached directly are told, the cloud server rings its own bell', async t => {
  const asked = [];
  const peer = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/node-snapshot') ? { status: { pc: 'work-pc' }, config: { projects: [{ repo: 'org/lan', branch: 'dev' }] } } : { ok: true }));
  });
  await new Promise(r => peer.listen(0, '127.0.0.1', r));
  t.after(() => peer.close());
  const near = { id: 'near', name: 'near', url: `http://127.0.0.1:${peer.address().port}`, token: 'x' };
  const far = { id: 'far', name: 'far', url: 'relay://far', token: 'x' };
  const runner = { config: { pc: 'main-pc', projects: [], ui: { peers: [near, far] } }, getPeerWithSecret: id => [near, far].find(p => p.id === id) };
  await nudgePeers(runner, 'org/lan', { direct: true });
  assert.equal(asked.filter(a => a === 'POST /api/control/resync').length, 1);
  asked.length = 0;
  await nudgePeers(runner, 'org/other', { direct: true });
  assert.equal(asked.includes('POST /api/control/resync'), false, 'it does not work on that project');
});

test('the picked setup is saved, shown again, and decides who merges new projects', () => {
  const config = { pc: 'main-pc', projects: [] };
  applyRelayUpdate(config, { nodeRole: 'hub', setup: { link: 'lan', merge: 'github' } });
  assert.deepEqual(sanitizeWorkerConfig(config).setup, { link: 'lan', merge: 'github' });
  assert.throws(() => applyRelayUpdate(config, { setup: { link: 'moon', merge: 'github' } }), /没有这种搭配/);
  assert.deepEqual(config.setup, { link: 'lan', merge: 'github' });
  assert.equal('setup' in sanitizeWorkerConfig({ pc: 'a', projects: [] }), false);
});
