import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReviewPrompt, readRemember } from '../worker/lib/ai-review.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { changeMemory, loadMemory, MEMORY_FILE, memoryPrompt, parseMemory, readLocalMirrorMemory, saveMemoryChange, saveMemoryChangesBatch } from '../worker/lib/memory.mjs';
import { buildRolePrompt } from '../worker/lib/roles.mjs';
import { handleInsightRoutes } from '../worker/ui/insight-routes.mjs';

const empty = parseMemory('');

test('a proposal counts only after a yes, and a retired line is no longer told', () => {
  let mem = changeMemory(empty, { action: 'propose', text: '封面统一用 16:9', scope: '美术', source: '任务 #7' }, { by: '负责人 AI lead@hub' });
  const { id } = mem.records[0];
  assert.equal(memoryPrompt(mem), '');
  mem = changeMemory(mem, { action: 'confirm', id }, { by: '用户' });
  assert.match(memoryPrompt(mem), /封面统一用 16:9（只管：美术）〔来源：任务 #7〕/);
  assert.match(memoryPrompt(mem), /以任务要求为准/);
  mem = changeMemory(mem, { action: 'edit', id, text: '封面统一用 4:3' });
  assert.deepEqual(mem.records[0].history.map(h => [h.action, h.text]), [['confirm', '封面统一用 16:9'], ['edit', '封面统一用 16:9']]);
  assert.equal(memoryPrompt(changeMemory(mem, { action: 'disable' })), '');
  mem = changeMemory(mem, { action: 'archive', id });
  assert.equal(memoryPrompt(mem), '');
  assert.throws(() => changeMemory(mem, { action: 'propose', text: '封面统一用4:3。' }), /不用了/);
});

test('secrets, essays and floods are refused; the prompt stays short', () => {
  for (const text of ['', 'x'.repeat(201), 'token: abcdef123456', '联系 a@example.com']) assert.throws(() => changeMemory(empty, { action: 'add', text }));
  let mem = empty;
  for (let i = 0; i < 10; i++) mem = changeMemory(mem, { action: 'propose', text: `建议 ${i}` });
  assert.throws(() => changeMemory(mem, { action: 'propose', text: '再来一条' }), /等着确认/);
  mem = empty;
  for (let i = 0; i < 40; i++) mem = changeMemory(mem, { action: 'add', text: `${i} ${'长'.repeat(150)}` });
  const text = memoryPrompt(mem);
  assert.ok(text.length < 1900);
  assert.match(text, /还有 \d+ 条较早的在/);
  assert.throws(() => parseMemory('{oops'), /坏了/);
});

test('it reaches the worker and the reviewer, and only a reviewer who accepts may propose', () => {
  const memory = memoryPrompt(changeMemory(empty, { action: 'add', text: '接口都返回 JSON', source: '用户' }));
  assert.match(buildRolePrompt({ role: { id: 'dev-1' }, project: { repo: 'o/r' }, task: { id: 1, title: 'T' }, memory }), /接口都返回 JSON/);
  const review = extra => buildReviewPrompt({ level: 'lead', project: { repo: 'o/r' }, task: { id: 1, title: 'T' }, commits: [], stat: '', memory, ...extra });
  assert.match(review({ canRemember: true }), /接口都返回 JSON[\s\S]*"remember"/);
  assert.doesNotMatch(review({}), /"remember"/);
  assert.deepEqual(readRemember({ verdict: 'accept', remember: { text: ' 都用 UTC ', scope: '' } }), { text: '都用 UTC', scope: '' });
  assert.equal(readRemember({ verdict: 'redo', remember: { text: 'x' } }), null);
  assert.equal(readRemember({ verdict: 'accept', remember: '' }), null);
});

function repoWith(tmp, name) {
  const [bare, seed] = [path.join(tmp, `${name}.git`), path.join(tmp, name)];
  gitExec(tmp, ['init', '-q', '--bare', bare]);
  gitExec(tmp, ['init', '-q', '-b', 'dev', seed]);
  fs.writeFileSync(path.join(seed, 'plan.md'), '# Plan\n');
  gitExec(seed, ['add', '-A']);
  gitExec(seed, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init']);
  gitExec(seed, ['push', '-q', bare, 'dev']);
  return bare;
}

test('it lives in the project: another computer reads it, another project does not', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mem-'));
  try {
    const [a, b] = [repoWith(tmp, 'a'), repoWith(tmp, 'b')];
    await Promise.all(['甲', '乙'].map(text => saveMemoryChange({ repo: 'o/a', url: a, by: '用户', change: { action: 'add', text } })));
    assert.deepEqual((await loadMemory({ repo: 'o/a', url: a })).records.map(r => r.text).sort(), ['乙', '甲']);
    assert.deepEqual((await loadMemory({ repo: 'o/b', url: b })).records, []);
    assert.deepEqual(gitExec(a, ['show', '--name-only', '--format=', 'dev']).trim().split('\n'), [MEMORY_FILE]);
    assert.match(gitExec(a, ['show', 'dev:plan.md']), /# Plan/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the console: only the main computer writes, a lead only in its own project', async () => {
  const saved = [];
  const runner = { dataDir: os.tmpdir(), config: { pc: 'hub', projects: [{ repo: 'o/a', branch: 'work', url: 'u' }] }, _memory: new Map() };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const sendJson = (r, status, obj) => { r.writeHead(status); r.end(JSON.stringify(obj)); };
    const readJsonBody = async r => { let s = ''; for await (const c of r) s += c; return JSON.parse(s); };
    await handleInsightRoutes(req, res, url, url.pathname, {
      runner, port: 0, sendJson, readJsonBody, loadFn: async w => ({ enabled: true, records: [], where: w }),
      saveFn: async o => { saved.push(o); return changeMemory(empty, o.change, { by: o.by }); },
    });
  }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/memory/change`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.status);
  try {
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/memory?repo=o/a`).then(r => r.json())).where.branch, 'work');
    assert.equal(await post({ repo: 'o/a', action: 'add', text: '甲' }), 200);
    assert.deepEqual([saved[0].branch, saved[0].url, saved[0].by, saved[0].change.source], ['work', 'u', '用户', '手动添加']);
    assert.deepEqual(runner._memory.get('o/a'), { enabled: true, active: 1, waiting: 0 });
    assert.equal(await post({ repo: 'o/a', action: 'add', text: '乙', by: 'lead:o/b' }), 403);
    assert.equal(await post({ repo: 'nope', action: 'add', text: '乙' }), 400);
    runner.config.nodeRole = 'worker';
    assert.equal(await post({ repo: 'o/a', action: 'add', text: '丙' }), 403);
    assert.equal(saved.length, 1);
  } finally { server.close(); }
});

