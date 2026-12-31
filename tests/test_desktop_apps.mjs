import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadAdapters } from '../worker/adapters/index.mjs';
import { appClis, appsWithoutCli, hasVscodeCopilot, installAppCli, listDesktopApps, recommendClis } from '../worker/lib/desktop-apps.mjs';
import { FleetRunner } from '../worker/runner.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-apps-test-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

test('desktop apps are read from the menu entries of each system', () => {
  const d = tmpDir();
  try {
    fs.writeFileSync(path.join(d, 'cursor.desktop'), '[Desktop Entry]\nName=Grok Build\nExec=x\n[Desktop Action new]\nName=New Window\n');
    fs.writeFileSync(path.join(d, 'url.desktop'), '[Desktop Entry]\nName=WorkBuddy\nNoDisplay=true\n');
    fs.mkdirSync(path.join(d, 'Grok Build'));
    fs.writeFileSync(path.join(d, 'Grok Build', 'Grok Build.lnk'), '');
    fs.writeFileSync(path.join(d, '豆包.lnk'), '');
    fs.mkdirSync(path.join(d, 'Antigravity.app'));
    const on = platform => listDesktopApps({ platform, folders: [d, path.join(d, 'missing')] }).sort();
    assert.deepEqual(on('linux'), ['Grok Build']);
    assert.deepEqual(on('win32'), ['Grok Build', '豆包']);
    assert.deepEqual(on('darwin'), ['Antigravity']);
  } finally { drop(d); }
});

test('Copilot inside VS Code counts, VS Code alone does not', () => {
  const d = tmpDir();
  try {
    const on = () => hasVscodeCopilot({ platform: 'win32', home: d, env: { APPDATA: path.join(d, 'roaming') } });
    fs.mkdirSync(path.join(d, '.vscode', 'extensions', 'ms-python.python-1.0'), { recursive: true });
    assert.equal(on(), false);
    fs.mkdirSync(path.join(d, 'roaming', 'Code', 'User', 'globalStorage', 'github.copilot-chat'), { recursive: true });
    assert.equal(on(), true);
    const [r] = recommendClis({ apps: ['Visual Studio Code', 'VS Code 里的 GitHub Copilot'], hasCli: () => false, platform: 'win32' });
    assert.deepEqual([r.id, r.command], ['copilot', 'npm install -g @github/copilot']);
  } finally { drop(d); }
});

