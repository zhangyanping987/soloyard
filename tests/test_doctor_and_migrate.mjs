import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import aider from '../worker/adapters/aider.mjs';
import { defaultClassifyError } from '../worker/adapters/base.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import { parseRetryAfterMs } from '../worker/lib/retry-time.mjs';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { loadAdapters } from '../worker/adapters/index.mjs';
import { getCliLoginMeta } from '../worker/lib/cli-auth.mjs';
import { clearSmokeRecord, runDoctor, smokeTestCli } from '../worker/lib/doctor.mjs';
import { migrateFromPollDir } from '../worker/lib/migrate.mjs';
import { getSandboxCapability, hasBwrap, wrapSandbox } from '../worker/lib/platform.mjs';

test('doctor --json detects environment and declarative custom JSON adapters', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-doc-'));
  try {
    const customDir = path.join(tmp, 'my-adapters');
    fs.mkdirSync(customDir);
    fs.writeFileSync(path.join(customDir, 'demo-node.json'), JSON.stringify({
      name: 'demo-node',
      displayName: 'Demo Node CLI',
      binaries: ['node'],
      versionArgs: ['--version'],
      args: ['-e', '{prompt}'],
    }));

    const adapters = await loadAdapters({ customAdaptersDir: customDir });
    assert.ok(adapters.has('demo-node'));
    const built = adapters.get('demo-node').buildCommand({ bin: 'node', prompt: 'console.log(1)' });
    assert.deepEqual(built.args, ['-e', 'console.log(1)']);

    const report = await runDoctor({ customAdaptersDir: customDir });
    assert.ok(Array.isArray(report.clis));
    assert.ok(report.clis.some(c => c.name === 'demo-node' && c.installed));

    // Version lock mismatch test
    const locked = createDeclarativeAdapter({
      name: 'locked',
      binaries: ['node'],
      expectedVersion: 'v999.999.999',
    });
    const det = locked.detect();
    assert.equal(locked.checkAuth(det).status, 'version_mismatch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migrateFromPollDir converts legacy poll configs read-only including subdirs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mig-'));
  try {
    const watchDir = path.join(tmp, 'watch-r2');
    fs.mkdirSync(watchDir);
    execFileSync('git', ['-C', watchDir, 'init', '-q']);
    execFileSync('git', ['-C', watchDir, 'remote', 'add', 'origin', 'https://github.com/acme/r2.git']);

    fs.mkdirSync(path.join(tmp, 'sub'));
    fs.writeFileSync(path.join(tmp, 'node.json'), JSON.stringify({ repo: 'o/r1', watch: '/w', pc: 'demo-pc' }));
    fs.writeFileSync(path.join(tmp, 'sub', 'worker.json'), JSON.stringify({
      repo: 'r2',
      watch: watchDir,
      who: ['dev-1'],
      onlyNamed: true,
      work: '/work/r2',
      command: ['/usr/bin/mycli', '-C', '/work/r2', '-p', '{prompt}'],
    }));
    const res = migrateFromPollDir(tmp);
    assert.equal(res.workerConfig.pc, 'demo-pc');
    assert.equal(res.workerConfig.projects.length, 1);
    assert.equal(res.workerConfig.projects[0].repo, 'acme/r2');
    assert.equal(res.customAdapterHints.length, 1);
    assert.deepEqual(res.customAdapterHints[0].spec.args, ['-C', '{workdir}', '-p', '{prompt}']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('aider reports need_key when no API key is configured, and doctor passively discovers workbuddy-cli', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-disc-'));
  const origPath = process.env.PATH;
  const origHome = process.env.HOME;
  // On Windows the home folder and the installed apps are found through these.
  for (const k of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].filter(k => process.env[k])) {
    const old = process.env[k];
    process.env[k] = tmp;
    t.after(() => { process.env[k] = old; });
  }
  const savedKeys = {};
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'AZURE_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'COHERE_API_KEY']) {
    savedKeys[k] = process.env[k];
    delete process.env[k];
  }
  try {
    process.env.HOME = tmp;
    const auth = aider.checkAuth({ installed: true, bin: '/fake/aider' });
    assert.equal(auth.status, 'need_key');

    // Absent -> not discovered, also on a computer that does have it
    const hasIt = dir => { try { return fs.readdirSync(dir).some(f => /^(workbuddy|codebuddy)/i.test(f)); } catch { return false; } };
    process.env.PATH = String(origPath ?? '').split(path.delimiter).filter(d => !hasIt(d)).join(path.delimiter);
    const emptyDoc = await runDoctor({});
    assert.ok(!emptyDoc.discoveredClis.some(d => d.name === 'workbuddy'));

    // Present in PATH -> passively discovered
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    const isWin = process.platform === 'win32';
    const wbBin = path.join(binDir, isWin ? 'workbuddy-cli.cmd' : 'workbuddy-cli');
    fs.writeFileSync(
      wbBin,
      isWin ? '@echo off\r\necho 1.5.0\r\n' : '#!/bin/sh\necho "1.5.0"\n',
      { mode: 0o755 }
    );
    process.env.PATH = `${binDir}${path.delimiter}${origPath ?? ''}`;
    const doc = await runDoctor({});
    const found = doc.discoveredClis.find(d => d.name === 'workbuddy');
    assert.ok(found);
    assert.equal(found.binary.toLowerCase(), wbBin.toLowerCase());
    if (!isWin) assert.equal(found.version, '1.5.0');
  } finally {
    process.env.PATH = origPath;
    process.env.HOME = origHome;
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smokeTestCli reports pass when mock CLI writes smoke.txt and fail with output tail on error', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-smoke-unit-'));
  try {
    const adDir = path.join(tmp, 'my-adapters');
    fs.mkdirSync(adDir);
    const okJs = path.join(tmp, 'ok-cli.mjs');
    const badJs = path.join(tmp, 'bad-cli.mjs');
    fs.writeFileSync(okJs, 'import fs from "node:fs";\nif (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nfs.writeFileSync("smoke.txt", "587\\n");\nconsole.log("587");\n');
    fs.writeFileSync(badJs, 'if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nconsole.error("invalid flag");\nprocess.exit(1);\n');
    fs.writeFileSync(path.join(adDir, 'okcli.json'), JSON.stringify({ name: 'okcli', displayName: 'OK CLI', binaries: [process.execPath], args: [okJs, '{prompt}'] }));
    fs.writeFileSync(path.join(adDir, 'badcli.json'), JSON.stringify({ name: 'badcli', displayName: 'Bad CLI', binaries: [process.execPath], args: [badJs, '{prompt}'] }));

    const dataDir = path.join(tmp, 'data');
    const okRes = await smokeTestCli('okcli', { dataDir, customAdaptersDir: adDir, useBwrap: false }, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.replyOk, true);
    assert.equal(okRes.fileWritten, true);

    const badRes = await smokeTestCli('badcli', { dataDir, customAdaptersDir: adDir, useBwrap: false }, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, 1);
    assert.match(badRes.outputTail, /invalid flag/);

    // Note: useBwrap=true masks /tmp with --tmpfs so mock binaries under /tmp are not visible inside bwrap;
    // bwrap allowlist/args behavior is verified explicitly in the dedicated bwrap test below.
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('error classification, doubao permission mode, and bwrap XDG_RUNTIME_DIR preservation', () => {
  assert.equal(
    defaultClassifyError('auth_unavailable: 等待后台业务期间账号会话已失效', 3).kind,
    'need_login'
  );
  assert.equal(
    defaultClassifyError('No auth type is selected. Please configure an auth type', 1).kind,
    'need_login'
  );
  assert.equal(
    defaultClassifyError('LLM not set, send "/login" to login', 1).kind,
    'need_login'
  );
  assert.equal(
    defaultClassifyError("ActionRequiredError: You're out of usage. Switch to Auto, or increase your limit to continue.", 1).kind,
    'quota_exceeded'
  );

  // Codex names the time it is back: wait until then, not a fixed hour
  const used = 'You’ve hit your usage limit. Upgrade to Pro (https://example.com/pro) or try again at 2:52 PM.';
  const limited = defaultClassifyError(used, 1);
  assert.equal(limited.kind, 'quota_exceeded');
  assert.ok(limited.cooldownMs > 0 && limited.cooldownMs <= 24 * 3600_000);
  const noon = new Date(2026, 11, 30, 12, 0).getTime();
  assert.equal(parseRetryAfterMs(used, noon), 172 * 60_000);
  assert.equal(parseRetryAfterMs('try again at 11:00 AM', noon), 23 * 3600_000);
  assert.equal(parseRetryAfterMs('try again at Jan 2nd, 2027 12:00 PM.', noon), 3 * 86_400_000);
  assert.equal(parseRetryAfterMs('Please try again in 1 day 2 hours 5 minutes.', noon), 93_900_000);
  assert.equal(parseRetryAfterMs('usage limit reached', noon), null);

  const built = doubao.buildCommand({ bin: 'doubao', prompt: 'hi', workdir: '/tmp/w' });
  assert.equal(built.args[built.args.indexOf('--output-format') + 1], 'stream-json');
  const lines = [
    '[cli-chat] {"level":"info","meta":{"conversation_id":"38460000000000001"}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","content":[{"text":"wrote file"}]}]}}',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"做好了"}]}}',
    '{"type":"result","subtype":"success","session_id":"38460000000000001","result":{"type":"text","content":"做好了"}}',
  ].join('\n');
  assert.deepEqual(doubao.parseOutput(lines, ''), { sessionId: '38460000000000001', summary: '做好了' });
  const pmIdx = built.args.indexOf('--permission-mode');
  assert.ok(pmIdx >= 0);
  assert.equal(built.args[pmIdx + 1], 'ask_risky');
  const open = doubao.buildCommand({ bin: 'doubao', prompt: 'hi', workdir: '/tmp/w', permissionMode: 'always_allow' });
  assert.equal(open.args[pmIdx + 1], 'always_allow');

  const capOff = getSandboxCapability(false);
  assert.equal(capOff.kind, 'env-only');
  assert.equal(capOff.osIsolated, false);

  if (hasBwrap()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-bwrap-'));
    const fakeCfg = path.join(os.homedir(), '.config');
    const fakeShare = path.join(os.homedir(), '.local', 'share');
    try {
      const wrapped = wrapSandbox('/bin/true', [], { workdir: tmp, useBwrap: true, extraConfigDirs: ['../evil', 'gh'] });
      assert.equal(wrapped.sandboxed, true);
      if (process.env.XDG_RUNTIME_DIR) {
        const xdg = process.env.XDG_RUNTIME_DIR;
        let hasXdgTmpfs = false;
        for (let i = 0; i < wrapped.args.length - 1; i++) {
          if (wrapped.args[i] === '--tmpfs' && wrapped.args[i + 1] === xdg) hasXdgTmpfs = true;
        }
        assert.equal(hasXdgTmpfs, false);
      }
      const hasTmpfs = target => wrapped.args.some((a, i) => a === '--tmpfs' && wrapped.args[i + 1] === target);
      const hasBind = target => wrapped.args.some((a, i) => a === '--bind' && wrapped.args[i + 1] === target);
      if (fs.existsSync(fakeCfg)) {
        assert.equal(hasTmpfs(fakeCfg), true);
        assert.equal(hasBind(path.join(fakeCfg, 'google-chrome')), false);
        assert.equal(hasBind(path.join(fakeCfg, 'gh')), false);
      }
      if (fs.existsSync(fakeShare)) {
        assert.equal(hasTmpfs(fakeShare), true);
        assert.equal(hasBind(path.join(fakeShare, 'keyrings')), false);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('smokeTestCli persists lastSmoke status labels and clearSmokeRecord removes stale entry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-smoke-cache-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const adDir = path.join(tmp, 'my-adapters');
    fs.mkdirSync(adDir);

    const codeJs = path.join(tmp, 'code-cli.mjs');
    const chatJs = path.join(tmp, 'chat-cli.mjs');
    const authJs = path.join(tmp, 'auth-cli.mjs');
    fs.writeFileSync(codeJs, 'import fs from "node:fs";\nif (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nfs.writeFileSync("smoke.txt", "587\\n");\nconsole.log("587");\n');
    fs.writeFileSync(chatJs, 'if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nconsole.log("587");\n');
    fs.writeFileSync(authJs, 'if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nconsole.error("LLM not set");\nprocess.exit(1);\n');

    fs.writeFileSync(path.join(adDir, 'codecli.json'), JSON.stringify({ name: 'codecli', displayName: 'Code CLI', binaries: [process.execPath], args: [codeJs, '{prompt}'] }));
    fs.writeFileSync(path.join(adDir, 'chatcli.json'), JSON.stringify({ name: 'chatcli', displayName: 'Chat CLI', binaries: [process.execPath], args: [chatJs, '{prompt}'] }));
    fs.writeFileSync(path.join(adDir, 'authcli.json'), JSON.stringify({ name: 'authcli', displayName: 'Auth CLI', binaries: [process.execPath], args: [authJs, '{prompt}'] }));

    const cfg = { dataDir, customAdaptersDir: adDir, useBwrap: false };
    const codeRes = await smokeTestCli('codecli', cfg, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(codeRes.kind, 'ready_code');
    assert.equal(codeRes.label, '可写代码');

    const chatRes = await smokeTestCli('chatcli', cfg, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(chatRes.kind, 'chat_only');
    assert.equal(chatRes.label, '仅对话');

    const authRes = await smokeTestCli('authcli', cfg, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(authRes.kind, 'need_login');
    assert.equal(authRes.label, '未登录');

    const doc = await runDoctor(cfg, { baseDir: tmp });
    assert.equal(doc.clis.find(c => c.name === 'codecli')?.lastSmoke?.label, '可写代码');
    assert.equal(doc.clis.find(c => c.name === 'chatcli')?.lastSmoke?.label, '仅对话');
    assert.equal(doc.clis.find(c => c.name === 'authcli')?.lastSmoke?.label, '未登录');

    clearSmokeRecord(dataDir, 'authcli');
    const docAfter = await runDoctor(cfg, { baseDir: tmp });
    assert.equal(docAfter.clis.find(c => c.name === 'authcli')?.lastSmoke, null);
    assert.equal(docAfter.clis.find(c => c.name === 'codecli')?.lastSmoke?.label, '可写代码');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getCliLoginMeta returns verified loginArgs and loginMode for qwen, kimi, doubao, aider', () => {
  const qwen = getCliLoginMeta('qwen');
  assert.deepEqual(qwen.loginArgs, ['auth', 'qwen-oauth']);
  assert.equal(qwen.loginMode, 'url');

  const kimi = getCliLoginMeta('kimi');
  assert.deepEqual(kimi.loginArgs, ['login', '--json']);
  assert.equal(kimi.loginMode, 'url');

  const doubao = getCliLoginMeta('doubao');
  assert.deepEqual(doubao.loginArgs, ['login', '--qr=png']);
  assert.equal(doubao.loginMode, 'qr');

  const aiderMeta = getCliLoginMeta('aider');
  assert.equal(aiderMeta.loginMode, 'key');
});

test('smokeTestCli drives a declarative protocol=acp adapter end-to-end with permission auto-approval', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acp-unit-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const adDir = path.join(tmp, 'my-adapters');
    fs.mkdirSync(adDir);

    const mockAcp = path.join(tmp, 'mock-acp.mjs');
    fs.writeFileSync(mockAcp, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

let cwd = process.cwd();
let promptMsgId = null;
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    cwd = msg.params?.cwd || cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mock-1' } });
  } else if (msg.method === 'session/prompt') {
    promptMsgId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-mock-1',
        options: [
          { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  } else if (msg.id === 99) {
    if (msg.result?.outcome?.optionId === 'allow-once') {
      fs.writeFileSync(path.join(cwd, 'smoke.txt'), '587');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '587' } },
        },
      });
      send({ jsonrpc: '2.0', id: promptMsgId, result: { stopReason: 'end_turn' } });
    } else {
      send({ jsonrpc: '2.0', id: promptMsgId, error: { code: -32000, message: 'denied' } });
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, { mode: 0o755 });

    fs.writeFileSync(path.join(adDir, 'mockacp.json'), JSON.stringify({
      name: 'mockacp',
      displayName: 'Mock ACP',
      protocol: 'acp',
      binaries: [process.execPath],
      args: [mockAcp],
    }));

    const res = await smokeTestCli('mockacp', { dataDir, customAdaptersDir: adDir, useBwrap: false }, { baseDir: tmp, timeoutMs: 10_000 });
    assert.equal(res.ok, true);
    assert.equal(res.fileWritten, true);
    assert.equal(res.replyOk, true);
    assert.equal(res.kind, 'ready_code');
    assert.equal(res.label, '可写代码');

    const doc = await runDoctor({ dataDir, customAdaptersDir: adDir }, { baseDir: tmp });
    const entry = doc.clis.find(c => c.name === 'mockacp');
    assert.equal(entry?.protocol, 'acp');
    assert.equal(entry?.lastSmoke?.label, '可写代码');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrapSandbox allows extraConfigDirs/extraShareDirs in ~/.local/share while blocking keyrings and traversal, and detectHardware exposes runtimeEnv', async () => {
  const { detectHardware, getSandboxCapability, wrapSandbox } = await import('../worker/lib/platform.mjs');
  const hw = detectHardware();
  assert.ok(['linux', 'wsl2', 'win32', 'darwin'].includes(hw.runtimeEnv));
  assert.equal(typeof hw.isWsl, 'boolean');
  assert.equal(typeof getSandboxCapability(true).runtimeEnv, 'string');

  if (process.platform !== 'linux' || !hw.bwrap) return;
  const home = os.homedir();
  const shareRoot = path.join(home, '.local', 'share');
  const customShare = path.join(shareRoot, 'af-test-extra-share-dir');
  fs.mkdirSync(customShare, { recursive: true });
  try {
    const wrapped = wrapSandbox('/bin/true', [], {
      workdir: os.tmpdir(),
      useBwrap: true,
      extraConfigDirs: ['../evil', 'gh', 'keyrings'],
      extraShareDirs: ['af-test-extra-share-dir', 'keyrings', '../bad'],
    });
    assert.equal(wrapped.sandboxed, true);
    const joined = wrapped.args.join(' ');
    assert.ok(joined.includes(customShare), 'expected custom ~/.local/share dir to be allowlisted');
    assert.ok(!joined.includes(`--bind ${path.join(shareRoot, 'keyrings')}`), 'keyrings must never be bound');
    assert.ok(!joined.includes('../evil'), 'traversal must be rejected');
    assert.ok(!joined.includes('../bad'), 'traversal must be rejected');
  } finally {
    fs.rmSync(customShare, { recursive: true, force: true });
  }
});

test('copilot built-in adapter builds non-interactive resume/model args and login meta', async () => {
  const { loadAdapters } = await import('../worker/adapters/index.mjs');
  const adapters = await loadAdapters();
  const copilot = adapters.get('copilot');
  assert.ok(copilot, 'copilot adapter should be registered as a built-in');
  assert.equal(copilot.builtin, true);
  assert.equal(copilot.supportsResume, true);
  const built = copilot.buildCommand({
    bin: '/usr/bin/copilot',
    prompt: 'Fix tests',
    workdir: '/tmp',
    model: 'gpt-5',
    sessionId: 'sess-cop-1',
  });
  assert.equal(built.cmd, '/usr/bin/copilot');
  assert.deepEqual(built.args, ['-p', 'Fix tests', '--allow-all-tools', '-s', '--session-id', 'sess-cop-1', '--model', 'gpt-5']);

  const meta = getCliLoginMeta('copilot', copilot);
  assert.deepEqual(meta.loginArgs, ['login', '--device-code']);
  assert.equal(meta.loginMode, 'url');
  assert.deepEqual(meta.envKeys, ['COPILOT_GITHUB_TOKEN']);

  // Verify VS Code copilot-shim placeholder is skipped during binary discovery
  const { findRealCopilotBinary } = await import('../worker/adapters/copilot.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-copilot-shim-'));
  try {
    const shimDir = path.join(tmp, 'copilot-shim');
    const fakeBinDir = path.join(tmp, 'bin-shim');
    const realBinDir = path.join(tmp, 'bin-real');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(realBinDir, { recursive: true });
    const shimTarget = path.join(shimDir, 'copilot');
    fs.writeFileSync(shimTarget, '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    fs.symlinkSync(shimTarget, path.join(fakeBinDir, 'copilot'));
    assert.equal(findRealCopilotBinary([fakeBinDir]), null);

    const realBin = path.join(realBinDir, 'copilot');
    fs.writeFileSync(realBin, '#!/bin/sh\necho "GitHub Copilot CLI 1.0.129."\n', { mode: 0o755 });
    assert.equal(findRealCopilotBinary([fakeBinDir, realBinDir]), realBin);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrapSandbox masks disabledClis and hideDirs, and runDoctor warns on autoFailover', async () => {
  const { execFileSync } = await import('node:child_process');
  const { hasBwrap, wrapSandbox } = await import('../worker/lib/platform.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-hide-disabled-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    const workdir = path.join(tmp, 'work');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.claude', 'creds.json'), '{"secret":"top"}');
    fs.writeFileSync(path.join(fakeHome, '.claude.json'), '{"oauthAccount":"me"}');
    fs.mkdirSync(path.join(fakeHome, '.config', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.config', 'claude', 'cfg.json'), '{"k":"v"}');
    fs.mkdirSync(path.join(fakeHome, '.local', 'share', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.local', 'share', 'claude', 'data.txt'), 'secret');
    fs.mkdirSync(path.join(fakeHome, '.my-secret-dir'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.my-secret-dir', 'k.txt'), 'hidden');
    fs.mkdirSync(workdir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const probeScript = `
      const fs = require('node:fs');
      let claudeJsonResult = null;
      try {
        claudeJsonResult = fs.readFileSync(${JSON.stringify(path.join(fakeHome, '.claude.json'))}, 'utf8');
      } catch (err) {
        claudeJsonResult = 'ERR:' + (err.code || err.message);
      }
      console.log(JSON.stringify({
        claudeDir: fs.readdirSync(${JSON.stringify(path.join(fakeHome, '.claude'))}),
        claudeJson: claudeJsonResult,
        secretDir: fs.readdirSync(${JSON.stringify(path.join(fakeHome, '.my-secret-dir'))}),
        cfgExists: fs.existsSync(${JSON.stringify(path.join(fakeHome, '.config', 'claude', 'cfg.json'))}),
        shareExists: fs.existsSync(${JSON.stringify(path.join(fakeHome, '.local', 'share', 'claude', 'data.txt'))}),
      }));
    `;
    const wrapped = wrapSandbox(process.execPath, ['-e', probeScript], {
      workdir,
      homeDir: fakeHome,
      disabledClis: [], // ~/.claude* is permanently shielded even when disabledClis is empty
      hideDirs: ['.my-secret-dir', '../escape'],
      useBwrap: true,
    });

    if (process.platform === 'linux' && hasBwrap()) {
      assert.equal(wrapped.sandboxed, true);
      const joined = wrapped.args.join(' ');
      assert.match(joined, /--tmpfs .*\.claude(\s|$)/);
      assert.match(joined, /--tmpfs .*\.my-secret-dir(\s|$)/);
      assert.match(joined, /--ro-bind \/dev\/null .*\.claude\.json/);
      assert.doesNotMatch(joined, /--bind .*\.claude/);
      assert.doesNotMatch(joined, /--bind .*\.config\/claude/);
      assert.doesNotMatch(joined, /--bind .*\.local\/share\/claude/);
      assert.doesNotMatch(joined, /\.\.\/escape/);

      const out = JSON.parse(execFileSync(wrapped.cmd, wrapped.args, { encoding: 'utf8', timeout: 5000 }).trim());
      assert.deepEqual(out.claudeDir, []);
      assert.ok(out.claudeJson === '' || out.claudeJson === 'ERR:EACCES' || out.claudeJson === 'ERR:ENOENT', `unexpected claudeJson: ${out.claudeJson}`);
      assert.deepEqual(out.secretDir, []);
      assert.equal(out.cfgExists, false);
      assert.equal(out.shareExists, false);
    }

    const report = await runDoctor({
      dataDir,
      useBwrap: false,
      cliAccounts: {
        codex: { activeAccountId: 'default', autoFailover: true, accounts: [{ id: 'alt1', label: 'Alt 1' }, { id: 'alt2', label: 'Alt 2' }] },
      },
    }, { smoke: false, baseDir: tmp });
    assert.ok(report.alerts.some(a => a.code === 'account_autofailover:codex' && a.level === 'warn'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('only tasks that ask for a graphics card get its devices in the sandbox', async () => {
  const { hasBwrap: usable, listGpuDevices, taskWantsGpu, wrapSandbox: wrap } = await import('../worker/lib/platform.mjs');
  assert.equal(taskWantsGpu({ needs: ['gpu'] }), true);
  assert.equal(taskWantsGpu({}, { slots: { gpu: 1 } }), true);
  assert.equal(taskWantsGpu({ needs: ['unity'], slots: { heavy: 1 } }, { needs: ['lfs'] }), false);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gpu-'));
  try {
    for (const n of ['nvidia0', 'nvidiactl', 'sda', 'input']) fs.writeFileSync(path.join(tmp, n), '');
    fs.mkdirSync(path.join(tmp, 'dri'));
    const gpuDevices = listGpuDevices(tmp);
    assert.deepEqual(gpuDevices.map(d => path.basename(d)), ['dri', 'nvidia0', 'nvidiactl']);
    assert.deepEqual(listGpuDevices(path.join(tmp, 'none')), []);
    if (process.platform !== 'linux' || !usable()) return;
    const binds = gpu => wrap('/bin/true', [], { workdir: tmp, gpu, gpuDevices }).args.filter(a => a === '--dev-bind-try').length;
    assert.equal(binds(true), 3);
    assert.equal(binds(false), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrapSandbox lets .NET make its mutex folder and keeps the rest of the runtime dir read-only', t => {
  if (!hasBwrap()) return t.skip('no bwrap');
  const tmp = fs.mkdtempSync(path.join(os.homedir(), '.af-rt-'));
  try {
    const work = path.join(tmp, 'work');
    const rt = path.join(tmp, 'rt');
    fs.mkdirSync(work);
    fs.mkdirSync(rt);
    const w = wrapSandbox('/bin/sh', ['-c', `touch "${rt}/.dotnet/a" && ! touch "${rt}/b" 2>/dev/null`], { workdir: work, runtimeDir: rt });
    execFileSync(w.cmd, w.args, { stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(rt, '.dotnet', 'a')));
    assert.ok(!fs.existsSync(path.join(rt, 'b')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a computer that is low on disk can still install a new version', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-doc-'));
  try {
    const cfg = path.join(tmp, 'worker.json');
    fs.writeFileSync(cfg, JSON.stringify({ pc: 'pc-a', dataDir: path.join(tmp, 'data'), minFreeDiskGb: 9_999_999, projects: [] }));
    const program = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
    // execFileSync throws on a failing exit code, which is what makes the updater give up.
    const report = JSON.parse(execFileSync(process.execPath, [program, 'doctor', '--json', '--config', cfg], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    assert.equal(report.ok, false);
    assert.ok(report.alerts.some(a => a.code === 'disk_low'));
    assert.throws(() => execFileSync(process.execPath, [program, 'doctor', '--config', cfg], { stdio: 'ignore' }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migration skips retired Claude commands without suggesting a replacement adapter', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-retired-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [id, bin] of [['old', 'claude'], ['win', 'C:\\tools\\Claude.CMD'], ['keep', 'codex']]) {
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ repo: 'o/r', command: [bin, '-p', '{prompt}'] }));
  }
  const result = migrateFromPollDir(dir);
  assert.deepEqual(result.workerConfig.projects[0].roles.map(r => r.cli), ['codex']);
  assert.deepEqual(result.customAdapterHints, []);
  assert.equal(result.warnings.length, 2);
  assert.ok(result.warnings.every(w => w.includes('Claude') && w.includes('o/r')));
});
