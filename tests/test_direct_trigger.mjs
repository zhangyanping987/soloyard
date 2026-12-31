import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitExec, readBranchTip } from '../worker/lib/git-engine.mjs';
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
