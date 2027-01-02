import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { refreshInstalledSkills, setupAgentIntegrations } from '../worker/lib/agent-setup.mjs';
import { signinInstalled } from '../worker/lib/signin.mjs';
import { appendPlanTask, dispatchPlanTask, highestArchivedId } from '../worker/lib/tasks-cli.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('appendPlanTask increments task ID, escapes pipes, and bootstraps missing table', () => {
  const existing = '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | first | 计划 | 已做 | ok |\n\n<!-- footer -->\n';
  const res = appendPlanTask(existing, {
    title: 'Add a | b helper',
    assignee: 'dev-1',
    dependsOn: [1],
    note: 'include tests',
  });
  assert.equal(res.id, 2);
  assert.equal(res.row, '| 2 | Add a \\| b helper | 计划 | 待做 | 由 dev-1 做；等 1；include tests |');
  assert.throws(() => appendPlanTask(existing, { title: 'x', dependsOn: [7] }), /前置任务 #7 不存在/);
  assert.ok(res.content.includes('| 1 | first | 计划 | 已做 | ok |\n| 2 | Add a \\| b helper |'));
  assert.ok(res.content.includes('<!-- footer -->'));

  const fresh = appendPlanTask('', { title: 'Bootstrap task' });
  assert.equal(fresh.id, 1);
  assert.match(fresh.content, /\| # \| 任务 \| 类型 \| 状态 \| 备注 \|/);
  assert.match(fresh.content, /\| 1 \| Bootstrap task \| 计划 \| 待做 \|  \|/);

  // Everything accepted so far was moved out of the table.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-archive-'));
  try {
    assert.equal(highestArchivedId(dir), 0);
    fs.mkdirSync(path.join(dir, 'docs', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'tasks', '27.md'), '');
    fs.writeFileSync(path.join(dir, 'docs', 'tasks', 'done.md'), '| # | 内容 |\n|---|---|\n| 8 | a |\n| 30 | b |\n');
    const next = appendPlanTask('| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n', { title: 'x', dependsOn: [30], usedIds: highestArchivedId(dir) });
    assert.equal(next.id, 31);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const structured = appendPlanTask('', {
    title: 'Render sprites',
    assignee: 'art-1',
    parallelGroup: 'B',
    needs: ['gpu', 'comfyui'],
    slots: ['heavy'],
    targetNode: 'worker-gpu',
    note: 'export PNG',
  });
  assert.equal(structured.row, '| 1 | Render sprites | 计划 | 待做 | 由 art-1 做；并行B；需:gpu,comfyui；占:heavy；节点:worker-gpu；export PNG |');
});

test('setupAgentIntegrations installs SKILL.md and merges MCP config non-destructively', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-agent-setup-'));
  try {
    const claudeDir = path.join(home, '.claude');
    const cursorDir = path.join(home, '.cursor');
    const agyConfigDir = path.join(home, '.gemini', 'config');
    const copilotDir = path.join(home, '.copilot');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(copilotDir, { recursive: true });

    const cursorMcp = path.join(cursorDir, 'mcp.json');
    fs.writeFileSync(cursorMcp, JSON.stringify({
      mcpServers: { other: { command: 'other-bin', args: [] } },
      customKey: 'keep-me',
    }));

    // Dry run must NOT touch files
    const dry = setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto', dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.ok(!fs.existsSync(path.join(claudeDir, 'skills', 'agent-fleet', 'SKILL.md')));
    assert.equal(JSON.parse(fs.readFileSync(cursorMcp, 'utf8')).mcpServers['agent-fleet'], undefined);
    // Claude Code is intentionally excluded even when ~/.claude exists
    assert.equal(dry.clients.find(c => c.id === 'claude'), undefined);
    const dryCodex = dry.clients.find(c => c.id === 'codex');
    assert.ok(dryCodex && dryCodex.detected === false);

    // Real run installs only detected supported clients and preserves existing MCP servers & keys
    const res = setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto', url: 'http://127.0.0.1:4310' });
    assert.equal(res.clients.find(c => c.id === 'claude'), undefined);
    assert.equal(fs.existsSync(path.join(claudeDir, 'skills', 'agent-fleet', 'SKILL.md')), false);
    assert.equal(fs.existsSync(path.join(home, '.claude.json')), false);
    const postCursor = res.clients.find(c => c.id === 'cursor');
    assert.ok(postCursor && postCursor.detected === true && postCursor.skillInstalled === true && postCursor.mcpConfigured === true);
    assert.ok(!res.skillsInstalled.some(s => s.client === 'claude'));
    assert.ok(res.skillsInstalled.some(s => s.client === 'cursor'));
    assert.ok(res.skillsInstalled.some(s => s.client === 'agy'));
    assert.ok(res.skillsInstalled.some(s => s.client === 'copilot'));
    assert.ok(fs.existsSync(path.join(agyConfigDir, 'skills', 'agent-fleet', 'SKILL.md')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(agyConfigDir, 'mcp_config.json'), 'utf8')).mcpServers['agent-fleet'].env.AGENT_FLEET_URL, 'http://127.0.0.1:4310');
    assert.ok(fs.existsSync(path.join(copilotDir, 'skills', 'agent-fleet', 'SKILL.md')));
    const savedCopilot = JSON.parse(fs.readFileSync(path.join(copilotDir, 'mcp-config.json'), 'utf8'));
    assert.equal(savedCopilot.mcpServers['agent-fleet'].type, 'local');
    assert.deepEqual(savedCopilot.mcpServers['agent-fleet'].tools, ['*']);
    assert.ok(!res.skillsInstalled.some(s => s.client === 'codex'));

    const savedCursor = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
    assert.equal(savedCursor.customKey, 'keep-me');
    assert.deepEqual(savedCursor.mcpServers.other, { command: 'other-bin', args: [] });
    assert.equal(savedCursor.mcpServers['agent-fleet'].args[1], 'mcp');

    // Idempotent second run
    setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto' });
    const savedCursor2 = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
    assert.deepEqual(savedCursor2.mcpServers.other, { command: 'other-bin', args: [] });

    // Codex TOML non-destructive merge & idempotency
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexToml, '[mcp_servers.computer]\ncommand = "comp"\nargs = []\n\n[desktop]\ntheme = "dark"\n');

    const dryCodexRes = setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto', dryRun: true });
    assert.equal(dryCodexRes.clients.find(c => c.id === 'codex').mcpConfigured, false);
    assert.doesNotMatch(fs.readFileSync(codexToml, 'utf8'), /agent-fleet/);

    const codexRes = setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto', url: 'http://127.0.0.1:4310' });
    assert.equal(codexRes.clients.find(c => c.id === 'codex').mcpConfigured, true);
    const toml1 = fs.readFileSync(codexToml, 'utf8');
    assert.match(toml1, /\[mcp_servers\.computer\]/);
    assert.match(toml1, /\[desktop\]/);
    assert.match(toml1, /\[mcp_servers\.agent-fleet\]/);
    assert.match(toml1, /AGENT_FLEET_URL = "http:\/\/127\.0\.0\.1:4310"/);

    setupAgentIntegrations({ repoRoot: ROOT, homeDir: home, targets: 'auto', url: 'http://127.0.0.1:4310' });
    const toml2 = fs.readFileSync(codexToml, 'utf8');
    assert.equal((toml2.match(/\[mcp_servers\.agent-fleet\]/g) || []).length, 1);
    assert.match(toml2, /\[mcp_servers\.computer\]/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('soloyard mcp speaks stdio JSON-RPC 2.0 end-to-end against Control UI API', async () => {
  let paused = false;
  const docData = {
    ok: true,
    clis: [{ name: 'doubao', displayName: '豆包', installed: true, protocol: 'cli', status: 'ready (lazy)', lastSmoke: { kind: 'ready_code', label: '可写代码', durationMs: 1200 } }],
    alerts: [],
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mcp-ui-'));
  const fakeRunner = {
    config: { pc: 'mcp-test', projects: [], ui: { peers: [] } },
    dataDir: tmpDir,
    runtimeDir: tmpDir,
    doctorReport: docData,
    adapters: new Map([['doubao', { name: 'doubao', displayName: '豆包', maxConcurrent: 1, detect: () => ({ installed: true, bin: process.execPath }) }]]),
    async refreshDoctor() { return docData; },
    setPaused(flag) { paused = Boolean(flag); },
    getSanitizedConfig() { return { pc: 'mcp-test', projects: [], peers: [] }; },
    async interveneTask(opts) {
      return { ok: true, dryRun: Boolean(opts.dryRun), repo: opts.repo, task: opts.taskId, role: opts.roleId || 'intervene', cli: opts.cli || 'doubao', model: opts.model || 'default' };
    },
    getSnapshot() {
      return {
        pc: 'mcp-test',
        paused,
        triggerMode: 'direct',
        triggerState: 'IDLE',
        activeRuns: [],
        activeClaims: [],
        conflicts: [],
        tasks: [{ id: 1, repo: 'o/r', title: 'Demo task', status: 'todo' }],
        doctor: docData,
        projects: [],
      };
    },
  };
  const ui = createUiServer({
    runner: fakeRunner,
    port: 0,
    host: '127.0.0.1',
  });
  const addr = await ui.listen(0, '127.0.0.1');

  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'agent-fleet.mjs'), 'mcp', '--url', `http://127.0.0.1:${addr.port}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', line => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout for ${method}`)), 5000);
    pending.set(id, msg => { clearTimeout(t); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'agent-fleet');

    const list = await rpc(2, 'tools/list');
    assert.equal(list.result.tools.length, signinInstalled ? 22 : 20);
    assert.ok(list.result.tools.some(t => t.name === 'fleet_task_add'));
    assert.ok(list.result.tools.some(t => t.name === 'fleet_intervene'));
    assert.ok(list.result.tools.some(t => t.name === 'fleet_sync_projects'));
    assert.ok(list.result.tools.some(t => t.name === 'fleet_accounts'));
    assert.equal(list.result.tools.some(t => t.name === 'fleet_signin_status'), signinInstalled);

    const accts = await rpc(9, 'tools/call', { name: 'fleet_accounts', arguments: {} });
    assert.equal(accts.result.isError, false);
    if (signinInstalled) assert.equal((await rpc(10, 'tools/call', { name: 'fleet_signin_status', arguments: {} })).result.isError, false);

    const iv = await rpc(6, 'tools/call', {
      name: 'fleet_intervene',
      arguments: { repo: 'o/r', task: 1, cli: 'doubao', instruction: 'focus on tests', dryRun: true },
    });
    assert.equal(iv.result.isError, false);
    const ivData = JSON.parse(iv.result.content[0].text);
    assert.equal(ivData.dryRun, true);
    assert.equal(ivData.cli, 'doubao');

    const ov = await rpc(3, 'tools/call', { name: 'fleet_overview', arguments: {} });
    assert.equal(ov.result.isError, false);
    const ovData = JSON.parse(ov.result.content[0].text);
    assert.equal(ovData.status.pc, 'mcp-test');
    assert.equal(ovData.clis[0].lastSmoke.label, '可写代码');

    const tasks = await rpc(4, 'tools/call', { name: 'fleet_tasks', arguments: { status: 'todo' } });
    assert.equal(JSON.parse(tasks.result.content[0].text).count, 1);

    const pr = await rpc(5, 'tools/call', { name: 'fleet_pause_resume', arguments: { paused: true } });
    assert.equal(JSON.parse(pr.result.content[0].text).paused, true);
    assert.equal(paused, true);
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await ui.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('refreshInstalledSkills updates only already-installed stale SKILL.md copies', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-skill-refresh-'));
  try {
    const repoSkill = fs.readFileSync(path.join(ROOT, 'skills', 'agent-fleet', 'SKILL.md'), 'utf8');
    const codexSkill = path.join(home, '.codex', 'skills', 'agent-fleet', 'SKILL.md');
    const claudeSkill = path.join(home, '.claude', 'skills', 'agent-fleet', 'SKILL.md');
    const cursorDir = path.join(home, '.cursor');
    fs.mkdirSync(path.dirname(codexSkill), { recursive: true });
    fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(codexSkill, '# stale skill\n', 'utf8');
    fs.writeFileSync(claudeSkill, '# untouched claude\n', 'utf8');

    const dry = refreshInstalledSkills({ repoRoot: ROOT, homeDir: home, dryRun: true });
    assert.equal(dry.length, 1);
    assert.equal(dry[0].client, 'codex');
    assert.equal(fs.readFileSync(codexSkill, 'utf8'), '# stale skill\n');

    const refreshed = refreshInstalledSkills({ repoRoot: ROOT, homeDir: home });
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].client, 'codex');
    assert.equal(fs.readFileSync(codexSkill, 'utf8'), repoSkill);
    assert.equal(fs.readFileSync(claudeSkill, 'utf8'), '# untouched claude\n');
    assert.equal(fs.existsSync(path.join(cursorDir, 'skills', 'agent-fleet', 'SKILL.md')), false);

    // Idempotent second call
    const second = refreshInstalledSkills({ repoRoot: ROOT, homeDir: home });
    assert.deepEqual(second, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('FleetRunner.upsertProject preserves custom role aliases, fallbacks, needs, testCommand, and promptExtra', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-roles-'));
  try {
    const cfg = { pc: 'role-test', projects: [] };
    const runner = new FleetRunner(cfg, { baseDir: tmp, configPath: path.join(tmp, 'worker.json'), dryRun: true });
    runner.evaluateRepo = async () => ({ skipped: false, decisions: [] });
    const out = await runner.upsertProject({
      repo: 'org/custom-role',
      branch: 'dev',
      roles: [{
        id: 'art-1',
        cli: 'workbuddy',
        aliases: '美术, 绘图',
        fallbackClis: 'doubao, claude',
        needs: ['gpu', 'comfyui'],
        testCommand: 'npm test',
        promptExtra: 'Only add assets under art/samples/.',
      }],
    });
    const role = out.project.roles[0];
    assert.deepEqual(role.aliases, ['美术', '绘图']);
    assert.deepEqual(role.fallbackClis, ['doubao', 'claude']);
    assert.deepEqual(role.needs, ['gpu', 'comfyui']);
    assert.deepEqual(role.testCommand, ['npm', 'test']);
    assert.equal(role.promptExtra, 'Only add assets under art/samples/.');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('interveneTask enforces slots, performs real tryClaim (no fake success), and writes audit.log', async () => {
  const { gitExec, tryClaim } = await import('../worker/lib/git-engine.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-intervene-'));
  try {
    const bare = path.join(tmp, 'remote.git');
    const seed = path.join(tmp, 'seed');
    fs.mkdirSync(bare);
    gitExec(bare, ['init', '--bare', '-b', 'dev']);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['config', 'user.email', 'test@example.invalid']);
    gitExec(seed, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(seed, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | Demo | 计划 | 待做 | |\n');
    gitExec(seed, ['add', '.']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);

    const adDir = path.join(tmp, 'adapters');
    fs.mkdirSync(adDir);
    const okBin = path.join(tmp, 'mock-iv');
    fs.writeFileSync(okBin, '#!/bin/sh\necho "done"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(adDir, 'mockiv.json'), JSON.stringify({ name: 'mockiv', displayName: 'Mock IV', binaries: [okBin], args: ['{prompt}'] }));

    const cfg = {
      pc: 'iv-test',
      dataDir: path.join(tmp, 'data'),
      customAdaptersDir: adDir,
      minFreeDiskGb: 0.1,
      slots: { total: 1 },
      projects: [{ repo: 'org/iv', ownMerging: true, url: bare, branch: 'dev', roles: [{ id: 'dev-1', cli: 'mockiv' }] }],
    };
    const runner = new FleetRunner(cfg, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    await runner.refreshDoctor();
    const inspected = await runner.inspectRepo(cfg.projects[0]);

    // Hold active lease from another node
    const held = await tryClaim(inspected.mirrorPath, 1, { role: 'dev-2', pc: 'other-pc', runId: 'other-run', leaseMinutes: 20 });
    assert.equal(held.acquired, true);

    // Without forceRelease -> must reject with 409 (no fake success)
    await assert.rejects(
      () => runner.interveneTask({ repo: 'org/iv', taskId: 1, cli: 'mockiv', source: 'mcp' }),
      err => err.statusCode === 409 && /正由 dev-2@other-pc 在做/.test(err.message)
    );

    // Slots full -> must reject with 409
    runner.activeRuns.set('busy-1', { slots: {} });
    await assert.rejects(
      () => runner.interveneTask({ repo: 'org/iv', taskId: 1, cli: 'mockiv', forceRelease: true, source: 'ui' }),
      err => err.statusCode === 409 && /已经满了/.test(err.message)
    );
    runner.activeRuns.clear();

    // With forceRelease + free slot -> acquires epoch 2, dispatches, and records audit.log
    let execCalled = false;
    runner._executeTask = async (_p, _r, _t, _m, _s, _c, opts) => {
      execCalled = opts.preAcquiredClaim?.epoch === 2;
    };
    const res = await runner.interveneTask({ repo: 'org/iv', taskId: 1, cli: 'mockiv', forceRelease: true, source: 'ui' });
    assert.equal(res.ok, true);
    assert.equal(res.epoch, 2);
    assert.equal(execCalled, true);

    const auditLines = fs.readFileSync(path.join(cfg.dataDir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(auditLines.some(e => e.event === 'intervene' && e.outcome === 'claim_rejected' && e.source === 'mcp'));
    assert.ok(auditLines.some(e => e.event === 'intervene' && e.outcome === 'slots_full'));
    assert.ok(auditLines.some(e => e.event === 'intervene_force_release'));
    assert.ok(auditLines.some(e => e.event === 'intervene' && e.outcome === 'dispatched' && e.epoch === 2));

    // Adapter maxConcurrent=1 must block interveneTask with 409 when CLI is already active
    runner.activeRuns.clear();
    runner.adapters.get('mockiv').maxConcurrent = 1;
    runner.config.slots.total = 3;
    runner.activeRuns.set('cli-busy-1', { cli: 'mockiv', slots: {} });
    await assert.rejects(
      () => runner.interveneTask({ repo: 'org/iv', taskId: 1, cli: 'mockiv', forceRelease: true, source: 'mcp' }),
      err => err.statusCode === 409 && /同时只能开 1 个/.test(err.message)
    );
    runner.activeRuns.clear();

    // evaluateRepo must reserve slots/CLI synchronously so two heavy/locked roles don't double-dispatch
    runner.config.projects[0].roles = [
      { id: 'dev-1', cli: 'mockiv', heavy: true },
      { id: 'dev-2', cli: 'mockiv', heavy: true },
    ];
    fs.writeFileSync(path.join(seed, 'plan.md'), '# Plan\n\n| # | 任务 | 类型 | 状态 | 备注 |\n|---|---|---|---|---|\n| 1 | A | 计划 | 待做 | 并行A |\n| 2 | B | 计划 | 待做 | 并行A |\n');
    gitExec(seed, ['add', 'plan.md']);
    gitExec(seed, ['commit', '-q', '-m', 'two parallel tasks']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);
    let dispatchedCount = 0;
    runner._executeTask = async () => {
      dispatchedCount += 1;
      await new Promise(r => setTimeout(r, 30));
    };
    const ev = await runner.evaluateRepo('org/iv');
    assert.equal(ev.skipped, false);
    assert.equal(ev.decisions.filter(d => d.action === 'dispatch').length, 1);
    assert.equal(dispatchedCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a task is added without fetching the rest of the project, and nothing else in it is lost', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-sparse-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  try {
    const bare = path.join(tmp, 'r.git');
    const seed = path.join(tmp, 'seed');
    git(tmp, 'init', '-q', '--bare', '-b', 'dev', bare);
    git(bare, 'config', 'uploadpack.allowFilter', 'true');
    git(tmp, 'clone', '-q', bare, seed);
    fs.mkdirSync(path.join(seed, 'docs', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'plan.md'), '| # | 内容 | 来源 | 状态 | 说明 |\n|---|---|---|---|---|\n| 3 | A | 计划 | 未做 | |\n');
    fs.writeFileSync(path.join(seed, 'docs', 'tasks', '40.md'), 'spec');
    fs.writeFileSync(path.join(seed, 'docs', 'tasks', 'done.md'), '| 41 | old |\n');
    fs.writeFileSync(path.join(seed, 'picture.bin'), 'big');
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
    git(seed, 'push', '-q', 'origin', 'HEAD:dev');
    const url = pathToFileURL(bare).href;
    const [a, b] = [await dispatchPlanTask({ repo: 'o/r', url, branch: 'dev', title: '甲' }), await dispatchPlanTask({ repo: 'o/r', url, branch: 'dev', title: '乙' })];
    assert.deepEqual([a.id, b.id], [42, 43]);
    assert.equal(git(bare, 'diff', '--name-only', 'dev~2', 'dev').trim(), 'plan.md');
    assert.equal(git(bare, 'show', 'dev:picture.bin'), 'big');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a computer that had the old command gets the new one too, and both can be pasted to join', async () => {
  const { addNewCommand } = await import('../worker/lib/base-env.mjs');
  const { parseJoinCommand } = await import('../worker/lib/config-store.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-command-'));
  try {
    const name = n => path.join(dir, process.platform === 'win32' ? `${n}.cmd` : n);
    assert.equal(addNewCommand(dir), false, 'nothing to copy');
    fs.writeFileSync(name('agent-fleet'), 'run it', { mode: 0o755 });
    assert.equal(addNewCommand(dir), true);
    assert.equal(fs.readFileSync(name('soloyard'), 'utf8'), 'run it');
    if (process.platform !== 'win32') assert.ok(fs.statSync(name('soloyard')).mode & 0o100);
    fs.writeFileSync(name('soloyard'), 'mine');
    assert.equal(addNewCommand(dir), false);
    assert.equal(fs.readFileSync(name('soloyard'), 'utf8'), 'mine', 'an existing one is never overwritten');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const [a, b] = ['soloyard', 'agent-fleet'].map(c => parseJoinCommand(`${c} join https://relay.example.com/bell token-1234567890123456 --pc pc-a`));
  assert.deepEqual(a, b);
});
