import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { probeVersion } from '../worker/adapters/base.mjs';
import { explainInstallError, installAppCli } from '../worker/lib/desktop-apps.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import { IS_WIN, realProgram, serviceRuns, spawnProcess, writeAutoStartFile } from '../worker/lib/platform.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-win-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
// What `npm install -g` writes on Windows, word for word.
const shim = js => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${js}" %*`, ''].join('\r\n');

function put(d, name, text) {
  const f = path.join(d, ...name.split('\\'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
}

test('an npm .cmd is started as the program it points at', () => {
  const d = tmpDir();
  try {
    const js = put(d, 'node_modules\\@x\\tool\\run.cjs', '');
    const cmd = put(d, 'tool.cmd', shim('node_modules\\@x\\tool\\run.cjs'));
    assert.deepEqual(realProgram(cmd, ['-p', 'a & b'], { win: true }), [process.execPath, [js, '-p', 'a & b']]);
    assert.deepEqual(realProgram('tool', ['x'], { win: true, find: () => cmd }), [process.execPath, [js, 'x']]);
    assert.deepEqual(realProgram(cmd, ['x'], { win: false }), [cmd, ['x']]);
    // The bash that Windows finds first only offers to install Linux, and good work would count as "tests failed".
    const git = 'C:\\Git\\bin';
    assert.deepEqual(realProgram('bash', ['-c', 'npm test'], { win: true, find: () => 'C:\\Windows\\System32\\bash.exe', bashDir: () => git }), [`${git}\\bash.exe`, ['-c', 'npm test']]);
    assert.deepEqual(realProgram('bash', ['x'], { win: true, find: () => 'D:\\own\\bash.exe', bashDir: () => '' }), ['D:\\own\\bash.exe', ['x']]);
    assert.deepEqual(realProgram('C:\\a\\git.exe', ['x'], { win: true }), ['C:\\a\\git.exe', ['x']]);

    const exe = put(d, 'node_modules\\y\\bin\\y.exe', '');
    assert.deepEqual(realProgram(put(d, 'y.cmd', '@ECHO off\r\n"%~dp0\\node_modules\\y\\bin\\y.exe"   %*\r\n'), ['x'], { win: true }), [exe, ['x']]);

    const npm = put(d, 'node_modules\\npm\\bin\\npm-cli.js', '');
    const npmCmd = put(d, 'npm.cmd', 'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n');
    assert.deepEqual(realProgram(npmCmd, ['test'], { win: true })[1], [npm, 'test']);

    assert.throws(() => realProgram(put(d, 'odd.cmd', 'echo %*'), [], { win: true }), /不能直接启动/);
    assert.throws(() => realProgram(put(d, 'gone.cmd', shim('node_modules\\gone.js')), [], { win: true }), /不能直接启动/);
  } finally { drop(d); }
});

test('Windows really starts it, and a long prompt arrives untouched', { skip: !IS_WIN }, async () => {
  const d = tmpDir();
  try {
    put(d, 'node_modules\\t\\run.cjs', 'console.log(JSON.stringify(process.argv.slice(2)))');
    const cmd = put(d, 't.cmd', shim('node_modules\\t\\run.cjs'));
    const args = ['-p', '第一行\n"第二行" & echo %PATH% ^ | > x', 'y'.repeat(12_000)];
    const r = await spawnProcess(cmd, args, { cwd: os.tmpdir(), env: process.env });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), args);
    assert.equal(probeVersion(cmd), '["--version"]');
    assert.equal((await spawnProcess('npm', ['--version'], { cwd: os.tmpdir(), env: process.env })).code, 0);
  } finally { drop(d); }
});

test('a failed download says which site and what to open', async () => {
  const url = 'https://x.ai/cli/unified/install.ps1';
  assert.match(explainInstallError('下载不了安装程序', url), /连不上 x\.ai.*系统代理/);
  assert.match(explainInstallError('The operation has timed out.', url), /系统代理/);
  assert.equal(explainInstallError('install.ps1: signature is not valid', url), 'install.ps1: signature is not valid');
  assert.equal(explainInstallError('timeout'), 'timeout');
  let script = '';
  const exec = async (_cmd, args) => { script = args.at(-1); throw new Error('下载不了安装程序'); };
  await assert.rejects(installAppCli('grok-build', { platform: 'win32', exec }), /连不上 x\.ai/);
  assert.ok(script.includes(url));
});

test('Windows PowerShell accepts the install script and stops with the plain sentence', { skip: !IS_WIN }, async () => {
  let args;
  await installAppCli('grok-build', { platform: 'win32', exec: async (_c, a) => { args = a; throw new Error('x'); } }).catch(() => {});
  const at = url => [...args.slice(0, -1), args.at(-1).replace('https://x.ai/cli/unified/install.ps1', url)];
  const r = await spawnProcess('powershell.exe', at('http://127.0.0.1:9/none'), { cwd: os.tmpdir(), env: process.env, timeoutMs: 60_000 });
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /下载不了安装程序/);
});

test('the reply of a long run is still found when megabytes of tool calls follow it', async () => {
  const script = "console.log('[cli-chat] {}'); console.log(JSON.stringify({ result: { content: '结果：做好了' }, tool_calls: Array(400).fill('x'.repeat(5000)) }))";
  const r = await spawnProcess(process.execPath, ['-e', script], { cwd: os.tmpdir(), env: process.env });
  assert.ok(r.stdout.length > 2_000_000);
  assert.equal(doubao.parseOutput(r.stdout).summary, '结果：做好了');
});

test('auto-start files preserve non-ASCII Windows paths with UTF-16 LE BOM and serviceRuns reads both formats', () => {
  const d = tmpDir();
  try {
    const cfg = 'C:\\Users\\张三\\.agent-fleet\\worker.json';
    const vbs = path.join(d, 'AgentFleetWorker.vbs');
    const content = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """C:\\Users\\张三\\node.exe"" ""C:\\Users\\张三\\.agent-fleet\\bin\\agent-fleet.mjs"" up --config ""${cfg}""", 0, False\r\n`;
    writeAutoStartFile({ platform: 'win32', filePath: vbs, content });
    const buf = fs.readFileSync(vbs);
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xfe);
    assert.equal(buf.subarray(2).toString('utf16le'), content);
    assert.equal(serviceRuns(cfg, vbs), true);
    assert.equal(serviceRuns('C:\\Users\\李四\\.agent-fleet\\worker.json', vbs), false);

    const legacy = path.join(d, 'legacy.service');
    fs.writeFileSync(legacy, `ExecStart=/usr/bin/node /app/bin/agent-fleet.mjs up --config ${cfg}\n`, 'utf8');
    assert.equal(serviceRuns(cfg, legacy), true);

    const unit = path.join(d, 'agent-fleet.service');
    writeAutoStartFile({ platform: 'linux', filePath: unit, content: 'ExecStart=/home/张三/node\n' });
    const ubuf = fs.readFileSync(unit);
    assert.ok(!(ubuf[0] === 0xff && ubuf[1] === 0xfe));
    assert.equal(ubuf.toString('utf8'), 'ExecStart=/home/张三/node\n');
  } finally { drop(d); }
});
