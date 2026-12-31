import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { extensionError, extensionFile, loadExtension } from '../worker/lib/extensions.mjs';
import { installExtension, listExtensions, removeExtension } from '../worker/lib/extension-store.mjs';
import { signinInstalled } from '../worker/lib/signin.mjs';

// Every extension that is here brings its own tests.
const root = new URL('../extensions/', import.meta.url);
const found = fs.existsSync(root) ? fs.readdirSync(root).filter(n => fs.existsSync(new URL(`${n}/test.mjs`, root))) : [];
for (const name of found) await import(new URL(`${name}/test.mjs`, root));

test('the main program knows whether the check-in extension is here', () => {
  assert.equal(signinInstalled, found.includes('signin'));
});

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
const bench = t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ext-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(d, 'repo');
  const root = path.join(d, 'extensions');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  const release = (text, extra = () => {}) => {
    fs.writeFileSync(path.join(repo, 'service.mjs'), text);
    extra(repo);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'x');
    return { id: 'demo', label: 'Demo', about: '', risk: '', repo, commit: git(repo, 'rev-parse', 'HEAD'), files: ['service.mjs'] };
  };
  const fetch = (cwd, from) => git(cwd, 'fetch', '-q', from);
  const install = (x, over = {}) => installExtension('demo', { seen: x.commit, catalog: [x], root, fetch, ...over });
  const state = x => listExtensions({ catalog: [x], root })[0];
  return { root, release, install, state, file: path.join(root, 'demo', 'service.mjs') };
};

test('an optional part is installed, updated and removed, and says when a restart is due', async t => {
  const b = bench(t);
  const one = b.release('export const n = 1;\n');
  assert.deepEqual([b.state(one).state, b.state(one).needsRestart], ['none', false]);
  await b.install(one);
  assert.deepEqual([b.state(one).state, b.state(one).needsRestart], ['installed', true]);
  assert.equal(fs.existsSync(path.join(b.root, 'demo', '.git')), false);
  const two = b.release('export const n = 2;\n');
  assert.equal(b.state(two).state, 'old');
  await b.install(two);
  assert.equal(b.state(two).state, 'installed');
  assert.match(fs.readFileSync(b.file, 'utf8'), /n = 2/);
  await removeExtension('demo', { catalog: [two], root: b.root });
  assert.equal(b.state(two).state, 'none');
  assert.equal(fs.existsSync(b.root), false);
});

test('only what was agreed to and what this version names gets in; a failed update keeps the old one', async t => {
  const b = bench(t);
  const good = b.release('export const n = 1;\n');
  await b.install(good);
  await assert.rejects(b.install(good, { seen: 'other' }), /内容变了/);
  const later = b.release('export const n = 2;\n');
  await assert.rejects(b.install({ ...later, commit: good.commit.replace(/^./, c => (c === 'a' ? 'b' : 'a')) }), /不一样/);
  await assert.rejects(b.install(b.release('export const = ;\n')), /不完整/);
  await assert.rejects(b.install({ ...b.release('export const n = 3;\n'), files: ['missing.mjs'] }), /不完整/);
  await assert.rejects(b.install(later, { fetch: async () => { throw new Error('offline'); } }), /offline/);
  if (process.platform !== 'win32') await assert.rejects(b.install(b.release('export const n = 4;\n', r => fs.symlinkSync('/etc/hosts', path.join(r, 'x')))), /链接/);
  assert.match(fs.readFileSync(b.file, 'utf8'), /n = 1/);
  assert.deepEqual(fs.readdirSync(b.root), ['demo']);
});

test('a part that came with the program is neither replaced nor removed', async t => {
  const b = bench(t);
  const x = b.release('export const n = 1;\n');
  fs.mkdirSync(path.join(b.root, 'demo'), { recursive: true });
  fs.writeFileSync(b.file, '// mine\n');
  assert.equal(b.state(x).state, 'own');
  await assert.rejects(b.install(x), /跟着程序来的/);
  await assert.rejects(removeExtension('demo', { catalog: [x], root: b.root }), /跟着程序来的/);
  assert.equal(fs.readFileSync(b.file, 'utf8'), '// mine\n');
});

test('a part that does not fit this version leaves the program running without it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ext-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'odd'));
  fs.writeFileSync(path.join(root, 'odd', 'service.mjs'), "import { gone } from './nowhere.mjs';\n");
  fs.writeFileSync(path.join(root, 'odd', 'view.js'), '');
  assert.equal(await loadExtension('odd', 'service.mjs', root), null);
  assert.ok(extensionError('odd'));
  assert.equal(extensionFile('odd', 'view.js', root), null);
});
