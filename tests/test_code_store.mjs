// Projects kept on the person's own computers instead of on GitHub.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as nap } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRelayServer } from '../relay/bell-relay.mjs';
import { parseStoreUrl, storeUrl, useStores } from '../worker/lib/code-link.mjs';
import { applyProjectUpsert, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { explainGitError, gitExec, gitExecAsync, tryClaim } from '../worker/lib/git-engine.mjs';
import { dispatchPlanTask } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ID = ['-c', 'user.name=T', '-c', 'user.email=t@local'];
const PLAN = '| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n';
const REPO = 'org/app';
const lfs = (() => { try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

async function fleet(t, { direct = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-store-'));
  const kids = [];
  const relay = await createRelayServer({ dbPath: ':memory:', webhookSecret: 's', statusToken: 'st', nodeTokens: { hub: 'HUB', box: 'BOX' }, forceFallback: true });
  const { port: relayPort } = await relay.listen(0, '127.0.0.1');
  t.after(async () => {
    useStores([]);
    await Promise.all(kids.map(k => new Promise(r => { if (k.exitCode !== null) return r(); k.once('exit', r); k.stdin.end(); })));
    await relay.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20 });
  });
  // "GitHub" is a folder.
  const hub = path.join(root, 'github', 'org', 'app.git');
  fs.mkdirSync(path.dirname(hub), { recursive: true });
  gitExec(root, ['init', '-q', '--bare', '-b', 'main', hub]);
  const gitconfig = path.join(root, 'gitconfig');
  fs.writeFileSync(gitconfig, `[url "file://${path.join(root, 'github').replaceAll('\\', '/').replace(/^(?=[A-Za-z]:)/, '/')}/"]\n\tinsteadOf = https://github.com/\n`);
  const work = path.join(root, 'work');
  gitExec(root, ['init', '-q', '-b', 'main', work]);
  fs.writeFileSync(path.join(work, 'plan.md'), PLAN);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a'.repeat(1000));
  gitExec(work, ['add', '.']);
  gitExec(work, [...ID, 'commit', '-qm', 'init']);
  gitExec(work, ['push', '-q', hub, 'main:main', 'main:dev']);
  gitExec(work, ['remote', 'add', 'origin', hub]);

  const start = async (pc, { token, peers = [] }) => {
    const dir = path.join(root, pc);
    const cfgPath = path.join(dir, 'worker.json');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(cfgPath)) {
      fs.writeFileSync(cfgPath, JSON.stringify({
        pc, dataDir: path.join(dir, 'data'), nodeRole: pc === 'hub' ? 'hub' : 'worker', ui: { port: 0, accessToken: `SECRET-${pc}`, peers },
        trigger: { mode: 'bell-sse', url: `http://127.0.0.1:${relayPort}/events`, ackUrl: `http://127.0.0.1:${relayPort}/ack`, token },
        projects: [{ repo: REPO, branch: 'dev', roles: [] }],
      }));
    }
    const kid = spawn(process.execPath, [path.join(HERE, 'store-node-fixture.mjs'), cfgPath, ...(direct ? ['direct'] : [])], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, HOME: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    kids.push(kid);
    let out = '';
    kid.stdout.on('data', d => { out += d; });
    const until = async (re, ms = 20_000) => { for (const end = Date.now() + ms; ;) { const m = re.exec(out); if (m) return m; if (Date.now() > end) throw new Error(`${pc}: no ${re} in\n${out}`); await nap(30); } };
    const port = Number((await until(/port (\d+)/))[1]);
    const call = async (method, sub, body, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${sub}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, text, data: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    return { pc, port, call, until, kid, clear: () => { out = ''; }, config: () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')) };
  };
  const box = await start('box', { token: 'BOX' });
  const main = await start('hub', { token: 'HUB', peers: [{ id: 'box', name: 'box', url: 'relay://box', token: 'SECRET-box' }] });
  const move = async to => {
    const begun = await main.call('POST', '/api/projects/store', { repo: REPO, to });
    assert.equal(begun.status, 200, begun.text);
    for (;;) {
      const { data } = await main.call('GET', `/api/projects/store?repo=${REPO}`);
      if (data.job?.done) return data;
      await nap(100);
    }
  };
  // This process works like the main computer: same address, same key.
  const asMain = () => useStores(main.config().stores, main.port);
  return { root, hub, work, box, main, move, asMain, kept: path.join(root, 'box', 'data', 'repos', 'org', 'app.git') };
}

for (const direct of [false, true]) {
  test(`a project moves to another computer and back (${direct ? 'local network' : 'through the cloud server'})`, { timeout: 120_000 }, async t => {
    const f = await fleet(t, { direct });
    const before = (await f.main.call('GET', `/api/projects/store?repo=${REPO}`)).data;
    assert.equal(before.now, 'github');
    assert.deepEqual(before.computers.map(c => [c.id, c.online]), [['local', true], ['box', true]]);

    // Left behind by a computer that broke down long ago: nothing to wait for.
    await tryClaim(f.work, 9, { role: 'dev-1', pc: 'gone', runId: 'old', now: Date.now() - 24 * 60 * 60_000 });
    const done = await f.move('box');
    assert.equal(done.job.error, undefined);
    assert.equal(done.now, 'computer');
    assert.equal(done.computers.find(c => c.here).id, 'box');
    const url = f.main.config().projects[0].url;
    assert.equal(parseStoreUrl(url).repo, REPO);
    assert.equal(f.box.config().projects[0].url, url);
    assert.equal(gitExec(f.kept, ['rev-parse', 'dev']), gitExec(f.hub, ['rev-parse', 'dev']));
    for (const n of [f.main, f.box]) assert.equal((await n.call('GET', '/api/status')).data.paused, false, 'work goes on afterwards');

    // No page gets to see a key.
    const { key } = f.box.config().stores[0];
    for (const [n, sub] of [[f.main, '/api/config'], [f.box, '/api/config'], [f.main, `/api/projects/store?repo=${REPO}`]]) assert.ok(!(await n.call('GET', sub)).text.includes(key));
    assert.equal((await f.main.call('POST', '/api/node/box/api/store/entry', {})).status, 403);
    assert.equal((await f.box.call('POST', '/api/store/entry', {})).status, 403);
    assert.equal((await f.main.call('GET', `/git/${parseStoreUrl(url).id}/${REPO}.git/info/refs?service=git-upload-pack`)).status, 401);

    // Work through it: a new task, a claim, a large push; the other computer hears of it.
    f.asMain();
    await f.main.until(/look org\/app/);
    f.main.clear();
    f.box.clear();
    const task = await dispatchPlanTask({ repo: REPO, url, branch: 'dev', title: 'first' });
    assert.equal(task.id, 1);
    await Promise.all([f.main.until(/look org\/app/), f.box.until(/look org\/app/)]);
    assert.match(gitExec(f.kept, ['show', 'dev:plan.md']), /first/);
    const copy = path.join(f.root, 'copy');
    await gitExecAsync(f.root, ['clone', '-q', '-b', 'dev', url, copy]);
    f.main.clear();
    assert.ok(await tryClaim(copy, 1, { role: 'dev-1', pc: 'hub', runId: 'r1' }));
    await f.main.until(/look org\/app/);
    assert.equal((await tryClaim(copy, 1, { role: 'dev-1', pc: 'box', runId: 'r2' })).acquired, false, 'only one gets it');
    fs.writeFileSync(path.join(copy, 'big.bin'), crypto.randomBytes(2_500_000));
    gitExec(copy, ['add', '.']);
    gitExec(copy, [...ID, 'commit', '-qm', 'big']);
    await gitExecAsync(copy, ['push', '-q', 'origin', 'HEAD:refs/heads/dev']);
    const again = path.join(f.root, 'again');
    await gitExecAsync(f.root, ['clone', '-q', '-b', 'dev', url, again]);
    assert.ok(fs.readFileSync(path.join(again, 'big.bin')).equals(fs.readFileSync(path.join(copy, 'big.bin'))));

    // Not while somebody is at work.
    const busy = await f.move('github');
    assert.match(busy.job.error, /#1 还在做/);
    assert.equal(busy.now, 'computer');
    await gitExecAsync(copy, ['push', '-q', 'origin', ':refs/claims/1']);

    const saved = await f.main.call('POST', '/api/projects/store', { repo: REPO, to: 'backup' });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(gitExec(f.hub, ['rev-parse', 'dev']), gitExec(f.kept, ['rev-parse', 'dev']));

    const back = await f.move('github');
    assert.equal(back.job.error, undefined);
    assert.equal(back.now, 'github');
    for (const n of [f.main, f.box]) assert.equal(n.config().projects[0].url, undefined);
    assert.ok(fs.existsSync(f.kept), 'the files stay');
    assert.equal((await f.move('box')).job.error, undefined, 'and it can come again');
  });
}

test('moving waits for every computer, and a backup never overwrites what others wrote', { timeout: 120_000 }, async t => {
  const f = await fleet(t);
  assert.equal((await f.move('box')).job.error, undefined);
  const url = f.main.config().projects[0].url;
  // Somebody still pushes to GitHub.
  fs.writeFileSync(path.join(f.work, 'b.txt'), 'b');
  gitExec(f.work, ['add', '.']);
  gitExec(f.work, [...ID, 'commit', '-qm', 'elsewhere']);
  gitExec(f.work, ['push', '-q', f.hub, 'main:dev']);
  const theirs = gitExec(f.hub, ['rev-parse', 'dev']);
  f.asMain();
  await dispatchPlanTask({ repo: REPO, url, branch: 'dev', title: 'x' });
  const refused = await f.main.call('POST', '/api/projects/store', { repo: REPO, to: 'backup' });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /没有盖掉它/);
  assert.equal(gitExec(f.hub, ['rev-parse', 'dev']), theirs);

  await new Promise(r => { f.box.kid.once('exit', r); f.box.kid.stdin.end(); });
  const err = await gitExecAsync(f.root, ['ls-remote', url]).then(() => null, e => e);
  assert.match(explainGitError(err, { repo: REPO }), /^连不上存代码的电脑 box/);
  const stuck = await f.move('github');
  assert.match(stuck.job.error, /所有电脑都连得上才能搬/);
});

test('large files travel with the project', { skip: !lfs && 'git-lfs is not installed', timeout: 120_000 }, async t => {
  const f = await fleet(t);
  assert.equal((await f.move('box')).job.error, undefined);
  const url = f.main.config().projects[0].url;
  f.asMain();
  const copy = path.join(f.root, 'copy');
  await gitExecAsync(f.root, ['clone', '-q', '-b', 'dev', url, copy]);
  gitExec(copy, ['lfs', 'install', '--local']);
  gitExec(copy, ['lfs', 'track', '*.png']);
  const picture = crypto.randomBytes(1_600_000);
  fs.writeFileSync(path.join(copy, 'a.png'), picture);
  gitExec(copy, ['add', '.']);
  gitExec(copy, [...ID, 'commit', '-qm', 'picture']);
  await gitExecAsync(copy, ['lfs', 'push', 'origin', 'dev']);
  await gitExecAsync(copy, ['push', '-q', '--no-verify', 'origin', 'dev']);
  const oid = crypto.createHash('sha256').update(picture).digest('hex');
  assert.ok(fs.readFileSync(path.join(f.kept, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid)).equals(picture));
  const other = path.join(f.root, 'other');
  await gitExecAsync(f.root, ['clone', '-q', '-b', 'dev', url, other], { env: { GIT_LFS_SKIP_SMUDGE: '1' } });
  gitExec(other, ['lfs', 'install', '--local']);
  await gitExecAsync(other, ['lfs', 'pull']);
  assert.ok(fs.readFileSync(path.join(other, 'a.png')).equals(picture));
});

test('a new project needs no GitHub at all', { timeout: 60_000 }, async t => {
  const f = await fleet(t);
  const make = (name, folder) => f.main.call('POST', '/api/store/new', { name, folder });
  assert.equal((await make('../x')).status, 400);
  assert.equal((await make('我的店')).status, 400);
  const made = await make('shop');
  assert.equal(made.data.repo, 'local/shop');
  assert.equal((await make('shop')).status, 400, 'never over an existing one');
  assert.equal((await f.main.call('POST', '/api/node/box/api/store/new', { name: 'shop' })).status, 403);

  const added = await f.main.call('POST', '/api/config/project', { repo: 'local/shop', branch: 'dev', roles: [], prepare: true });
  assert.equal(added.status, 200, added.text);
  const kept = path.join(f.root, 'hub', 'data', 'repos', 'local', 'shop.git');
  assert.match(gitExec(kept, ['show', 'dev:plan.md']), /\|/);
  const rules = JSON.parse(gitExec(kept, ['show', 'dev:.agent-fleet/policy.json']));
  assert.deepEqual([rules.mergeBy, rules.mergeComputer], ['computer', 'hub']);
  const shared = await f.main.call('POST', '/api/peers/sync-projects', { repo: 'local/shop' });
  assert.equal(shared.data.peersOk, 1, shared.text);
  assert.equal(f.box.config().projects.find(p => p.repo === 'local/shop').url, made.data.url);

  // What is in a folder already, without the things that do not belong there.
  const folder = path.join(f.root, 'mine');
  fs.mkdirSync(path.join(folder, 'node_modules', 'x'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'src'));
  for (const n of ['index.html', '.env', 'node_modules/x/i.js', 'src/a.js']) fs.writeFileSync(path.join(folder, n), n);
  assert.equal((await make('site', folder)).status, 200);
  assert.deepEqual(gitExec(path.join(f.root, 'hub', 'data', 'repos', 'local', 'site.git'), ['ls-tree', '-r', '--name-only', 'main']).trim().split('\n'), ['index.html', 'src/a.js']);
  assert.ok(!fs.existsSync(path.join(folder, '.git')), 'the folder is only read');
  assert.equal((await make('history', f.work)).status, 200);

  const zip = await fetch(`http://127.0.0.1:${f.main.port}/api/projects/download?repo=local/shop`);
  assert.equal(zip.status, 200);
  assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});

test('addresses and settings: only known places, no keys on a page', async t => {
  assert.equal(parseStoreUrl('fleet://ab/org/app.git').repo, 'org/app');
  for (const bad of ['fleet://ab/../app.git', 'fleet://ab/org/..git', 'https://github.com/org/app.git', 'fleet://ab/org/app', '', null]) assert.equal(parseStoreUrl(bad), null);
  const stores = [{ id: 'ab', key: 'k'.repeat(32), name: 'box' }];
  const cfg = { pc: 'hub', stores, projects: [] };
  applyProjectUpsert(cfg, { repo: 'org/app', roles: [], url: storeUrl('ab', 'org/app') });
  assert.equal(cfg.projects[0].url, 'fleet://ab/org/app.git');
  const shown = JSON.stringify(sanitizeWorkerConfig(cfg));
  assert.ok(!shown.includes('kkkk'));
  assert.match(shown, /"store":\{"name":"box"\}/);
  assert.throws(() => applyProjectUpsert(cfg, { repo: 'org/b', roles: [], url: storeUrl('zz', 'org/b') }), /还没连上它/);
  applyProjectUpsert(cfg, { repo: 'org/c', roles: [], url: 'https://evil.example/x.git' });
  assert.equal(cfg.projects.find(p => p.repo === 'org/c').url, undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-store-'));
  t.after(() => { useStores([]); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20 }); });
  const runner = new FleetRunner({ pc: 'hub', dataDir: root, stores, projects: [{ repo: 'org/app', url: 'fleet://ab/org/app.git', roles: [] }] }, { baseDir: root });
  runner._evalErrors.set('org/app', { message: '连不上存代码的电脑 box，它开着机、连着网就会自动恢复', since: Date.now() });
  const alert = runner.getSnapshot().alerts.find(a => a.code === 'store_offline');
  assert.match(alert.conclusion, /box/);

  // A notice whose look at the project fails is tried again, like one from the cloud server.
  runner.config.signalRetryDelaysMs = [1, 1];
  runner._started = true;
  let looks = 0;
  runner.evaluateRepo = async () => ({ decisions: [{ repo: 'org/app', ...(++looks < 3 ? { error: 'offline' } : { reason: 'nothing' }) }] });
  runner.mergeDesk.check = async () => {};
  await runner.codeStore.onChange('org/app');
  assert.equal(looks, 3);
});
