import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyProjectUpsert } from '../worker/lib/config-store.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { setupWorkspace } from '../worker/lib/project-setup.mjs';
import { buildRolePrompt } from '../worker/lib/roles.mjs';
import { parseDiff, taskChanges } from '../worker/lib/task-changes.mjs';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-chg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the console shows what a task changed: the newest round, or refused work that never got in', async t => {
  const root = sandbox(t);
  const [bare, work, mirror] = ['a.git', 'work', 'mirror.git'].map(d => path.join(root, d));
  for (const d of [bare, work, mirror]) fs.mkdirSync(d);
  gitExec(bare, ['init', '-q', '--bare']);
  gitExec(work, ['init', '-q']);
  gitExec(work, ['symbolic-ref', 'HEAD', 'refs/heads/dev']);
  gitExec(work, ['config', 'user.name', 't']);
  gitExec(work, ['config', 'user.email', 't@example.com']);
  gitExec(work, ['config', 'core.autocrlf', 'false']);
  const commit = (files, msg) => {
    for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(work, f), body);
    gitExec(work, ['add', '-A']);
    gitExec(work, ['commit', '-q', '-m', msg]);
  };
  commit({ 'a.txt': '1\n2\n3\n', 'plan.md': 'x\n' }, 'first');
  commit({ 'a.txt': '1\ntwo\n3\n', 'plan.md': 'y\n' }, 'task(7): change');
  commit({ 'b.txt': 'other\n' }, 'task(70): another, see task(7):');
  commit({ '中文.md': '你好\n', '.worker-envelope.json': '{}' }, 'task(7): change again');
  gitExec(work, ['push', '-q', bare, 'dev']);
  commit({ 'c.txt': 'refused\n' }, 'task(8): not good');
  gitExec(work, ['push', '-q', bare, 'dev:refs/heads/blocked/8-2']);
  // Merged once, then a second round that was refused: the second is the one people ask about.
  const at = (file, msg, date) => {
    fs.writeFileSync(path.join(work, file), file);
    gitExec(work, ['add', '-A']);
    gitExec(work, ['commit', '-q', '-m', msg], { env: { GIT_COMMITTER_DATE: date } });
  };
  gitExec(work, ['checkout', '-q', '-B', 'dev2', 'dev~1']);
  at('r1.txt', 'task(5): one', '2031-01-01T00:00:00Z');
  gitExec(work, ['push', '-q', bare, 'dev2:dev']);
  at('r2.txt', 'task(5): two', '2031-01-02T00:00:00Z');
  gitExec(work, ['push', '-q', bare, 'dev2:refs/heads/blocked/5-9']);
  gitExec(mirror, ['init', '-q', '--bare']);
  gitExec(mirror, ['remote', 'add', 'origin', bare]);
  gitExec(mirror, ['fetch', '-q', 'origin', '+refs/heads/dev:refs/remotes/origin/dev']);

  const seven = await taskChanges(mirror, { id: 7 });
  assert.deepEqual([seven.merged, seven.rounds, seven.files.map(f => f.path)], [true, 2, ['中文.md']]);
  const five = await taskChanges(mirror, { id: 5 });
  assert.deepEqual([five.merged, five.files.map(f => f.path)], [false, ['r2.txt']]);
  const eight = await taskChanges(mirror, { id: 8 });
  assert.deepEqual([eight.merged, eight.files.map(f => [f.path, f.kind])], [false, [['c.txt', 'added']]]);
  assert.deepEqual((await taskChanges(mirror, { id: 9 })).files, []);

  // The AI committed by itself, and only our own file is left for the commit that carries the task's number.
  gitExec(work, ['checkout', '-q', '-B', 'task11', 'dev2~1']);
  commit({ 'index.html': 'shop\n' }, 'feat: shop page');
  commit({ '.worker-envelope.json': '{"task":11}' }, 'task(11): done [run:r7]');
  gitExec(work, ['checkout', '-q', '-B', 'dev3', 'dev2~1']);
  commit({ 'other.txt': 'meanwhile\n' }, 'something else');
  gitExec(work, ['merge', '-q', '--no-ff', 'task11', '-m', 'Merge task/11-e1 (task #11) [auto-merge]']);
  gitExec(work, ['push', '-q', bare, 'dev3:dev']);
  gitExec(mirror, ['fetch', '-q', 'origin', '+refs/heads/dev:refs/remotes/origin/dev']);
  const eleven = await taskChanges(mirror, { id: 11 });
  assert.deepEqual([eleven.merged, eleven.rounds, eleven.files.map(f => f.path)], [true, 1, ['index.html']]);
  assert.deepEqual((await taskChanges(mirror, { id: 1 })).files, []);
});

