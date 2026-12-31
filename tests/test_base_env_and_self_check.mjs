import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { BASE_TOOLS, checkBaseEnv, installBaseEnv } from '../worker/lib/base-env.mjs';
import { ensureLocalBinOnPath } from '../worker/lib/platform.mjs';
import { loadSelfChecks, readSelfCheckReport, runSelfCheck, solidPng } from '../worker/lib/self-check.mjs';
import { FleetRunner } from '../worker/runner.mjs';

const WIN = process.platform === 'win32';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-env-test-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

test('base tools are pinned to official releases with a checksum', () => {
  for (const t of BASE_TOOLS) {
    for (const [url, size, sha] of Object.values(t.files ?? {})) {
      assert.match(url, /^https:\/\/github\.com\/(git-lfs|cli|BurntSushi)\/[^/]+\/releases\/download\//);
      assert.ok(size > 1e6 && size < 5e7);
      assert.match(sha, /^[0-9a-f]{64}$/);
    }
  }
  const r = checkBaseEnv({ platform: 'win32', arch: 'x64', find: () => null });
  assert.equal(r.items.some(i => i.id === 'bwrap'), false);
  assert.match(r.items.find(i => i.id === 'git').command, /winget/);
  assert.equal(r.items.find(i => i.id === 'gh').auto, true);
  assert.equal(checkBaseEnv({ platform: 'darwin', arch: 'arm64', find: () => null }).items.find(i => i.id === 'gh').command, 'brew install gh');
});

test('env install unpacks only a verified file, and a wrong checksum installs nothing', async () => {
  const dir = tmpDir();
  try {
    const exe = WIN ? 'toolx.exe' : 'toolx';
    fs.mkdirSync(path.join(dir, 'pkg', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkg', 'bin', exe), 'hello');
    execFileSync('tar', ['-czf', 'pkg.tar.gz', 'pkg'], { cwd: dir });
    const archive = path.join(dir, 'pkg.tar.gz');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    const binDir = path.join(dir, 'bin');
    const find = name => (fs.existsSync(path.join(binDir, WIN ? `${name}.exe` : name)) ? name : null);
    const opts = hash => ({
      tools: [{ id: 'toolx', label: 'X', why: 'x', files: { 'linux-x64': ['https://example.com/pkg.tar.gz', 2e6, hash] } }],
      platform: 'linux', arch: 'x64', binDir, find,
      fetchFile: async (_url, dest) => fs.copyFileSync(archive, dest),
    });
    const bad = await installBaseEnv(opts('0'.repeat(64)));
    assert.match(bad.failed[0].error, /校验值/);
    assert.equal(fs.existsSync(binDir), false);
    const good = await installBaseEnv(opts(sha));
    assert.deepEqual([good.installed, good.failed, good.ok], [['toolx'], [], true]);
    assert.equal(fs.readFileSync(path.join(binDir, exe), 'utf8'), 'hello');
    assert.deepEqual(fs.readdirSync(binDir), [exe]);
    const again = await installBaseEnv(opts(sha));
    assert.deepEqual(again.installed, []);
  } finally {
    drop(dir);
  }
});

test('installBaseEnv respects ids filter and installers default to lean base install', async () => {
  const dir = tmpDir();
  try {
    const binDir = path.join(dir, 'bin');
    const makeArchive = name => {
      const sub = path.join(dir, `src-${name}`);
      fs.mkdirSync(sub, { recursive: true });
      const exe = WIN ? `${name}.exe` : name;
      fs.writeFileSync(path.join(sub, exe), name);
      const out = path.join(dir, `${name}.tar.gz`);
      execFileSync('tar', ['-czf', out, '-C', sub, exe]);
      return [out, crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex')];
    };
    const [a1, h1] = makeArchive('toola');
    const [a2, h2] = makeArchive('toolb');
    const files = { 'https://example.com/a.tar.gz': a1, 'https://example.com/b.tar.gz': a2 };
    const find = name => (fs.existsSync(path.join(binDir, WIN ? `${name}.exe` : name)) ? name : null);
    const out = await installBaseEnv({
      tools: [
        { id: 'toola', label: 'A', why: 'a', files: { 'linux-x64': ['https://example.com/a.tar.gz', 1e6, h1] } },
        { id: 'toolb', label: 'B', why: 'b', files: { 'linux-x64': ['https://example.com/b.tar.gz', 1e6, h2] } },
      ],
      ids: ['toolb'],
      platform: 'linux', arch: 'x64', binDir, find,
      fetchFile: async (url, dest) => fs.copyFileSync(files[url], dest),
    });
    assert.deepEqual(out.installed, ['toolb']);
    assert.equal(find('toola'), null);
    assert.equal(find('toolb'), 'toolb');

    const sh = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf8');
    assert.match(sh, /--with-tools/);
    assert.match(sh, /WITH_TOOLS="\$\{AGENT_FLEET_WITH_TOOLS:-0\}"/);
    assert.match(sh, /if \[ "\$WITH_TOOLS" = "1" \]/);
    const ps1 = fs.readFileSync(new URL('../scripts/install.ps1', import.meta.url), 'utf8');
    assert.match(ps1, /\[switch\]\$WithTools/);
    assert.match(ps1, /if \(\$WithTools\)/);
  } finally {
    drop(dir);
  }
});

test('~/.local/bin is added to PATH once', () => {
  const env = { PATH: ['/a', '/b'].join(path.delimiter) };
  ensureLocalBinOnPath('/c', env);
  ensureLocalBinOnPath('/c', env);
  assert.equal(env.PATH, ['/a', '/b', '/c'].join(path.delimiter));
});

test('self-check answers with a known truth are verified, the rest is cleaned up', () => {
  const png = solidPng([1, 2, 3], 2);
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  const idat = png.indexOf('IDAT');
  assert.deepEqual([...zlib.inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)))], [0, 1, 2, 3, 1, 2, 3, 0, 1, 2, 3, 1, 2, 3]);
  assert.equal(readSelfCheckReport('nope', { token: 'a', color: 'red' }), null);
  const r = readSelfCheckReport({
    commandOutput: 'made up', imageColor: 'Red', abilities: { web: 'yes', browser: '没试', makeImage: '不能' },
    missing: [{ name: 'git-lfs', why: 'x'.repeat(900) }, null, 'uv'], desktopApps: [{ name: '豆包', version: 1 }], skills: 'x',
  }, { token: 'abc', color: 'red' });
  assert.deepEqual(r.abilities, { files: 'yes', commands: 'no', web: 'yes', seeImage: 'yes', makeImage: 'no', browser: 'untested' });
  assert.deepEqual([r.missing.length, r.missing[0].why.length, r.missing[1].name, r.skills], [2, 200, 'uv', []]);
});

function fakeAi(dir, body) {
  const script = path.join(dir, 'fake-ai.mjs');
  fs.writeFileSync(script, body);
  const adapters = path.join(dir, 'my-adapters');
  fs.mkdirSync(adapters, { recursive: true });
  fs.writeFileSync(path.join(adapters, 'fakeai.json'), JSON.stringify({ name: 'fakeai', displayName: 'Fake AI', binaries: [process.execPath], args: [script, '{prompt}'] }));
  return { pc: 'pc-test', projects: [], useBwrap: false, customAdaptersDir: adapters, dataDir: path.join(dir, 'data'), ui: { enabled: false } };
}

test('an AI checks itself in the background and its report is kept', async () => {
  const dir = tmpDir();
  try {
    const config = fakeAi(dir, `
      import fs from 'node:fs';
      import { execFileSync } from 'node:child_process';
      const out = execFileSync(process.execPath, ['probe.mjs'], { encoding: 'utf8' });
      if (!process.argv[2].startsWith('自查 pc-test fakeai')) process.exit(3);
      if (!fs.existsSync('probe.png')) process.exit(4);
      fs.writeFileSync('selfcheck.json', JSON.stringify({ commandOutput: out, imageColor: 'cannot', abilities: { web: 'yes' }, missing: [{ name: 'uv', why: '装依赖' }], summary: '能用' }));
    `);
    const runner = new FleetRunner(config, { baseDir: dir, configPath: path.join(dir, 'worker.json') });
    assert.equal(runner.getEnvironmentStatus().ready, false);
    await runner.refreshDoctor();
    const st = runner.startSelfCheck({ names: ['fakeai'] });
    assert.equal(st.running, 'fakeai');
    for (let i = 0; i < 200 && runner.getEnvironmentStatus().running; i += 1) await new Promise(r => setTimeout(r, 50));
    const rep = runner.getEnvironmentStatus().reports.fakeai;
    assert.equal(rep.ok, true, JSON.stringify(rep));
    assert.deepEqual([rep.abilities.commands, rep.abilities.seeImage, rep.missing[0].name], ['yes', 'no', 'uv']);
    assert.equal(runner.startSelfCheck({ names: ['fakeai'], onlyNew: true }).running, null);
    assert.throws(() => runner.startSelfCheck({ names: ['nobody'] }), /没有这个能用的/);
  } finally {
    drop(dir);
  }
});

test('an AI that hands in nothing is reported as not done', async () => {
  const dir = tmpDir();
  try {
    const config = fakeAi(dir, 'console.log("done!")');
    const dataDir = config.dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    const rep = await runSelfCheck('fakeai', config, { baseDir: dir, dataDir });
    assert.equal(rep.ok, false);
    assert.match(rep.error, /没有交出结果/);
    assert.equal(loadSelfChecks(dataDir).fakeai.ok, false);
  } finally {
    drop(dir);
  }
});
