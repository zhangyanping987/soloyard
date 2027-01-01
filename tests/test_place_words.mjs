// What the console says about where a project is has to match where it really is.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringsIn, visiblePieces } from '../scripts/i18n-scan.mjs';
import { placeName, storeUrl, useStores } from '../worker/lib/code-link.mjs';
import { explainGitError } from '../worker/lib/git-engine.mjs';
import { parseMemory } from '../worker/lib/memory.mjs';
import { MergeDesk } from '../worker/lib/merge-desk.mjs';
import { FleetRunner } from '../worker/runner.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

test('a sentence that names GitHub is on the list, with the reason it may', () => {
  const allowed = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'github-words.json'), 'utf8'));
  assert.ok(allowed.every(g => g.why && g.texts.length));
  const listed = new Set(allowed.flatMap(g => g.texts));
  const found = new Set();
  for (const file of walk(path.join(root, 'worker')).filter(f => /\.(m?js|html)$/.test(f) && !/i18n-en/.test(f))) {
    const src = fs.readFileSync(file, 'utf8');
    const texts = file.endsWith('.html') ? visiblePieces(src.replace(/<!--[^]*?-->/g, '')) : stringsIn(src).flatMap(s => visiblePieces(s.text));
    for (const x of texts) {
      const t = x.replace(/\s+/g, ' ').trim();
      if (t.includes('GitHub') && /[\u4e00-\u9fff]/.test(t)) found.add(t);
    }
  }
  // A new one: say where the project really is instead (placeName), use words that fit any place, or add it to the list.
  assert.deepEqual([...found].filter(t => !listed.has(t)), []);
  assert.deepEqual([...listed].filter(t => !found.has(t)), [], 'no longer in the code: take it off the list');
});

test('nothing about a project kept on a computer of one\'s own mentions GitHub', () => {
  useStores([{ id: 's1', name: 'office-pc', key: 'k' }]);
  const url = storeUrl('s1', 'o/r');
  assert.equal(placeName(url), 'office-pc');
  assert.equal(placeName('https://github.com/o/r.git'), 'GitHub');
  const failures = ['fatal: unable to access: Could not resolve host', 'fatal: Authentication failed', 'remote: Repository not found', 'ETIMEDOUT', 'error: failed to push some refs (non-fast-forward)'];
  for (const raw of failures) {
    const err = Object.assign(new Error('Command failed: git fetch'), { stderr: raw });
    assert.doesNotMatch(explainGitError(err, { repo: 'o/r', url }), /GitHub/, raw);
  }
  assert.match(explainGitError({ stderr: 'fatal: Authentication failed' }, { repo: 'o/r', url: 'https://github.com/o/r.git' }), /GitHub 没登录/);
  assert.match(explainGitError({ stderr: 'fatal: Could not resolve host' }, { repo: 'o/r', url }), /office-pc/);
  assert.throws(() => parseMemory('{broken'), err => !/GitHub/.test(err.message));

  const desk = new MergeDesk({ config: { pc: 'hub' } }, { now: () => 10_000_000 });
  desk.by.set('o/r', { onGithub: false, computer: 'office-pc' });
  desk.waiting.set('o/r', new Map([['a', { since: 0 }]]));
  assert.doesNotMatch(desk.alerts()[0].action, /GitHub/);
  assert.match(desk.alerts()[0].action, /office-pc/);
  desk.waiting.set('o/r', new Map([['a', { since: 0, cannot: '没有找到程序', task: 1 }]]));
  assert.doesNotMatch(desk.alerts()[0].action, /GitHub/);
  desk.by.set('o/r', { onGithub: true, computer: '' });
  assert.match(desk.alerts()[0].action, /GitHub 合并/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-place-'));
  try {
    const runner = new FleetRunner({ pc: 'hub', dataDir: tmp, projects: [{ repo: 'o/r', url, roles: [] }] }, { baseDir: tmp });
    useStores([{ id: 's1', name: 'office-pc', key: 'k' }]);
    runner._noteEvalError('o/r', Object.assign(new Error('Command failed: git fetch'), { stderr: 'fatal: Authentication failed' }));
    assert.doesNotMatch(JSON.stringify(runner.getRunnerAlerts()), /GitHub/);
  } finally {
    useStores([]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