test('lines keep their number in the new file, and look-alike lines are not taken for headers', () => {
  const [a, b, c] = parseDiff([
    'diff --git a/x.sql b/x.sql', '--- a/x.sql', '+++ b/x.sql', '@@ -3,3 +3,3 @@ f', ' keep', '--- gone', '+++ here', ' end',
    'diff --git a/p.png b/p.png', 'new file mode 100644', 'Binary files /dev/null and b/p.png differ',
    'diff --git a/old.js b/new.js', 'similarity index 100%', 'rename from old.js', 'rename to new.js',
  ].join('\n'));
  assert.deepEqual(a.lines.slice(1), [{ t: ' ', n: 3, s: 'keep' }, { t: '-', n: 4, s: '-- gone' }, { t: '+', n: 4, s: '++ here' }, { t: ' ', n: 5, s: 'end' }]);
  assert.deepEqual([a.added, a.removed, b.kind, b.binary, c.kind, c.path], [1, 1, 'added', true, 'renamed', 'new.js']);
});

test('the setup command runs once until the dependencies change, and again after a failure', async t => {
  const root = sandbox(t);
  fs.writeFileSync(path.join(root, 'package-lock.json'), '1');
  let runs = 0;
  let code = 1;
  const go = () => setupWorkspace({ dataDir: root, workspaceDir: root, command: ['npm', 'ci'], run: async () => { runs += 1; return { code, stdout: 'out', stderr: 'why' }; } });
  assert.match((await go()).tail, /why/);
  code = 0;
  assert.equal((await go()).ok, true);
  assert.equal((await go()).ran, false);
  fs.writeFileSync(path.join(root, 'package-lock.json'), '2');
  assert.equal((await go()).ran, true);
  assert.equal(runs, 3);
  assert.equal((await setupWorkspace({ dataDir: root, workspaceDir: root, command: [], run: go })).ran, false);
  assert.match(buildRolePrompt({ role: { id: 'dev-1' }, project: { repo: 'a/b' }, task: { id: 1, title: 'x' }, setupFailed: 'npm ci\nwhy' }), /准备命令没跑成.*npm ci/);
});

test('GitHub Issues cannot be picked as a task list: nothing marks them as done', () => {
  const issues = { repo: 'a/b', taskSource: 'github-issues', roles: [] };
  assert.throws(() => applyProjectUpsert({ projects: [] }, issues), /plan\.md/);
  const config = { projects: [{ repo: 'a/b', taskSource: 'github-issues', roles: [] }] };
  applyProjectUpsert(config, issues);
  assert.equal(config.projects[0].taskSource, 'markdown-plan', 'saving an old one moves it over');
});

test('what the setup command installs stays out of the commits, and is installed again when it is gone', async t => {
  const root = sandbox(t);
  const work = path.join(root, 'w');
  fs.mkdirSync(work);
  gitExec(work, ['init', '-q']);
  fs.writeFileSync(path.join(work, 'package.json'), '{}');
  let runs = 0;
  const go = () => setupWorkspace({
    dataDir: root, workspaceDir: work, command: ['npm', 'install'],
    run: async () => {
      runs += 1;
      fs.mkdirSync(path.join(work, 'node_modules', 'x'), { recursive: true });
      fs.writeFileSync(path.join(work, 'node_modules', 'x', 'i.js'), '1');
      fs.writeFileSync(path.join(work, 'package-lock.json'), '{}');
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await go();
  gitExec(work, ['add', '-A']);
  assert.deepEqual(gitExec(work, ['diff', '--cached', '--name-only']).trim().split('\n'), ['package-lock.json', 'package.json']);
  assert.equal((await go()).ran, false);
  fs.rmSync(path.join(work, 'node_modules'), { recursive: true });
  assert.equal((await go()).ran, true);
  assert.equal((await go()).ran, false);
  assert.equal(runs, 2);
});

test('the setup command is kept, shown and removed with the project', () => {
  const config = { projects: [] };
  applyProjectUpsert(config, { repo: 'a/b', setupCommand: 'pip install -r "my list.txt"' });
  assert.deepEqual(config.projects[0].setupCommand, ['pip', 'install', '-r', 'my list.txt']);
  applyProjectUpsert(config, { repo: 'a/b' });
  assert.equal(config.projects[0].setupCommand.length, 4);
  applyProjectUpsert(config, { repo: 'a/b', setupCommand: '' });
  assert.equal(config.projects[0].setupCommand, undefined);
});
