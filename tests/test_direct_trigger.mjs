import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitExec, readBranchTip } from '../worker/lib/git-engine.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { BranchPollTrigger } from '../worker/triggers/direct.mjs';

test('without a relay server a new commit is noticed with plain Git, and a failed check is repeated', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-poll-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'shop.git');
  const work = path.join(root, 'w');
  gitExec(root, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(root, ['clone', '-q', bare, work]);
  const commit = name => {
    fs.writeFileSync(path.join(work, name), 'x');
    gitExec(work, ['add', '-A']);
    gitExec(work, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', name]);
    gitExec(work, ['push', '-q', 'origin', 'HEAD:dev']);
  };
  commit('a');

  let projects = [];
  let broken = false;
  const seen = [];
  let patrols = 0;
  const trigger = new BranchPollTrigger({
    projects: () => projects, fullCheckMs: 60_000,
    readTip: p => readBranchTip({ url: p.url, branch: p.branch }),
    onChange: async ({ repo }) => { seen.push(repo); if (broken) throw new Error('offline'); },
    onResync: async () => { patrols += 1; },
  });
  await trigger.tick();
  assert.deepEqual(seen, []);
  projects = [{ repo: 'me/shop', url: bare, branch: 'dev' }]; // added while running
  await trigger.tick();
  await trigger.tick();
  assert.equal(seen.length, 1);
  commit('b');
  broken = true;
  await trigger.tick();
  broken = false;
  await trigger.tick();
  await trigger.tick();
  assert.equal(seen.length, 3);
  assert.equal(patrols, 0);
  trigger.lastFull -= 61_000;
  await trigger.tick();
  assert.equal(patrols, 1);
});

test('with a cloud server, the main computer still looks at projects the server never hears about', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lookout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'shop.git');
  const work = path.join(root, 'w');
  gitExec(root, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(root, ['clone', '-q', bare, work]);
  const commit = name => gitExec(work, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', name]);
  commit('a');
  gitExec(work, ['push', '-q', 'origin', 'HEAD:dev']);

  const config = {
    pc: 'main', dataDir: path.join(root, 'data'), nodeRole: 'hub', trigger: { mode: 'bell-sse', url: 'http://127.0.0.1:9/events' },
    projects: [{ repo: 'me/shop', url: bare, branch: 'dev', roles: [] }],
  };
  const runner = new FleetRunner(config, { baseDir: root });
  const told = [];
  const looked = [];
  runner.nudgePeersFn = (repo, { direct }) => told.push([repo, direct]);
  runner.evaluateRepo = async repo => { looked.push(repo); return { decisions: [] }; };
  runner._startLookout();
  t.after(() => runner.lookout?.stop());
  const look = async () => { while (runner.lookout.ticking) await new Promise(r => setTimeout(r, 10)); await runner.lookout.tick(); };
  await look();
  await look();
  assert.deepEqual([told, looked], [[], []], 'nothing new');

  gitExec(work, ['push', '-q', 'origin', 'HEAD:refs/claims/7']);
  await look();
  assert.deepEqual([told, looked], [[], ['me/shop']], 'somebody took a task: the board shows it');

  commit('b');
  gitExec(work, ['push', '-q', 'origin', 'HEAD:dev']);
  await look();
  assert.deepEqual([told, looked.length], [[['me/shop', false]], 2], 'new commits are passed on to the other computers');

  runner._belled.add('me/shop');
  assert.deepEqual(runner.lookout.projects(), [], 'the server tells about this one');
  runner.config.nodeRole = 'worker';
  runner._startLookout();
  assert.equal(runner.lookout, null);
});
