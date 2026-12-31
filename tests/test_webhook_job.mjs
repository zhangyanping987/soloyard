import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { buildCustomAdapterSpec } from '../worker/lib/config-store.mjs';
import { smokeTestCli } from '../worker/lib/doctor.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { checkWebhookUrl, cleanKey, publicRepoUrl, runWebhookJob } from '../worker/lib/webhook-job.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-hook-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const ident = dir => { gitExec(dir, ['config', 'user.name', 't']); gitExec(dir, ['config', 'user.email', 't@local']); };

function makeRepo(tmp) {
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  gitExec(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  gitExec(tmp, ['clone', '-q', bare, seed]);
  gitExec(seed, ['checkout', '-q', '-B', 'dev']);
  ident(seed);
  fs.writeFileSync(path.join(seed, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | A | 计划 | 待做 |  |\n');
  fs.writeFileSync(path.join(seed, 'old.txt'), 'old');
  gitExec(seed, ['add', '.']);
  gitExec(seed, ['commit', '-q', '-m', 'init']);
  gitExec(seed, ['push', '-q', 'origin', 'dev']);
  return { bare, seed };
}

// Stands in for Grok Bot: answers the call at once and does the work afterwards.
async function fakeBot(work = () => {}, status = 200) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push({ auth: req.headers.authorization, path: req.url, body });
      if (status === 302) res.setHeader('location', '/elsewhere');
      res.statusCode = status;
      res.end('ok');
      if (status === 200 && !body.test) setTimeout(() => work(body), 10);
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${srv.address().port}/hook`, close: () => new Promise(r => { srv.closeAllConnections(); srv.close(r); }) };
}

// Works only from what the message says, like the real one has to.
function doWork(tmp, body, change, message) {
  const [, branch, repo] = /git clone --branch (\S+) --single-branch ([^`]+)`/.exec(body.prompt);
  const dir = fs.mkdtempSync(path.join(tmp, 'bot-'));
  gitExec(tmp, ['clone', '-q', '--branch', branch, '--single-branch', repo, dir]);
  ident(dir);
  change(dir);
  gitExec(dir, ['add', '-A']);
  gitExec(dir, ['commit', '-q', '-m', message]);
  gitExec(dir, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
}

const env = (url, key = 'k1') => ({ GROK_BOT_URL: url, GROK_BOT_KEY: key });
const handoffs = bare => gitExec(bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/handoff']).trim();

test('address and key are checked, and the message never carries a saved password', () => {
  assert.equal(checkWebhookUrl(' https://a.b/c '), 'https://a.b/c');
  for (const bad of ['http://a.b/c', 'a.b', '', 'file:///etc/passwd']) assert.throws(() => checkWebhookUrl(bad), /https/);
  assert.equal(cleanKey('Authorization: Bearer abc '), 'abc');
  assert.equal(cleanKey('Bearer abc'), 'abc');
  assert.equal(publicRepoUrl('https://user:secret@github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(publicRepoUrl('git@github.com:o/r.git'), 'https://github.com/o/r.git');
  const a = createDeclarativeAdapter(buildCustomAdapterSpec({ name: 'grok-bot', displayName: 'Grok Bot', protocol: 'webhook' }));
  assert.equal(a.checkAuth(a.detect(), { extraEnv: {} }).status, 'need_key');
  assert.equal(a.checkAuth(a.detect(), { extraEnv: env('https://x') }).status, 'ready (lazy)');
});

test('refused calls end at once with a clear reason, and leave no branch behind', async () => {
  const tmp = tmpDir();
  const a = createDeclarativeAdapter({ name: 'grok-bot', displayName: 'Grok Bot', protocol: 'webhook' });
  try {
    const { bare, seed } = makeRepo(tmp);
    for (const [status, kind] of [[401, 'need_login'], [429, 'quota_exceeded'], [503, 'server_error'], [404, 'access_blocked'], [302, 'network_error']]) {
      const bot = await fakeBot(undefined, status);
      const r = await runWebhookJob({ cwd: seed, env: env(bot.url), prompt: 'x' });
      await bot.close();
      assert.deepEqual([r.code, a.classifyError(r.stdout + r.stderr, r.code).kind], [1, kind]);
      assert.equal(bot.calls.length, 1); // a redirect is not followed with the key
      assert.ok(!(r.stdout + r.stderr).includes('k1'));
    }
    assert.equal(handoffs(bare), '');
  } finally { drop(tmp); }
});

test('partial pushes are waited out, unfinished files travel along, and a rewritten start is refused', async () => {
  const tmp = tmpDir();
  try {
    const { bare, seed } = makeRepo(tmp);
    fs.writeFileSync(path.join(seed, 'half.txt'), 'half');
    let botSaw = '';
    const bot = await fakeBot(body => {
      doWork(tmp, body, d => { botSaw = fs.readFileSync(path.join(d, 'half.txt'), 'utf8'); fs.writeFileSync(path.join(d, 'a.txt'), '1'); }, 'wip');
      setTimeout(() => doWork(tmp, body, d => { fs.writeFileSync(path.join(d, 'a.txt'), '2'); fs.rmSync(path.join(d, 'half.txt')); fs.rmSync(path.join(d, 'old.txt')); }, '[handoff:done] [skip ci]\n\n改好了 a.txt'), 400);
    });
    const r = await runWebhookJob({ cwd: seed, env: env(bot.url, 'Bearer k1'), prompt: '原任务内容', pollMs: 100 });
    await bot.close();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(botSaw, 'half');
    assert.equal(bot.calls[0].auth, 'Bearer k1');
    assert.match(r.stdout, /改好了 a\.txt\n$/);
    assert.equal(gitExec(seed, ['status', '--porcelain']).trim().replace(/\r/g, ''), 'D old.txt\n?? a.txt');
    assert.equal(fs.readFileSync(path.join(seed, 'a.txt'), 'utf8'), '2');
    assert.equal(handoffs(bare), '');

    const rogue = await fakeBot(body => {
      const branch = /--branch (\S+)/.exec(body.prompt)[1];
      const d = fs.mkdtempSync(path.join(tmp, 'rogue-'));
      gitExec(d, ['init', '-q']);
      ident(d);
      gitExec(d, ['commit', '-q', '--allow-empty', '-m', '[handoff:done]']);
      gitExec(d, ['push', '-q', '-f', bare, `HEAD:refs/heads/${branch}`]);
    });
    const bad = await runWebhookJob({ cwd: seed, env: env(rogue.url), prompt: 'x', pollMs: 100 });
    await rogue.close();
    assert.match(bad.stderr, /\[webhook:base\]/);
    assert.equal(fs.readFileSync(path.join(seed, 'a.txt'), 'utf8'), '2');
  } finally { drop(tmp); }
});

test('silence ends after the time limit, and stopping does not wait for it', async () => {
  const tmp = tmpDir();
  try {
    const { bare, seed } = makeRepo(tmp);
    const bot = await fakeBot();
    const quiet = await runWebhookJob({ cwd: seed, env: env(bot.url), prompt: 'x', timeoutMs: 300, pollMs: 100 });
    assert.match(quiet.stderr, /\[webhook:silent\]/);
    let stop;
    const job = runWebhookJob({ cwd: seed, env: env(bot.url), prompt: 'x', onSpawn: (_p, s) => { stop = s; }, onStdout: () => setTimeout(() => stop(), 50) });
    assert.equal((await job).code, -1);
    await bot.close();
    assert.equal(handoffs(bare), '');
  } finally { drop(tmp); }
});

test('Grok Bot does a task end to end like any other AI', async () => {
  const tmp = tmpDir();
  const bot = await fakeBot(body => doWork(tmp, body, d => fs.writeFileSync(path.join(d, 'done.txt'), 'x'), '[handoff:done] [skip ci]\n\n写好了 done.txt，测试没有'));
  try {
    const { bare } = makeRepo(tmp);
    const adapters = path.join(tmp, 'adapters');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(adapters);
    fs.writeFileSync(path.join(adapters, 'grok-bot.json'), JSON.stringify(buildCustomAdapterSpec({ name: 'grok-bot', displayName: 'Grok Bot', protocol: 'webhook' })));
    const config = {
      pc: 'pc-a', dataDir, customAdaptersDir: adapters, minFreeDiskGb: 0.01, useBwrap: false, webhookPollMs: 100,
      projects: [{ repo: 'org/app', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'grok-bot' }] }],
    };
    const runner = new FleetRunner(config, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    await runner.saveCliEnv('grok-bot', env(bot.url));
    const smoke = await smokeTestCli('grok-bot', config, { baseDir: tmp });
    assert.deepEqual([smoke.ok, smoke.kind, bot.calls[0].body.test], [true, 'reached', true]);
    await runner.refreshDoctor();
    assert.ok(!runner.getEnvironmentStatus().clis.includes('grok-bot')); // it cannot self-check without a project
    await runner.evaluateRepo('org/app');
    for (let i = 0; i < 400 && runner.activeRuns.size; i += 1) await new Promise(r => setTimeout(r, 25));
    const branch = gitExec(bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/task']).trim();
    assert.deepEqual(gitExec(bare, ['diff', '--name-only', 'dev', branch]).trim().split('\n').sort(), ['.worker-envelope.json', 'done.txt']);
    const envelope = JSON.parse(gitExec(bare, ['show', `${branch}:.worker-envelope.json`]));
    assert.deepEqual([envelope.status, envelope.cli], ['done', 'grok-bot']);
    assert.match(envelope.summary, /写好了 done\.txt/);
    assert.equal(parseMarkdownPlan(gitExec(bare, ['show', 'dev:plan.md'])).tasks[0].id, 1);
    assert.equal(handoffs(bare), '');
    await runner.removeCustomAdapter('grok-bot');
    assert.ok(!fs.readFileSync(path.join(dataDir, '.cli-env.json'), 'utf8').includes('k1'));
  } finally { await bot.close(); drop(tmp); }
});
