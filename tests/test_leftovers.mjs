// Programs left open in a working folder, and claims that could not be given back.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gitExec, prepareRoleWorkspace, readClaim, releaseClaim, tryClaim } from '../worker/lib/git-engine.mjs';
import { closePrograms, folderTooWide, isInside, parseWindowsList, programsAmong, programsIn, splitCommandLine } from '../worker/lib/leftovers.mjs';
import { pruneEmptyRecovery } from '../worker/lib/maintenance.mjs';
import { wrapSandbox } from '../worker/lib/platform.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const makeTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-left-'));
const sleeper = (cwd, extra = []) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...extra], { cwd, stdio: 'ignore', detached: true });
  child.unref();
  return child;
};
const alive = pid => { try { process.kill(pid, 0); return fs.existsSync(`/proc/${pid}`) ? !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) : true; } catch { return false; } };
const until = async check => { for (let i = 0; i < 200 && !(await check()); i += 1) await new Promise(r => setTimeout(r, 50)); };

test('a folder is matched by whole names, on Windows without regard to case or slashes', () => {
  const win = { win: true };
  assert.ok(isInside('C:\\w\\x-dev-1', 'c:/W/X-DEV-1/Builds/game.exe', win));
  assert.ok(!isInside('C:\\w\\x-dev-1', 'C:\\w\\x-dev-10\\game.exe', win));
  assert.ok(!isInside('/w/x-dev-1', '/w/X-dev-1/a', { win: false }));
  assert.ok(isInside('/w/x-dev-1/', '/w/x-dev-1', { win: false }));
  assert.ok(folderTooWide(os.homedir()));
  assert.ok(folderTooWide(path.parse(os.homedir()).root));
});

test('guard the home folder and its parents even with dot segments in HOME', () => {
  const base = path.resolve(os.tmpdir(), 'guard', 'users');
  const home = path.join(base, 'user');
  const alias = [path.dirname(base), 'other', '..', 'users', '.', 'user'].join(path.sep);
  assert.ok(folderTooWide(home, alias));
  assert.ok(folderTooWide(base, alias));
  assert.ok(!folderTooWide(home + '-other', alias));
  assert.ok(!folderTooWide(path.join(home, 'work'), alias));
});

test('a workspace link to home cannot select personal programs', async t => {
  const tmp = makeTmp();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const link = path.join(tmp, 'workspace');
  fs.symlinkSync(path.resolve(os.homedir()), link, process.platform === 'win32' ? 'junction' : 'dir');
  const listFn = async () => ({ list: [{ pid: 9000001, name: 'personal', cwd: fs.realpathSync(os.homedir()) }] });
  assert.deepEqual(await programsIn(link, { listFn }), []);
});

test('arguments that leave a workspace are not evidence of ownership', () => {
  for (const win of [false, true]) {
    const dir = win ? 'C:\\work\\role' : '/work/role';
    const args = [win ? '--file=C:\\work\\role\\..\\private' : '/work/role/../private'];
    assert.deepEqual(programsAmong([{ pid: 9000001, args }], [dir], { win }), []);
  }
});

test('the Windows listing: programs, arguments and what a run may close', () => {
  const dir = 'C:\\Users\\li\\.agent-fleet-data\\workspaces\\o_r-dev-1';
  const row = (ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, Started = '2026-12-31T09:41:00.0000000Z') => ({ ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, Started });
  const list = parseWindowsList(JSON.stringify([
    row(10, 1, 'explorer.exe', 'C:\\Windows\\explorer.exe', `explorer.exe "${dir}"`),
    row(100, 7, 'Game.exe', `${dir}\\Builds\\Windows\\Game.exe`, `"${dir}\\Builds\\Windows\\Game.exe"`),
    row(101, 7, 'python.exe', 'C:\\Python\\python.exe', `python.exe "${dir}\\tools\\cli_bridge\\bridge.py"`, '2026-12-31T09:42:00.0000000Z'),
    row(102, 7, 'notepad.exe', 'C:\\Windows\\notepad.exe', `notepad.exe ${dir}0\\a.txt`),
    row(103, 7, 'chat.exe', 'C:\\chat.exe', `chat.exe "please look at ${dir} for me"`),
    row(104, 10, 'notepad.exe', 'C:\\Windows\\notepad.exe', `notepad.exe --open="${dir}\\notes.txt"`),
    row(106, 10, 'Code.exe', 'C:\\VS\\Code.exe', 'Code.exe'),
    row(107, 106, 'node.exe', 'C:\\VS\\node.exe', `node.exe server.js --root="${dir}"`),
    row(105, 7, 'old.exe', `${dir}\\old.exe`, null, '2026-12-31T08:00:00.0000000Z'),
  ]));
  assert.deepEqual(splitCommandLine('a.exe --x="C:\\a b\\c" d'), ['a.exe', '--x=C:\\a b\\c', 'd']);
  // All that sit in the folder, for telling who holds it: never the desktop, a neighbour folder or a mere mention.
  assert.deepEqual(programsAmong(list, [dir], { win: true, self: 9999 }).map(p => p.pid), [100, 101, 104, 107, 105]);
  // What a run between 09:30 and 09:50 may close: not what was there before, nor what was opened from the desktop.
  const windows = [[Date.parse('2026-12-31T09:30:00Z'), Date.parse('2026-12-31T09:50:00Z')]];
  assert.deepEqual(programsAmong(list, [dir], { win: true, self: 9999, windows }).map(p => p.pid), [100, 101]);
  assert.deepEqual(programsAmong(list, [dir], { win: true, self: 100, windows }).map(p => p.pid), [101], 'never itself');
  assert.deepEqual(parseWindowsList('not json'), []);
});

