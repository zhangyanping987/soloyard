import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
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

      const settled = async () => {
        for (let i = 0; i < 100; i++) {
          await new Promise(r => setTimeout(r, 100));
          const state = await fetch(base + '/api/memory?repo=o/m&fresh=1').then(r => r.json());
          if (!state.pendingSync) return state;
        }
        assert.fail('memory sync timed out');
      };
      const change = (action, fields = {}) => post({ repo: 'o/m', action, ...fields });
      const added = await change('add', { text: '临时结论', id: 'untrusted' });
      const id = added.records.at(-1).id;
      assert.notEqual(id, 'untrusted');
      await change('edit', { id, text: '最终结论' });
      await change('archive', { id });
      const proposal = await change('propose', { text: '新建议' });
      const candidateId = proposal.records.at(-1).id;
      await change('confirm', { id: candidateId });
      const saved = await settled();
      assert.equal(saved.syncError, undefined);
      const fromGit = () => parseMemory(gitExec(tmp, ['--git-dir', remote, 'show', 'dev:' + MEMORY_FILE]));
      const persisted = fromGit().records;
      assert.equal(persisted.find(r => r.id === id)?.text, '最终结论');
      assert.equal(persisted.find(r => r.id === id)?.status, 'archived');
      assert.equal(persisted.find(r => r.id === candidateId)?.status, 'active');

      // Simulate a remote outage. A later write must not hide the unsaved batch.
      fs.renameSync(remote, remote + '.offline');
      const offline = await change('add', { text: '等待重试' });
      const offlineId = offline.records.at(-1).id;
      await change('edit', { id: offlineId, text: '断线后编辑' });
      assert.ok((await settled()).syncError);
      assert.ok((await change('add', { text: '另一条' })).error);
      assert.ok((await settled()).syncError);
      fs.renameSync(remote + '.offline', remote);
      await change('retry_sync');
      assert.equal((await settled()).syncError, undefined);
      assert.deepEqual(fromGit().records.filter(r => r.id === offlineId).map(r => r.text), ['断线后编辑']);

      // Simulate an unrecoverable remote conflict: external commit adds the same line while queued.
      const queuedConflict = await change('add', { text: '冲突结论' });
      assert.equal(queuedConflict.pendingSync, true);
      await saveMemoryChange({ repo: 'o/m', url: remote, branch: 'dev', dataDir: tmp, by: '外部', change: { action: 'add', text: '冲突结论' } });
      const conflicted = await settled();
      assert.match(String(conflicted.syncError ?? ''), /已经记过/);
      const blockedRes = await fetch(`${base}/api/memory/change`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: 'o/m', action: 'add', text: '冲突后新一条' }),
      });
      assert.equal(blockedRes.status, 409);
      await change('retry_sync');
      assert.match(String((await settled()).syncError ?? ''), /已经记过/);

      // discard_failed clears the stuck batch, reloads authoritative state, emits SSE, and unblocks writes.
      const eventsBeforeDiscard = events.length;
      const discarded = await change('discard_failed');
      assert.equal(discarded.syncError, undefined);
      assert.equal(discarded.pendingSync, undefined);
      assert.ok(discarded.records.some(r => r.text === '冲突结论' && r.confirmedBy === '外部'));
      assert.ok(!discarded.records.some(r => r.text === '冲突后新一条'));
      assert.ok(events.slice(eventsBeforeDiscard).some(e => e.type === 'memory_updated' && e.repo === 'o/m' && e.pendingSync === false && !e.syncError));
      const afterDiscard = await change('add', { text: '恢复后新增' });
      assert.equal(afterDiscard.pendingSync, true);
      const settledAfter = await settled();
      assert.equal(settledAfter.syncError, undefined);
      assert.ok(fromGit().records.some(r => r.text === '恢复后新增'));
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FleetMemory preserves syncError on double-click, rolls back to confirmedMem, and discards failed batch', async () => {
  const flushMicrotasks = async (n = 8) => {
    for (let i = 0; i < n; i += 1) await Promise.resolve();
  };
  const makeEl = () => ({
    value: '',
    checked: true,
    dataset: {},
    onclick: null,
    onchange: null,
    focus() {},
    addEventListener() {},
  });
  let handlers = {};
  const box = {
    innerHTML: '',
    isConnected: true,
    querySelector(sel) {
      if (sel === '[data-mem-retry-sync]' && this.innerHTML.includes('data-mem-retry-sync')) return (handlers.retry ||= makeEl());
      if (sel === '[data-mem-discard-failed]' && this.innerHTML.includes('data-mem-discard-failed')) return (handlers.discard ||= makeEl());
      if (sel === '[data-mem-new]' && this.innerHTML.includes('data-mem-new')) return (handlers.newBtn ||= makeEl());
      if (sel === '[data-mem-on]') return (handlers.toggle ||= makeEl());
      if (sel === '[data-mem-text]') return (handlers.text ||= makeEl());
      if (sel === '[data-mem-scope]') return (handlers.scope ||= makeEl());
      if (sel === '[data-mem-save]') return (handlers.save ||= makeEl());
      if (sel === '[data-mem-cancel]') return (handlers.cancel ||= makeEl());
      if (sel === '[data-mem-again]') return (handlers.again ||= makeEl());
      return null;
    },
    querySelectorAll() { return []; },
  };
  const calls = [];
  let mode = 'normal';
  const serverBase = { enabled: true, records: [{ id: 'a1', status: 'active', text: '基线', scope: '', source: '', proposedBy: '用户', confirmedBy: '用户', createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z', history: [] }] };
  const serverError = { ...serverBase, syncError: '已经记过这条了' };
  const windowObj = { FleetPlain: { shortTime: () => '刚刚' } };
  const sandbox = {
    window: windowObj,
    FleetPlain: windowObj.FleetPlain,
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortController,
    URLSearchParams,
    fetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, body });
      if (!body) {
        return { ok: true, json: async () => (mode === 'error' ? serverError : serverBase) };
      }
      if (body.action === 'discard_failed') {
        mode = 'normal';
        return { ok: true, json: async () => serverBase };
      }
      if (mode === 'fail_post') {
        return { ok: false, json: async () => ({ error: '上次保存失败，请先重试同步' }) };
      }
      return { ok: true, json: async () => ({ ...serverBase, pendingSync: true }) };
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../worker/ui/web/memory-view.js', import.meta.url), 'utf8'), sandbox);

  const toasts = [];
  const changes = [];
  const mounted = windowObj.FleetMemory.mount(box, { repo: 'o/ui', toast: t => toasts.push(t), onChange: (_r, m) => changes.push(m) });
  await flushMicrotasks(20);
  assert.ok(box.innerHTML.includes('基线'), `unexpected html: ${box.innerHTML}`);

  // Rapid double toggle failure must roll back cleanly to confirmedMem (enabled=true), not intermediate optimistic state.
  mode = 'fail_post';
  handlers.toggle.checked = false;
  handlers.toggle.onchange({ target: handlers.toggle });
  handlers.toggle.checked = true;
  handlers.toggle.onchange({ target: handlers.toggle });
  await flushMicrotasks(20);
  assert.equal(changes.at(-1).enabled, true);
  assert.equal(box.innerHTML.includes('上次保存失败，请先重试同步'), true);

  // When server reports syncError, attempting a write must NOT clear syncError or send optimistic POST.
  mode = 'error';
  handlers = {};
  await mounted.reload();
  assert.equal(box.innerHTML.includes('同步未完成：已经记过这条了'), true);
  assert.equal(box.innerHTML.includes('data-mem-discard-failed'), true);
  const callsBeforeBlocked = calls.length;
  handlers.toggle.checked = false;
  handlers.toggle.onchange({ target: handlers.toggle });
  assert.equal(calls.length, callsBeforeBlocked);
  assert.equal(box.innerHTML.includes('同步未完成：已经记过这条了'), true);

  // Clicking discard_failed sends action=discard_failed and restores clean authoritative state.
  await handlers.discard.onclick();
  await flushMicrotasks();
  assert.equal(calls.at(-1).body.action, 'discard_failed');
  assert.equal(box.innerHTML.includes('同步未完成'), false);
  assert.ok(toasts.some(t => t.includes('已放弃未同步改动')));
});
