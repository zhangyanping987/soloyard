import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { createGithubRepo } from '../worker/lib/github-auth.mjs';
import { buildGoalPrompt, readGoalPlan, workRoles } from '../worker/lib/goal-plan.mjs';
import { hasMergeWorkflow, prepareProject } from '../worker/lib/project-ready.mjs';
import { listRolePresets } from '../worker/lib/roles.mjs';
import { applyTeamTemplate, listTeamTemplates } from '../worker/lib/team-templates.mjs';

function bareRepo(t, files = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'shop.git');
  fs.mkdirSync(bare);
  gitExec(bare, ['init', '-q', '--bare']);
  gitExec(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  if (files) {
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    gitExec(work, ['init', '-q']);
    gitExec(work, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    gitExec(work, ['config', 'user.name', 't']);
    gitExec(work, ['config', 'user.email', 't@example.com']);
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
      fs.writeFileSync(path.join(work, name), body);
    }
    gitExec(work, ['add', '-A']);
    gitExec(work, ['commit', '-q', '-m', 'first']);
    gitExec(work, ['push', '-q', bare, 'HEAD:refs/heads/main']);
  }
  const url = `file://${bare.replace(/\\/g, '/').replace(/^(?!\/)/, '/')}`;
  return { bare, url, show: f => gitExec(bare, ['show', `dev:${f}`]), log: b => gitExec(bare, ['log', '--format=%s', b]).trim().split('\n') };
}

test('an empty repository becomes a project AI can work in', async t => {
  const r = bareRepo(t);
  const out = await prepareProject({ repo: 'acme/shop', url: r.url });
  assert.equal(out.newBranch, true);
  assert.match(r.show('plan.md'), /\| # \| 任务 \|/);
  assert.match(r.show('.github/workflows/merge-task.yml'), /task\//);
  assert.equal(JSON.parse(r.show('.agent-fleet/policy.json')).targetBranch, 'dev');
  assert.equal(r.log('main').length, 1);
});

test('an existing project keeps its own files, and a second go changes nothing', async t => {
  const r = bareRepo(t, { 'plan.md': '# 我的计划\n', 'package.json': '{"scripts":{"test":"node --test"}}', 'src/a.js': 'a' });
  const out = await prepareProject({ repo: 'acme/shop', url: r.url });
  assert.ok(!out.files.includes('plan.md'));
  assert.ok(out.testCommand.length);
  assert.equal(r.show('plan.md'), '# 我的计划\n');
  assert.equal(r.show('src/a.js'), 'a');
  assert.equal(r.log('main').length, 1);
  const again = await prepareProject({ repo: 'acme/shop', url: r.url });
  assert.deepEqual([again.newBranch, again.files], [false, []]);
  assert.equal(r.log('dev').length, 2);
});

test('a project that merges in its own way is left alone', async t => {
  const r = bareRepo(t, { 'plan.md': 'x\n', '.github/workflows/mine.yml': "on: { push: { branches: ['task/**'] } }\n" });
  const out = await prepareProject({ repo: 'acme/shop', url: r.url });
  assert.deepEqual(out.files, []);
  const mirror = path.join(path.dirname(r.bare), 'mirror');
  fs.mkdirSync(mirror);
  gitExec(mirror, ['init', '-q', '--bare']);
  gitExec(mirror, ['fetch', '-q', r.bare, '+refs/heads/*:refs/remotes/origin/*']);
  assert.equal(hasMergeWorkflow(mirror, 'dev'), true);
  assert.equal(hasMergeWorkflow(mirror, 'nope'), false);

  // Only a workflow that listens to task branches counts, not one that merely has the word in it.
  const other = bareRepo(t, { '.github/workflows/ci.yml': 'on: push\njobs:\n  a:\n    steps:\n      - uses: go-task/setup-task@v1\n      - run: ls task/x\n' });
  gitExec(mirror, ['fetch', '-q', other.bare, '+refs/heads/*:refs/remotes/other/*']);
  gitExec(mirror, ['update-ref', 'refs/remotes/origin/ci', gitExec(mirror, ['for-each-ref', '--format=%(objectname)', 'refs/remotes/other']).trim().split('\n')[0]]);
  assert.equal(hasMergeWorkflow(mirror, 'ci'), false);
});

test('a new GitHub project is private, and a taken name is said plainly', async () => {
  let sent;
  const findToken = async () => ({ token: 'x' });
  const made = await createGithubRepo('my-shop', { findToken, fetchFn: async (url, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ full_name: 'me/my-shop', private: true, default_branch: 'main' }) }; } });
  assert.deepEqual(sent, { name: 'my-shop', private: true, auto_init: true });
  assert.equal(made.nameWithOwner, 'me/my-shop');
  await assert.rejects(createGithubRepo('my-shop', { findToken, fetchFn: async () => ({ ok: false, status: 422, json: async () => ({}) }) }), /已经有叫/);
  await assert.rejects(createGithubRepo('小店', { findToken }), /英文/);
  await assert.rejects(createGithubRepo('a', { findToken: async () => null }), /登录/);
});

const teams = () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/team-view.js', import.meta.url), 'utf8'), context);
  return context.window.FleetTeams;
};
const cli = (name, more = {}) => ({ name, installed: true, status: 'ready', ...more });
const plain = v => JSON.parse(JSON.stringify(v));