test('only an app without its command line is recommended', () => {
  const ids = (apps, have = [], disabledClis = []) => recommendClis({ apps, hasCli: n => have.includes(n), disabledClis, platform: 'linux' }).map(r => r.id).sort();
  assert.deepEqual(ids(['Cursor', 'WorkBuddy', '豆包工作']), ['doubao', 'grok-build', 'workbuddy']);
  assert.deepEqual(ids(['Grok Build'], ['cursor']), []);
  assert.deepEqual(ids(['Grok Build'], ['grok']), []);
  assert.deepEqual(ids(['WorkBuddy'], [], ['workbuddy']), []);
  // Microsoft's own Copilot app is not GitHub Copilot, and Grok Bot is not Grok Build.
  assert.deepEqual(ids(['Copilot', 'Microsoft Copilot', 'Grok Bot', 'Grok Build - URL Handler']), []);
  const [r] = recommendClis({ apps: ['Cursor'], hasCli: () => false, platform: 'win32' });
  assert.equal(r.app, 'Cursor');
  assert.match(r.command, /^irm https:\/\/x\.ai\//);
});

test('installing runs only the listed official command', async () => {
  for (const a of appClis()) for (const u of Object.values(a.script ?? {})) assert.match(u, /^https:\/\/(x\.ai|antigravity\.google)\/cli\//);
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    const out = args.indexOf('-o');
    if (cmd === 'curl') fs.writeFileSync(args[out + 1], calls.length > 2 ? '<html>' : '#!/bin/bash\n');
  };
  const opts = { platform: 'linux', home: '/h', exec, find: () => '/h/.local/bin/x' };
  await installAppCli('grok-build', opts);
  assert.deepEqual(calls.map(c => c[0]), ['curl', 'bash']);
  await assert.rejects(installAppCli('grok-build', opts), /不是安装程序/);
  assert.equal(calls.filter(c => c[0] === 'bash').length, 1);
  await installAppCli('workbuddy', opts);
  assert.ok(calls.at(-1)[1].includes('workbuddy-cli@1.5.0') && calls.at(-1)[1].includes('--prefix'));
  await assert.rejects(installAppCli('workbuddy', { ...opts, find: () => null }), /没找到命令/);
  await assert.rejects(installAppCli('rm -rf', opts), /没有这个命令行/);
});

test('a finished install is connected by itself, a failed one is reported', async () => {
  const d = tmpDir();
  try {
    const runner = new FleetRunner({ pcName: 't', dataDir: path.join(d, 'data'), projects: [], disabledClis: ['doubao'] }, { baseDir: d, configPath: path.join(d, 'worker.json') });
    runner.refreshDoctor = async () => ({ discoveredClis: [{ name: 'grok', displayName: 'Grok Build', binary: '/x/grok', args: ['-p', '{prompt}'] }] });
    runner.startCliInstall('grok-build', { install: async () => {} });
    assert.throws(() => runner.startCliInstall('workbuddy', { install: async () => {} }), /正在装另一个/);
    await runner._cliInstallJob;
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'my-adapters', 'grok.json'), 'utf8')).displayName, 'Grok Build');
    runner.startCliInstall('workbuddy', { install: async () => { throw new Error('网络不通'); } });
    await runner._cliInstallJob;
    const st = runner.getEnvironmentStatus();
    assert.deepEqual([st.installingCli, st.cliInstallFailed.error], [null, '网络不通']);
    assert.throws(() => runner.startCliInstall('doubao', { install: async () => {} }), /已停用/);
  } finally { drop(d); }
});

test('a saved path that is gone or is the desktop app gives way to the installed command', { skip: process.platform === 'win32' }, async () => {
  const d = tmpDir();
  const oldPath = process.env.PATH;
  try {
    const app = path.join(d, 'app');
    fs.mkdirSync(path.join(app, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(app, 'resources', 'app.asar'), '');
    fs.mkdirSync(path.join(d, 'bin'));
    for (const f of [path.join(app, 'af-buddy'), path.join(d, 'bin', 'af-buddy')]) fs.writeFileSync(f, '#!/bin/sh\necho 1.0\n', { mode: 0o755 });
    process.env.PATH = `${path.join(d, 'bin')}:${oldPath}`;
    fs.writeFileSync(path.join(d, 'af-buddy.json'), JSON.stringify({ name: 'af-buddy', binaries: [path.join(app, 'af-buddy')], args: ['{prompt}'] }));
    const adapter = (await loadAdapters({ customAdaptersDir: d })).get('af-buddy');
    assert.equal(adapter.detect().bin, path.join(d, 'bin', 'af-buddy'));
    assert.deepEqual(appsWithoutCli(['grok bot', '微信']), ['Grok Bot']);
  } finally { process.env.PATH = oldPath; drop(d); }
});

test('a tool saved as Cursor shows its new name, a name the user chose stays', async () => {
  const d = tmpDir();
  try {
    const save = displayName => fs.writeFileSync(path.join(d, 'cursor.json'), JSON.stringify({ name: 'cursor', displayName, binaries: ['cursor-agent'] }));
    const shown = async () => (await loadAdapters({ customAdaptersDir: d })).get('cursor').displayName;
    save('Cursor Agent');
    assert.equal(await shown(), 'Grok Build');
    save('我的 Cursor');
    assert.equal(await shown(), '我的 Cursor');
  } finally { drop(d); }
});
