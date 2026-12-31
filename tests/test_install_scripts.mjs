// The portable Node.js in the installers: checked against the official list, tried, and only then switched to.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const between = (text, from, to) => {
  const [a, b] = [text.indexOf(from), text.indexOf(to)];
  assert.ok(a >= 0 && b > a, `${from} … ${to}`);
  return text.slice(a, b);
};

test('install.sh: a wrong, unchecked or broken Node.js never replaces the old one', { skip: WIN }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-inst-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const functions = between(fs.readFileSync(path.join(ROOT, 'scripts/install.sh'), 'utf8'), 'has_cmd() {', 'ensure_git() {');
  const web = path.join(tmp, 'web');
  const dir = path.join(tmp, 'node');
  const pack = (name, script) => {
    const src = path.join(tmp, name);
    fs.mkdirSync(path.join(src, 'top', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'top', 'bin', 'node'), script, { mode: 0o755 });
    const out = path.join(tmp, `${name}.tar.gz`);
    execFileSync('tar', ['-czf', out, '-C', src, 'top']);
    return out;
  };
  const good = pack('good', `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const broken = pack('broken', '#!/bin/sh\nexit 1\n');
  const install = ({ version = '99.1.0', official, mirror, sums, extra = '', call = 'install_portable_node' }) => {
    fs.rmSync(web, { recursive: true, force: true });
    fs.mkdirSync(web);
    if (official) fs.copyFileSync(official, path.join(web, 'nodejs.org'));
    if (mirror) fs.copyFileSync(mirror, path.join(web, 'npmmirror.com'));
    if (sums) fs.writeFileSync(path.join(web, 'sums'), `${sums}  node-v${version}-darwin-arm64.tar.gz\n`);
    const script = `set -euo pipefail
OS_NAME=Darwin; ARCH_RAW=arm64; NODE_LTS_VER=${version}; NODE_INSTALL_DIR='${dir}'
${functions}
fetch() {
  local host; host="$(echo "$1" | cut -d/ -f3)"
  case "$1" in *SHASUMS256.txt) cat '${web}/sums' ;; *) cp "${web}/$host" "$2" ;; esac
} 2>/dev/null
${extra}
${call}`;
    return spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30_000 });
  };
  const old = () => fs.readFileSync(path.join(dir, 'mine'), 'utf8');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'mine'), 'old');

  const refused = {
    'pinned version, other content': { version: '22.14.0', official: good, mirror: good },
    'both sources wrong': { official: broken, mirror: broken, sums: sha(good) },
    'no official list': { official: good, mirror: good },
    'right checksum, does not run': { official: broken, sums: sha(broken) },
  };
  for (const [name, o] of Object.entries(refused)) {
    const r = install(o);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, /ERROR/, name);
    assert.equal(old(), 'old', name);
    assert.deepEqual(fs.readdirSync(tmp).filter(f => f.startsWith('node')), ['node'], name);
  }

  const stuck = install({ official: good, sums: sha(good), extra: 'mv() { case "$1" in *.new-*) return 1 ;; *) command mv "$@" ;; esac; }' });
  assert.notEqual(stuck.status, 0);
  assert.equal(old(), 'old', 'put back when the last step fails');

  const r = install({ official: broken, mirror: good, sums: sha(good) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /nodejs\.org.* does not match/);
  assert.equal(spawnSync(path.join(dir, 'bin', 'node'), ['-v'], { encoding: 'utf8' }).stdout.trim(), process.version);
  const kept = fs.readdirSync(tmp).find(f => f.startsWith('node.old-'));
  assert.equal(fs.readFileSync(path.join(tmp, kept, 'mine'), 'utf8'), 'old');

  // The way the installer gets there on a computer without Node.js, and that it goes on afterwards.
  fs.rmSync(dir, { recursive: true });
  const whole = install({
    official: good, sums: sha(good), call: 'ensure_node; echo "went on with $NODE_BIN"',
    extra: `has_cmd() { [ "$1" != brew ] && command -v "$1" >/dev/null 2>&1; }; find_existing_node() { [ -x '${dir}/bin/node' ] && echo '${dir}/bin/node'; }`,
  });
  assert.equal(whole.status, 0, whole.stderr);
  assert.match(whole.stdout, /went on with .*node\/bin\/node/);
});

test('install.ps1: the same on Windows', { skip: !WIN }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-inst-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
  const text = fs.readFileSync(path.join(ROOT, 'scripts/install.ps1'), 'utf8');
  const functions = between(text, 'function Test-NodeOk(', 'function Find-ExistingNode') + between(text, '# Checksums of the default version', 'function Ensure-Node');
  const dir = path.join(tmp, 'node');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'mine'), 'old');
  fs.mkdirSync(path.join(tmp, 'src', 'top'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(tmp, 'src', 'top', 'node.exe'));
  fs.mkdirSync(path.join(tmp, 'temp'));
  const q = p => `'${p.replaceAll("'", "''")}'`;
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$NodeLtsVer = '99.1.0'; $NodeDir = ${q(dir)}; $env:TEMP = ${q(path.join(tmp, 'temp'))}
function Add-UserPath([string]$Dir) { }
${functions}
$good = ${q(path.join(tmp, 'good.zip'))}; $bad = ${q(path.join(tmp, 'bad.zip'))}
Compress-Archive -Path ${q(path.join(tmp, 'src', 'top'))} -DestinationPath $good -CompressionLevel NoCompression
Set-Content -Path $bad -Value 'not the file'
$script:sums = ''; $script:files = @{}
function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec) {
  if ($Uri -like '*SHASUMS256.txt') { return @{ Content = $script:sums } }
  Copy-Item $script:files[([uri]$Uri).Host] $OutFile
}
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$list = (Get-Sha256 $good) + "  node-v99.1.0-win-$arch.zip" + [char]10
Write-Output "0=$(Get-Sha256 ${q(process.execPath)})"
function Attempt($sums, $a, $b) {
  $script:sums = $sums; $script:files = @{ 'nodejs.org' = $a; 'npmmirror.com' = $b }
  try { Install-PortableNode; 'installed' } catch { "refused ($_)" }
}
Write-Output "1=$(Attempt $list $bad $bad) $(Test-Path ${q(path.join(dir, 'mine'))})"
Write-Output "2=$(Attempt '' $good $good) $(Test-Path ${q(path.join(dir, 'mine'))})"
Write-Output "3=$(Attempt $list $bad $good) $(Test-Path ${q(path.join(dir, 'node.exe'))})"`;
  const file = path.join(tmp, 'run.ps1');
  fs.writeFileSync(file, `\ufeff${script}`);
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 120_000 });
  assert.ok(r.stdout.includes(`0=${sha(process.execPath)}`), r.stdout + r.stderr);
  assert.match(r.stdout, /1=refused .*True/, r.stdout + r.stderr);
  assert.match(r.stdout, /2=refused .*True/, r.stdout + r.stderr);
  assert.match(r.stdout, /3=installed True/, r.stdout + r.stderr);
  assert.ok(fs.readdirSync(tmp).some(f => f.startsWith('node.old-')));
  assert.deepEqual(fs.readdirSync(tmp).filter(f => f.startsWith('node.new-')), [], 'nothing half unpacked is left');
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'temp')), [], 'no download is left');
});

test('install.ps1 writes soloyard.cmd without ASCII truncation for non-ASCII paths', () => {
  const text = fs.readFileSync(path.join(ROOT, 'scripts/install.ps1'), 'utf8');
  assert.match(text, /Write-CmdShim\s+-Path\s+\$ShimPath\s+-NodePath\s+\$NodeExe\s+-AppDir\s+\$InstallDir/);
  assert.doesNotMatch(text, /Set-Content\s+-Path\s+\$ShimPath\s+-Encoding\s+ASCII/);
  assert.match(text, /%USERPROFILE%/);
  assert.match(text, /chcp 65001 >nul/);
  assert.match(text, /UTF8Encoding\(\$false\)/);
});

test('install.ps1: soloyard.cmd runs from Chinese user and custom paths on Windows', { skip: !WIN }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-shim-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 }));
  const text = fs.readFileSync(path.join(ROOT, 'scripts/install.ps1'), 'utf8');
  const functions = between(text, 'function Format-CmdPath(', 'Write-Host "==> Checking prerequisites');
  const userHome = path.join(tmp, '张三');
  const app1 = path.join(userHome, '.agent-fleet');
  const entry1 = path.join(app1, 'bin', 'agent-fleet.mjs');
  const customDir = path.join(tmp, '工具');
  const entry2 = path.join(customDir, 'bin', 'agent-fleet.mjs');
  for (const e of [entry1, entry2]) {
    fs.mkdirSync(path.dirname(e), { recursive: true });
    fs.writeFileSync(e, 'console.log("OK:" + process.argv.slice(2).join(","))');
  }
  const shim1 = path.join(tmp, 'soloyard-home.cmd');
  const shim2 = path.join(tmp, 'soloyard-custom.cmd');
  const q = p => `'${p.replaceAll("'", "''")}'`;
  const script = `$ErrorActionPreference = 'Stop'
$env:USERPROFILE = ${q(userHome)}
${functions}
Write-CmdShim -Path ${q(shim1)} -NodePath ${q(process.execPath)} -AppDir ${q(app1)}
Write-CmdShim -Path ${q(shim2)} -NodePath ${q(process.execPath)} -AppDir ${q(customDir)}`;
  const psFile = path.join(tmp, 'run.ps1');
  fs.writeFileSync(psFile, `\ufeff${script}`);
  const gen = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(gen.status, 0, gen.stdout + gen.stderr);
  assert.match(fs.readFileSync(shim1, 'utf8'), /%USERPROFILE%\\\.agent-fleet\\bin\\agent-fleet\.mjs/);
  assert.match(fs.readFileSync(shim2, 'utf8'), /chcp 65001 >nul/);

  const env = { ...process.env, USERPROFILE: userHome };
  const r1 = spawnSync('cmd.exe', ['/c', shim1, 'version'], { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /OK:version/);

  const r2 = spawnSync('cmd.exe', ['/c', shim2, 'doctor'], { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /OK:doctor/);
});