test('every ready-made team can be staffed with whatever is installed', () => {
  const T = teams();
  const presets = listRolePresets();
  for (const tpl of listTeamTemplates()) {
    for (const clis of [[cli('codex')], [cli('codex'), cli('doubao'), cli('workbuddy')], [cli('opencode')], []]) {
      const roles = plain(T.assign(tpl, { presets, clis }));
      assert.ok(roles.length >= 1, tpl.key);
      assert.equal(new Set(roles.map(r => r.id)).size, roles.length, tpl.key);
      const aliases = roles.flatMap(r => r.aliases ?? []);
      assert.equal(new Set(aliases).size, aliases.length, `${tpl.key}: ${aliases}`);
      assert.ok(roles.every(r => r.cli && !r.needs));
      assert.ok(roles.some(r => !r.onlyNamed && r.id !== 'lead' && r.id !== 'gm'));
    }
  }
});

test('the one who checks is not the one who codes, and only tools that can draw get the art', () => {
  const T = teams();
  const company = listTeamTemplates().find(t => t.key === 'company');
  const by = clis => Object.fromEntries(plain(T.assign(company, { presets: listRolePresets(), clis })).map(r => [r.id, r]));
  const two = by([cli('codex'), cli('doubao')]);
  assert.notEqual(two.lead.cli, two['dev-1'].cli);
  assert.equal(by([cli('opencode')])['art-1'], undefined);
  const out = by([cli('codex', { status: 'need_login' }), cli('doubao')]);
  assert.ok(Object.values(out).every(r => r.cli === 'doubao'));
});

test('a line-up of your own is kept, replaced by name, and removed', () => {
  const config = {};
  applyTeamTemplate(config, { label: '我的', roles: [{ id: 'dev-1', cli: 'codex', cliHome: '/home/x', accountId: 'a' }] });
  assert.deepEqual(config.teamTemplates[0].roles, [{ id: 'dev-1', cli: 'codex' }]);
  applyTeamTemplate(config, { label: '我的', roles: [{ id: 'dev-2', cli: 'codex' }] });
  assert.equal(config.teamTemplates.length, 1);
  assert.equal(listTeamTemplates(config.teamTemplates)[0].custom, true);
  assert.throws(() => applyTeamTemplate(config, { label: '', roles: [{ id: 'a' }] }));
  applyTeamTemplate(config, { remove: config.teamTemplates[0].key });
  assert.equal(config.teamTemplates.length, 0);
});

test('a split goal only lets known roles and earlier tasks through', () => {
  const roles = workRoles([{ id: 'lead' }, { id: 'dev-1' }, { id: 'dev-1' }, { id: 'writer-1' }, { id: 'boss', aliases: ['总经理'] }]);
  assert.deepEqual(roles.map(r => r.id), ['dev-1', 'writer-1']);
  const plan = readGoalPlan({
    summary: '先做页面', ask: ['域名用哪个', ''],
    tasks: [{ title: '做页面 | 首页', role: 'dev-1', done: '能打开；不乱码' }, { title: '' }, { title: '写文章', role: 'nobody', after: [1, 2, 3, 9] }],
  }, { roles });
  assert.deepEqual(plan.tasks, [
    { title: '做页面 首页', note: '能打开 不乱码', role: 'dev-1', after: [] },
    { title: '写文章', note: '', role: '', after: [1] },
  ]);
  assert.deepEqual(plan.ask, ['域名用哪个']);
  // Its words must not steer the task table.
  assert.equal(readGoalPlan({ tasks: [{ title: 'a', done: '所有用例验收通过' }] }, { roles }).tasks[0].note, '所有用例通过验收');
  assert.equal(readGoalPlan({ tasks: [] }), null);
  assert.equal(readGoalPlan(null), null);
});

test('files that are already there: an earlier merge workflow for the same branch stays, anything else asks first', async t => {
  const r = bareRepo(t, { 'README.md': '# x\n' });
  await prepareProject({ repo: 'me/shop', url: r.bare, branch: 'dev' });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'af-old-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  gitExec(work, ['clone', '-q', '-b', 'dev', r.bare, 'w']);
  const dir = path.join(work, 'w');
  // An older version of our own files, without the record of what was installed.
  fs.appendFileSync(path.join(dir, '.github', 'workflows', 'merge-task.yml'), '# older\n');
  for (const f of fs.readdirSync(path.join(dir, '.agent-fleet'))) if (f !== 'policy.json') fs.rmSync(path.join(dir, '.agent-fleet', f));
  gitExec(dir, ['add', '-A']);
  gitExec(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'old']);
  gitExec(dir, ['push', '-q', '-f', 'origin', 'dev', 'dev:main']);
  const same = await prepareProject({ repo: 'me/shop', url: r.bare, branch: 'dev' });
  assert.deepEqual([same.kept, same.files], [true, []]);
  // On another branch it would merge into the wrong place.
  await assert.rejects(prepareProject({ repo: 'me/shop', url: r.bare, branch: 'trial' }), err => err.code === 'files_differ' && /merge-task\.yml/.test(err.message) && !/--force/.test(err.message));
  const out = await prepareProject({ repo: 'me/shop', url: r.bare, branch: 'trial', replace: true });
  assert.ok(out.files.includes('.github/workflows/merge-task.yml'));
  assert.match(gitExec(r.bare, ['show', 'trial:.github/workflows/merge-task.yml']), /TARGET_BRANCH: 'trial'/);
});

test('the AI that splits a goal is told what each role may change', () => {
  const text = buildGoalPrompt({ goal: '加说明', repo: 'me/shop', branch: 'dev', roles: [{ id: 'writer-1', aliases: ['内容运营'], does: '写文案', allowedScope: 'content/**, docs/**' }] });
  assert.match(text, /writer-1（内容运营，写文案，只能改 content\/\*\*, docs\/\*\*）/);
});

test('marks of our own in a split goal are taken out', () => {
  const plan = readGoalPlan({ tasks: [{ title: '做首页', done: '[options:bad][review:manual] 能打开', role: 'dev-1' }] }, { roles: [{ id: 'dev-1' }] });
  assert.equal(plan.tasks[0].note, '能打开');
});