test('only what began during the run is closed, for real', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTmp();
  const before = sleeper(tmp);
  try {
    await new Promise(r => setTimeout(r, 300));
    const from = Date.now();
    const during = sleeper(tmp);
    await new Promise(r => setTimeout(r, 300));
    const found = await programsIn(tmp, { windows: [[from - 50, Date.now()]] });
    assert.deepEqual(found.map(p => p.pid), [during.pid]);
    await closePrograms(found, { graceMs: 500 });
    assert.ok(!alive(during.pid));
    assert.ok(alive(before.pid));
  } finally {
    try { process.kill(before.pid, 'SIGKILL'); } catch { /* gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('empty set-aside folders are removed, ones with anything in them never', () => {
  const tmp = makeTmp();
  try {
    fs.mkdirSync(path.join(tmp, '.recovery-empty'));
    fs.mkdirSync(path.join(tmp, '.recovery-full', 'x'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'o_r-dev-1'));
    assert.equal(pruneEmptyRecovery(tmp), 0, 'a fresh one may be about to be filled');
    assert.equal(pruneEmptyRecovery(tmp, { now: Date.now() + 3_600_000 }), 1);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['.recovery-full', 'o_r-dev-1']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('set-aside work can be read from inside the isolation, not changed', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTmp();
  try {
    const out = wrapSandbox('x', [], { workdir: tmp, sandboxBackend: 'bwrap', findBinaryFn: () => '/usr/bin/bwrap', readOnlyDirs: [tmp] });
    assert.ok(out.args.join(' ').includes(`--ro-bind ${tmp} ${tmp}`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const plan = '# 计划\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | A | 计划 | 待做 |  |\n';
function makeProject(tmp) {
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  gitExec(seed, ['config', 'user.name', 't']);
  gitExec(seed, ['config', 'user.email', 't@local']);
  fs.writeFileSync(path.join(seed, 'plan.md'), plan);
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['commit', '-q', '-m', 'init']);
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  return bare;
}

async function makeRunner(tmp, url, code = "require('fs').writeFileSync('done.txt', 'x'); console.log('all done')") {
  const adapters = path.join(tmp, 'adapters');
  fs.mkdirSync(adapters);
  fs.writeFileSync(path.join(adapters, 'mock.json'), JSON.stringify({ name: 'mock', displayName: 'Mock', binaries: [process.execPath], args: ['-e', code, '{prompt}'] }));
  const runner = new FleetRunner({
    pc: 'pc-a', dataDir: path.join(tmp, 'data'), customAdaptersDir: adapters, minFreeDiskGb: 0.01, slots: { total: 3 },
    projects: [{ repo: 'org/app', ownMerging: true, url, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mock' }] }],
  }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
  await runner.refreshDoctor();
  return runner;
}

const settle = runner => until(() => !runner.activeRuns.size);

test('a held folder: no claiming again, the board says who holds it, one button, then it starts', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTmp();
  let holder;
  let ui;
  try {
    const runner = await makeRunner(tmp, makeProject(tmp));
    const dir = path.join(runner.workspacesDir, 'org_app-dev-1');
    fs.mkdirSync(dir, { recursive: true });
    holder = sleeper(dir);
    const programs = await programsIn(dir);
    assert.deepEqual(programs.map(p => p.pid), [holder.pid]);
    runner._onDispatchError('org/app', 1, 'run-1', Object.assign(new Error('x'), { code: 'WORKSPACE_IN_USE', programs, workspaceDir: dir }));

    const out = await runner.evaluateRepo('org/app');
    assert.deepEqual(out.decisions.map(d => d.reason), ['workspace_in_use']);
    const task = runner.getSnapshot().tasks.find(t => t.id === 1);
    assert.equal(task.status, 'todo');
    assert.equal(task.held.programs.length, 1);
    const alerts = runner.getRunnerAlerts().filter(a => a.task === 1);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].action, /占着，关掉才能开工/);

    // A process number from the page changes nothing: the list is made on this computer.
    const bystander = sleeper(tmp);
    ui = createUiServer({ runner });
    const { port } = await ui.listen(0, '127.0.0.1');
    const post = body => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/control/close-holders', method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        let text = '';
        res.on('data', d => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    assert.equal((await post({ repo: 'org/app', task: 99, pid: bystander.pid })).status, 409);
    assert.equal((await post({ pid: bystander.pid })).status, 400);
    const closed = await post({ repo: 'org/app', task: 1, pid: bystander.pid });
    assert.equal(closed.status, 200);
    assert.ok(!alive(holder.pid));
    assert.ok(alive(bystander.pid));
    process.kill(bystander.pid, 'SIGKILL');
    await until(() => fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').includes('run_end'));
    await settle(runner);
    assert.equal(runner._held.size, 0);
    assert.ok(gitExec(path.join(tmp, 'origin.git'), ['show', 'task/1-e1:done.txt']), 'it went on by itself');
  } finally {
    try { process.kill(holder?.pid, 'SIGKILL'); } catch { /* gone */ }
    await ui?.close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a run closes what it left open in its folder and records only the names', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTmp();
  let pid = 0;
  try {
    const code = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.unref();require('fs').writeFileSync('pid',String(c.pid));require('fs').writeFileSync('done.txt','x');console.log('all done')`;
    const runner = await makeRunner(tmp, makeProject(tmp), code);
    await runner.evaluateRepo('org/app');
    await settle(runner);
    pid = Number(fs.readFileSync(path.join(runner.workspacesDir, 'org_app-dev-1', 'pid'), 'utf8'));
    assert.ok(pid > 4);
    assert.ok(!alive(pid));
    const audit = fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').split('\n').filter(l => l.includes('leftovers_closed'));
    assert.equal(audit.length, 1);
    assert.ok(!audit[0].includes('setInterval'));
  } finally {
    if (pid > 4) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('work set aside is mentioned to the same task only, and survives a failed switch', async () => {
  const tmp = makeTmp();
  try {
    const bare = makeProject(tmp);
    const mirror = path.join(tmp, 'mirror.git');
    gitExec(tmp, ['clone', '-q', '--bare', bare, mirror]);
    const dir = path.join(tmp, 'ws', 'role');
    await prepareRoleWorkspace(mirror, dir, 'task/1-e1', { baseBranch: 'dev' });
    fs.writeFileSync(path.join(dir, 'draft'), 'half done');
    const next = await prepareRoleWorkspace(mirror, dir, 'task/1-e2', { baseBranch: 'dev' });
    assert.equal(next.previousBranch, 'task/1-e1');
    assert.equal(fs.readFileSync(path.join(next.recoveredPath, 'draft'), 'utf8'), 'half done');

    const runner = new FleetRunner({ pc: 'pc-a', dataDir: path.join(tmp, 'data'), projects: [] }, { baseDir: tmp });
    runner._rememberRecovered('org/app', 1, next.recoveredPath);
    assert.equal(runner._recoveredFor('org/app', 1), next.recoveredPath);
    assert.equal(runner._recoveredFor('org/app', 2), '');
    runner._forgetRecovered('org/app', 1);
    assert.equal(runner._recoveredFor('org/app', 1), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a claim that could not be given back offline goes back on a later look, someone else\'s stays', async () => {
  const tmp = makeTmp();
  try {
    const bare = makeProject(tmp);
    const runner = await makeRunner(tmp, bare);
    const project = runner.config.projects[0];
    const mirror = (await runner.inspectRepo(project)).mirrorPath;
    const take = () => tryClaim(mirror, 1, { role: 'dev-1', pc: 'pc-a', runId: `r-${Math.random()}`, leaseMinutes: 20 });

    const claim = await take();
    assert.ok(claim.acquired);
    const away = `${bare}.away`;
    fs.renameSync(bare, away); // the network goes down
    await runner._giveBack(project, 1, claim.sha, mirror);
    assert.equal(await runner._giveBackLater(project, mirror), false, 'still offline: the note stays');
    fs.renameSync(away, bare);

    // Noted on disk, so it is still known after a restart.
    const again = new FleetRunner(runner.config, { baseDir: tmp });
    assert.equal(await again._giveBackLater(project, mirror), true);
    assert.equal((await readClaim(mirror, 1)).exists, false);

    const old = await take();
    fs.renameSync(bare, away);
    await runner._giveBack(project, 1, old.sha, mirror);
    fs.renameSync(away, bare);
    await releaseClaim(mirror, 1, { expectedSha: old.sha });
    const theirs = await take();
    assert.equal(await runner._giveBackLater(project, mirror), true, 'the note is dropped');
    assert.equal((await readClaim(mirror, 1)).sha, theirs.sha, 'the newer claim is left alone');
    assert.equal(await runner._giveBackLater(project, mirror), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