test('readLocalMirrorMemory reads directly from bare mirror without network fetch and handles missing file', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mem-mirror-'));
  const work = path.join(tmp, 'work');
  const bare = path.join(tmp, 'mirror.git');
  try {
    fs.mkdirSync(work, { recursive: true });
    gitExec(work, ['init', '-b', 'dev']);
    gitExec(work, ['config', 'user.name', 't']);
    gitExec(work, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
    gitExec(work, ['add', 'README.md']);
    gitExec(work, ['commit', '-m', 'init']);
    gitExec(tmp, ['clone', '--bare', work, bare]);

    // Missing memory.json returns valid empty memory
    const missing = await readLocalMirrorMemory(bare, 'dev');
    assert.deepEqual(missing, { enabled: true, records: [] });

    // Commit memory.json and fetch into refs/remotes/origin/dev
    fs.mkdirSync(path.join(work, '.agent-fleet'), { recursive: true });
    const memObj = changeMemory(empty, { action: 'add', text: '统一用 16:9 封面' }, { by: '用户' });
    fs.writeFileSync(path.join(work, MEMORY_FILE), JSON.stringify({ version: 1, ...memObj }, null, 2));
    gitExec(work, ['add', MEMORY_FILE]);
    gitExec(work, ['commit', '-m', 'memory']);
    gitExec(bare, ['fetch', work, 'dev:refs/remotes/origin/dev']);

    const loaded = await readLocalMirrorMemory(bare, 'dev');
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.records.length, 1);
    assert.equal(loaded.records[0].text, '统一用 16:9 封面');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readLocalMirrorMemory handles missing file even when LC_ALL is set to non-English locale', async () => {
  const prevLcAll = process.env.LC_ALL;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mem-locale-'));
  const work = path.join(tmp, 'work');
  const bare = path.join(tmp, 'mirror.git');
  try {
    process.env.LC_ALL = 'zh_TW.UTF-8';
    fs.mkdirSync(work, { recursive: true });
    gitExec(work, ['init', '-b', 'dev']);
    gitExec(work, ['config', 'user.name', 't']);
    gitExec(work, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
    gitExec(work, ['add', 'README.md']);
    gitExec(work, ['commit', '-m', 'init']);
    gitExec(tmp, ['clone', '--bare', work, bare]);

    const missing = await readLocalMirrorMemory(bare, 'dev');
    assert.deepEqual(missing, { enabled: true, records: [] });
  } finally {
    if (prevLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLcAll;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('saveMemoryChangesBatch applies multiple edits in a single commit and write-behind coalesces rapid UI changes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mem-batch-'));
  const remote = path.join(tmp, 'remote.git');
  const work = path.join(tmp, 'work');
  const mirrorsDir = path.join(tmp, 'mirrors');
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(mirrorsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    gitExec(tmp, ['init', '--bare', '-b', 'dev', remote]);
    gitExec(work, ['init', '-b', 'dev']);
    gitExec(work, ['config', 'user.name', 't']);
    gitExec(work, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
    gitExec(work, ['add', 'README.md']);
    gitExec(work, ['commit', '-m', 'init']);
    gitExec(work, ['remote', 'add', 'origin', `file://${remote}`]);
    gitExec(work, ['push', '-q', 'origin', 'dev']);

    const url = `file://${remote}`;
    const mirrorPath = path.join(mirrorsDir, 'o_m.git');
    gitExec(tmp, ['clone', '--bare', url, mirrorPath]);

    const batchMem = await saveMemoryChangesBatch({
      repo: 'o/m', url, branch: 'dev', dataDir,
      changes: [
        { by: '用户', change: { action: 'add', text: '结论一' } },
        { by: '用户', change: { action: 'add', text: '结论二' } },
      ],
    });
    assert.equal(batchMem.records.length, 2);
    assert.equal(gitExec(tmp, ['--git-dir', remote, 'rev-list', '--count', 'dev']).trim(), '2');

    // Sync mirror so write-behind reads it immediately
    gitExec(mirrorPath, ['fetch', '-q', 'origin', '+refs/heads/dev:refs/remotes/origin/dev']);
    const runner = {
      dataDir,
      mirrorsDir,
      config: { pc: 'hub', projects: [{ repo: 'o/m', branch: 'dev', url }] },
      _memory: new Map(),
      evaluateRepo: async () => ({ decisions: [] }),
    };
    const events = [];
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://x');
      const sendJson = (r, status, obj) => { r.writeHead(status, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(obj)); };
      const readJsonBody = async r => { let s = ''; for await (const c of r) s += c; return JSON.parse(s); };
      await handleInsightRoutes(req, res, u, u.pathname, { runner, port: 0, sendJson, readJsonBody, broadcast: e => events.push(e) });
    }).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const post = body => fetch(`${base}/api/memory/change`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
      const r1 = await post({ repo: 'o/m', action: 'add', text: '快速连点一' });
      const r2 = await post({ repo: 'o/m', action: 'add', text: '快速连点二' });
      assert.equal(r1.pendingSync, true);
      assert.equal(r2.pendingSync, true);
      assert.equal(r2.records.length, 4);
      assert.equal(runner._memory.get('o/m').active, 4);
      assert.ok(events.some(e => e.type === 'memory_updated' && e.repo === 'o/m' && e.pendingSync === true && e.counts.active === 4));

      // GET immediately returns the pending state (never reverts to mirror)
      const mid = await fetch(`${base}/api/memory?repo=o/m`).then(r => r.json());
      assert.equal(mid.pendingSync, true);
      assert.equal(mid.records.length, 4);

      // Wait for debounced background flush to push ONE coalesced commit
      let flushed = null;
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 150));
        const st = await fetch(`${base}/api/memory?repo=o/m`).then(r => r.json());
        if (!st.pendingSync) { flushed = st; break; }
      }
      assert.ok(flushed, 'expected write-behind queue to finish flushing');
      assert.equal(flushed.syncError, undefined);
      assert.equal(flushed.records.length, 4);
      assert.ok(events.some(e => e.type === 'memory_updated' && e.repo === 'o/m' && e.pendingSync === false && e.counts.active === 4));
      // init (1) + saveMemoryChangesBatch (2) + coalesced write-behind (3) = 3 commits total
      assert.equal(gitExec(tmp, ['--git-dir', remote, 'rev-list', '--count', 'dev']).trim(), '3');
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
