#!/usr/bin/env node
// Unified cross-platform CLI entry point for soloyard.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { setupAgentIntegrations } from '../worker/lib/agent-setup.mjs';
import { addNewCommand, checkBaseEnv, formatBaseEnv, installBaseEnv, localBinDir } from '../worker/lib/base-env.mjs';
import { formatRecommended, installAppCli } from '../worker/lib/desktop-apps.mjs';
import { parseJoinCommand } from '../worker/lib/config-store.mjs';
import { formatDoctorReport, runDoctor } from '../worker/lib/doctor.mjs';
import { reloadPlugins } from '../worker/lib/plugins.mjs';
import { parseStoreUrl, storeGitEnv, useStores } from '../worker/lib/code-link.mjs';
import { checkRepoReachable, explainGitError, gitExec, gitExecAsync, releaseClaim, runWithNetworkFallbackAsync, sshEnv } from '../worker/lib/git-engine.mjs';
import { expectedWorkspaceNames, runMaintenance } from '../worker/lib/maintenance.mjs';
import { langOf, speakEnglish, systemLocale, toEnglish } from '../worker/lib/lang.mjs';
import { migrateFromPollDir } from '../worker/lib/migrate.mjs';
import { detectHardware, detectWindowsBestDataDir, ensureLocalBinOnPath, installAutoStart, recommendSlotsForHardware, RESTART_ENV, scheduleServiceRestart, uninstallAutoStart } from '../worker/lib/platform.mjs';
import { detectTestCommand, setupRepo } from '../worker/lib/setup-repo.mjs';
import { SCHEMA_VERSION, readJsonSafe, writeJsonAtomic } from '../worker/lib/state.mjs';
import { dispatchPlanTask } from '../worker/lib/tasks-cli.mjs';
import { applyUpgrade, getRepoVersion } from '../worker/lib/upgrade.mjs';
import { startMcpStdioServer } from '../worker/mcp-server.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const cmd = args[0] ?? 'help';
const hasFlag = flag => args.includes(flag);
const getFlag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const defaultConfigPath = () => {
  const explicit = getFlag('--config');
  if (explicit) return path.resolve(explicit);
  const local = path.resolve('worker.json');
  if (fs.existsSync(local)) return local;
  return path.join(os.homedir(), '.agent-fleet', 'worker.json');
};

// Without a config yet, the system's language is used. Output for programs (--json, mcp) is never touched.
const lang = langOf(readJsonSafe(defaultConfigPath()) ?? { ui: { locale: systemLocale() } });
const tr = text => (lang === 'en' ? toEnglish(text) : text);
if (lang === 'en' && cmd !== 'mcp' && !hasFlag('--json')) speakEnglish();

function loadConfig(cfgPath) {
  const cfg = readJsonSafe(cfgPath);
  if (!cfg) {
    throw new Error(`找不到配置文件 ${cfgPath}。先运行：soloyard init`);
  }
  useStores(cfg.stores, cfg.ui?.port ?? 4310);
  return cfg;
}

function genToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

async function createDefaultConfig({ repo = '', chosenCli = null, dataDir = '' } = {}) {
  const hw = detectHardware();
  const report = await runDoctor({});
  const installed = report.clis.filter(c => c.installed);
  const pc = os.hostname().split('-')[0].toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'node-1';
  const cli = chosenCli || installed[0]?.name || 'codex';
  const capabilities = Array.isArray(report.capabilities) && report.capabilities.length ? report.capabilities : ['code'];
  const bestDataDir = String(dataDir || getFlag('--data-dir', process.env.AGENT_FLEET_DATA_DIR || '') || detectWindowsBestDataDir()).trim();

  return {
    report,
    installed,
    config: {
      schemaVersion: SCHEMA_VERSION,
      pc,
      ...(bestDataDir ? { dataDir: bestDataDir } : {}),
      trigger: { mode: 'direct', pollIntervalMs: 60_000 },
      ui: { enabled: true, host: '127.0.0.1', port: 4310, locale: systemLocale() },
      capabilities,
      slots: recommendSlotsForHardware(hw),
      customAdaptersDir: './my-adapters',
      projects: repo
        ? [{
            repo,
            branch: 'dev',
            taskSource: 'markdown-plan',
            roles: [{ id: 'dev-1', cli, onlyNamed: false }],
          }]
        : [],
    },
  };
}

async function cmdInit() {
  const cfgPath = defaultConfigPath();
  if (fs.existsSync(cfgPath) && !hasFlag('--force')) {
    console.log(`已经有配置了，没有改动：${cfgPath}`);
    console.log('要改设置请打开控制台；确实要清空重来，加上 --force（旧配置会另存一份）。');
    return;
  }
  if (fs.existsSync(cfgPath)) {
    const backup = `${cfgPath}.bak-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
    fs.copyFileSync(cfgPath, backup);
    try { fs.chmodSync(backup, 0o600); } catch { /* ignore */ }
    console.log(`旧配置已另存：${backup}`);
  }
  const { installed, config } = await createDefaultConfig({ repo: getFlag('--repo', '') });
  let repo = getFlag('--repo', '');
  let chosenCli = installed[0]?.name ?? 'codex';

  if (process.stdin.isTTY && !hasFlag('--yes')) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    repo = (await rl.question(tr(`要接入的 GitHub 仓库（如 owner/repo，留空稍后在网页添加）[${repo}]: `))).trim() || repo;
    if (installed.length > 0) {
      const cliList = installed.map(c => c.name).join(', ');
      chosenCli = (await rl.question(tr(`默认使用的 CLI（已检测到: ${cliList}）[${chosenCli}]: `))).trim() || chosenCli;
    }
    rl.close();
  }

  config.projects = repo
    ? [{
        repo,
        branch: 'dev',
        taskSource: 'markdown-plan',
        roles: [{ id: 'dev-1', cli: chosenCli, onlyNamed: false }],
      }]
    : [];

  writeJsonAtomic(cfgPath, config);
  console.log(`已生成配置：${cfgPath}`);
  console.log(`检测到 ${installed.length} 个 CLI：${installed.map(c => `${c.name}(${c.status})`).join(', ') || '无'}`);
  console.log('下一步：运行 soloyard up 后打开安装向导 http://127.0.0.1:4310/guide（控制台：http://127.0.0.1:4310）');
}

async function cmdDoctor() {
  const cfgPath = defaultConfigPath();
  const cfg = readJsonSafe(cfgPath, {});
  reloadPlugins({ pluginsDir: cfg.pluginsDir, baseDir: path.dirname(cfgPath) });
  const report = await runDoctor(cfg, {
    smoke: hasFlag('--smoke'),
    baseDir: path.dirname(cfgPath),
  });
  if (hasFlag('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  // With --json the answer is `ok` in the report. The updater runs this to see whether the new version works:
  // a full disk or an expired login on this computer must not keep it from being installed.
  process.exitCode = report.ok || hasFlag('--json') ? 0 : 1;
}

async function cmdEnv() {
  reloadPlugins({ pluginsDir: readJsonSafe(defaultConfigPath(), {}).pluginsDir, baseDir: path.dirname(defaultConfigPath()) });
  if (args[1] === 'install-cli') {
    console.log('正在安装，可能要几分钟...');
    const out = await installAppCli(String(args[2] ?? ''));
    return console.log(`${out.label} 的命令行装好了：${out.bin}\n下一步：打开控制台的“AI 工具”，点“重新检测”，再接入并登录。`);
  }
  const report = args[1] === 'install'
    ? await installBaseEnv({ onLog: line => { if (!hasFlag('--json')) console.log(line); } })
    : checkBaseEnv();
  if (hasFlag('--json')) return console.log(JSON.stringify(report, null, 2));
  for (const f of report.failed ?? []) console.log(`没装上 ${f.label}：${f.error}${f.command ? `。可以手动装：${f.command}` : ''}`);
  console.log(`基础工具：\n${formatBaseEnv(report)}`);
  const cfgPath = defaultConfigPath();
  const { recommendedClis } = await runDoctor(readJsonSafe(cfgPath, {}), { baseDir: path.dirname(cfgPath) });
  if (recommendedClis.length) console.log(`可以装的命令行（装了，AI 才能自动接活）：\n${formatRecommended(recommendedClis)}`);
}

// Asks the running background service, which knows the accounts and what is busy.
async function cmdSelfCheck() {
  const baseUrl = getFlag('--url', process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const token = getFlag('--token', process.env.AGENT_FLEET_TOKEN || '');
  const headers = { 'Content-Type': 'application/json', 'X-AF-Source': 'cli', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const names = getFlag('--cli') ? [getFlag('--cli')] : null;
  // Right after `install` the service needs a moment to detect the AI tools.
  let data = null;
  for (let i = 0; i < (hasFlag('--if-new') ? 15 : 1) && !data; i += 1) {
    if (i) await new Promise(resolve => setTimeout(resolve, 2000));
    const st = await fetch(`${baseUrl}/api/environment`, { headers, signal: AbortSignal.timeout(10_000) }).then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (st?.ready) data = st;
  }
  if (!data) throw new Error('后台没在运行，先运行：soloyard up');
  if (!hasFlag('--show')) {
    const res = await fetch(`${baseUrl}/api/environment/self-check`, {
      method: 'POST', headers, body: JSON.stringify({ names, onlyNew: hasFlag('--if-new') }), signal: AbortSignal.timeout(10_000),
    });
    data = await res.json();
    if (!res.ok) throw new Error(data.error || '没开始');
  }
  if (hasFlag('--json')) return console.log(JSON.stringify(data, null, 2));
  const doing = [data.running, ...data.waiting].filter(Boolean);
  if (doing.length) console.log(`正在让 ${doing.join('、')} 自查，每个约 1～5 分钟。结果在控制台的“AI 工具”里，或运行 soloyard self-check --show`);
  else if (!data.clis.length) console.log('这台电脑还没有能用的 AI 工具，装好并登录后再自查。');
  for (const [name, r] of Object.entries(data.reports)) {
    console.log(`${r.ok ? '✓' : '✗'} ${name}：${r.ok ? r.summary : r.error}`);
    for (const m of r.missing ?? []) console.log(`    缺 ${m.name}：${m.why}`);
  }
}

async function cmdRun({ withUi = false } = {}) {
  const cfgPath = defaultConfigPath();
  let config = readJsonSafe(cfgPath);
  if (!config) {
    if (withUi) {
      const created = await createDefaultConfig();
      config = created.config;
      writeJsonAtomic(cfgPath, config);
      console.log(`首次启动，已自动生成默认配置：${cfgPath}`);
    } else {
      throw new Error(`找不到配置文件 ${cfgPath}。先运行：soloyard up 或 soloyard init`);
    }
  }
  const dryRun = hasFlag('--dry-run');
  if (!dryRun) addNewCommand();
  const runner = new FleetRunner(config, { baseDir: path.dirname(cfgPath), configPath: cfgPath, dryRun });

  if (dryRun) {
    await runner.refreshDoctor();
    const out = await runner.evaluateRepo(null);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  let uiServer = null;
  if (withUi && config.ui?.enabled !== false) {
    const port = Number(getFlag('--port', config.ui?.port ?? 4310));
    const host = getFlag('--host', config.ui?.host ?? '127.0.0.1');
    const entryScript = path.join(ROOT, 'bin', 'agent-fleet.mjs');
    uiServer = createUiServer({
      runner,
      port,
      host,
      configPath: cfgPath,
      repoRoot: ROOT,
      entryScript,
      verifyRepoFn: checkRepoReachable,
      onRestart: async () => {
        runner.stop();
        try { await uiServer.close(); } catch { /* ignore */ }
        scheduleServiceRestart(entryScript, cfgPath);
        process.exit(0);
      },
    });
    let addr;
    const waitUntil = process.env[RESTART_ENV] ? Date.now() + 15_000 : 0;
    delete process.env[RESTART_ENV];
    try {
      while (!addr) {
        try {
          addr = await uiServer.listen();
        } catch (err) {
          if (err?.code !== 'EADDRINUSE' || Date.now() >= waitUntil) throw err;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
        console.log(`Soloyard 已在后台运行，直接打开浏览器访问：http://${displayHost}:${port}`);
        return;
      }
      throw err;
    }
    const displayHost = addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
    const extra = addr.address === '0.0.0.0' ? '（已开启局域网 / Tailscale 远程访问）' : '';
    console.log(`Control UI 已启动：http://${displayHost}:${addr.port}${extra}`);
    uiServer.startAdvice();
  }

  await runner.start();
  console.log(`Worker (${config.pc}) 已启动，触发模式：${config.trigger?.mode ?? 'direct'}`);

  const stop = async () => {
    runner.stop();
    if (uiServer) await uiServer.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function cmdUi() {
  const cfgPath = defaultConfigPath();
  let config = readJsonSafe(cfgPath);
  if (!config) {
    const created = await createDefaultConfig();
    config = created.config;
    writeJsonAtomic(cfgPath, config);
  }
  const runner = new FleetRunner(config, { baseDir: path.dirname(cfgPath), configPath: cfgPath });
  await runner.refreshDoctor();
  const port = Number(getFlag('--port', config.ui?.port ?? 4310));
  const host = getFlag('--host', config.ui?.host ?? '127.0.0.1');
  const uiServer = createUiServer({ runner, port, host, configPath: cfgPath, repoRoot: ROOT, verifyRepoFn: checkRepoReachable });
  let addr;
  try {
    addr = await uiServer.listen();
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      console.log(`Soloyard 已在后台运行，直接打开浏览器访问：http://${displayHost}:${port}`);
      return;
    }
    throw err;
  }
  const displayHost = addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
  const extra = addr.address === '0.0.0.0' ? '（已开启局域网 / Tailscale 远程访问）' : '';
  console.log(`Control UI 已启动：http://${displayHost}:${addr.port}${extra}`);
}

async function cmdSetupRelay() {
  const outDir = path.resolve(getFlag('--out', path.join(os.homedir(), '.agent-fleet')));
  const envFile = path.join(outDir, 'relay.env');
  const publicUrl = getFlag('--url', 'https://YOUR_DOMAIN/bell');
  const webhookSecret = genToken(24);
  const statusToken = genToken(24);
  const nodes = (getFlag('--nodes', 'node-1,node-2,node-3')).split(',').map(s => s.trim()).filter(Boolean);
  const nodeTokens = Object.fromEntries(nodes.map(n => [n, genToken(24)]));

  const envText = [
    'RELAY_HOST=127.0.0.1',
    'RELAY_PORT=8787',
    `WEBHOOK_SECRET=${webhookSecret}`,
    `STATUS_TOKEN=${statusToken}`,
    `NODE_TOKENS=${JSON.stringify(nodeTokens)}`,
    '',
  ].join('\n');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(envFile, envText, { mode: 0o600 });

  console.log(`已生成云服务器的密钥配置：${envFile}`);
  console.log('\n1. 安装 systemd 服务（低权限用户，内存上限 128M）：');
  console.log(`   sudo bash ${path.join(ROOT, 'relay', 'install-relay.sh')} ${envFile}`);
  console.log('\n2. Nginx 反代模板：');
  console.log(`   ${path.join(ROOT, 'relay', 'nginx.conf.example')}`);
  console.log('\n3. 在 GitHub 仓库 Settings → Webhooks 添加：');
  console.log(`   Payload URL: ${publicUrl.replace(/\/$/, '')}/gh-hook`);
  console.log(`   Content type: application/json | Events: Just the push event`);
  console.log(`   Secret: ${webhookSecret}`);
  console.log('\n4. 在其他电脑粘贴对应一行即可接入：');
  for (const [node, token] of Object.entries(nodeTokens)) {
    console.log(`   [${node}] soloyard join ${publicUrl.replace(/\/$/, '')} ${token} --pc ${node}`);
  }
}

function cmdRelayNode() {
  const sub = args[1];
  const nodeId = String(args[2] ?? '').trim();
  if (sub !== 'add' || !nodeId) {
    throw new Error('用法：soloyard relay-node add <nodeId> [--env /etc/agent-fleet/relay.env] [--url https://relay.example.com/bell] [--rotate] [--no-restart]');
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(nodeId)) {
    throw new Error(`电脑名字不对：${nodeId}（只能用字母、数字、点、短横线、下划线）`);
  }
  const envFile = getFlag('--env', '/etc/agent-fleet/relay.env');
  const relayUrl = getFlag('--url', '<云服务器地址>').replace(/\/+$/, '');
  const rotate = hasFlag('--rotate');
  const noRestart = hasFlag('--no-restart');

  if (!fs.existsSync(envFile)) {
    throw new Error(`没找到云服务器的配置文件：${envFile}。先在云服务器上运行 soloyard setup-relay，或用 --env 指定位置`);
  }
  const bakFile = `${envFile}.bak`;
  fs.copyFileSync(envFile, bakFile);
  try { fs.chmodSync(bakFile, 0o600); } catch { /* ignore */ }

  const text = fs.readFileSync(envFile, 'utf8');
  const m = text.match(/^NODE_TOKENS=(.+)$/m);
  if (!m) throw new Error(`${envFile} 中未找到 NODE_TOKENS= 行`);
  const raw = m[1].trim();
  const quote = raw.length >= 2 && raw[0] === raw[raw.length - 1] && (raw[0] === '"' || raw[0] === "'") ? raw[0] : '';
  const tokens = JSON.parse(quote ? raw.slice(1, -1) : raw);
  const created = !tokens[nodeId] || rotate;
  if (created) tokens[nodeId] = crypto.randomBytes(24).toString('base64url');
  const token = tokens[nodeId];

  const newVal = JSON.stringify(tokens);
  const newLine = `NODE_TOKENS=${quote}${newVal}${quote}`;
  const updated = text.slice(0, m.index) + newLine + text.slice(m.index + m[0].length);
  const tmpFile = `${envFile}.tmp`;
  fs.writeFileSync(tmpFile, updated, { mode: 0o600 });
  fs.renameSync(tmpFile, envFile);
  try { fs.chmodSync(envFile, 0o600); } catch { /* ignore */ }

  if (!noRestart && process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['restart', 'bell-relay.service'], { stdio: 'inherit' });
    } catch {
      console.error('提示：自动重启 bell-relay.service 失败，请手动执行：systemctl restart bell-relay.service');
    }
  }

  console.log(`${created ? '已添加' : '已经有'}电脑 ${nodeId}（现在共 ${Object.keys(tokens).length} 台）`);
  console.log(`在目标电脑执行：\n  soloyard join ${relayUrl} ${token} --pc ${nodeId}`);
}

function cmdJoin() {
  if (!args[1] || !args[2] || args[1].startsWith('--') || args[2].startsWith('--')) {
    throw new Error('用法：soloyard join <中继地址> <节点密钥> [--pc <电脑名字>]');
  }
  const { url: relayUrl, token, pc: joinPc } = parseJoinCommand(args.join(' '));
  if (joinPc && !/^[a-z0-9][a-z0-9-]{0,30}$/.test(joinPc)) {
    throw new Error('电脑名字只能用小写英文、数字和短横线，最多 31 个字');
  }
  const cfgPath = defaultConfigPath();
  const base = relayUrl.replace(/\/+$/, '').replace(/\/events$/i, '');
  const existing = readJsonSafe(cfgPath, {
    schemaVersion: SCHEMA_VERSION,
    pc: getFlag('--pc', os.hostname().split('-')[0].toLowerCase().replace(/[^a-z0-9-]/g, '-')),
    ui: { enabled: true, host: '127.0.0.1', port: 4310, locale: systemLocale() },
    slots: { total: 2, gpu: 0, unity: 0 },
    customAdaptersDir: './my-adapters',
    projects: [],
  });
  existing.pc = getFlag('--pc', existing.pc);
  existing.trigger = {
    mode: 'bell-sse',
    url: `${base}/events`,
    ackUrl: `${base}/ack`,
    token,
    debounceMs: 30_000,
    degradeAfterMs: 300_000,
  };
  writeJsonAtomic(cfgPath, existing);
  console.log(`已连到云服务器 ${base}，这台电脑叫 ${existing.pc}`);
  console.log('下一步：运行 soloyard up');
}

// Only npm projects declare their test command; anything else has to be filled in by hand.
function cmdSetupRepo() {
  if (!args[1] || args[1].startsWith('--')) throw new Error('用法：soloyard setup-repo <项目文件夹>（就在当前文件夹安装请写一个点：soloyard setup-repo .）');
  const targetDir = path.resolve(args[1]);
  if (!fs.existsSync(path.join(targetDir, '.git'))) {
    throw new Error(`${targetDir} 不是 Git 仓库根目录`);
  }
  const mergeBy = getFlag('--merge-by') ?? '';
  if (mergeBy && !['computer', 'github'].includes(mergeBy)) throw new Error('--merge-by 只能写 computer（这台电脑，免费）或 github');
  const pc = readJsonSafe(defaultConfigPath(), null)?.pc ?? '';
  if (mergeBy === 'computer' && !pc) throw new Error('这台电脑还没有配置，先运行 soloyard up，再来这一步');
  const { branch, policy: installed, backupDir, changed, unusedTests } = setupRepo(targetDir, {
    mergeBy, computer: pc,
    templatesDir: path.join(ROOT, 'templates'),
    branch: getFlag('--branch') ?? '',
    force: hasFlag('--force'),
    testCommand: detectTestCommand(targetDir),
  });
  console.log(changed.length ? `已装好自动检查和合并：${targetDir}` : `已经是最新的，没有改动：${targetDir}`);
  for (const f of changed) console.log(`  - ${f}`);
  console.log(`做完的任务会合并到：${branch}（在看板里加这个项目时，分支也填它）`);
  const here = installed.mergeBy === 'computer';
  console.log(here
    ? `由电脑 ${installed.mergeComputer} 测试并合并：不花钱，那台电脑要开着，还要在看板里加上这个项目。想改由 GitHub 合并，加上 --merge-by github`
    : '由 GitHub 测试并合并：私有项目会用掉每个月的免费额度。想改由这台电脑合并，加上 --merge-by computer');
  if (backupDir) console.log(`换下来的旧文件在：${backupDir}`);
  if (installed.verifyMode === 'ci_lint_plus_local_attest') {
    console.log('注意：这个仓库设置为只看员工自己报的测试结果；要在合并前重跑，把 policy.json 的 verifyMode 改成 ci_full。');
  } else if (installed.testCommand?.length) {
    console.log(`合并前会重跑测试：${installed.testCommand.join(' ')}`);
  } else if (unusedTests.length) {
    console.log(`注意：项目里有测试，但合并前还不会跑。要打开，把 .agent-fleet/policy.json 里的 testCommand 改成 ${JSON.stringify(unusedTests)}，requireTests 改成 true。`);
  } else {
    console.log('注意：没找到测试命令，合并前不会重跑测试。请在 .agent-fleet/policy.json 的 testCommand 里填写，例如 ["python3", "-m", "pytest"]。');
  }
  if (!here) console.log('提示：提交前请在 merge-task.yml 确认防循环 actor。');
}

function cmdMigrate() {
  const pollDir = getFlag('--from-poll');
  if (!pollDir) throw new Error('用法：soloyard migrate --from-poll <旧配置目录> [--write <输出路径>]');
  const preview = migrateFromPollDir(path.resolve(pollDir));
  const writeTo = getFlag('--write');
  if (writeTo) {
    for (const warning of preview.warnings) console.warn(warning);
    if (!preview.workerConfig.projects.length && preview.warnings.length) throw new Error('没有可导入的岗位，未写入配置');
    writeJsonAtomic(path.resolve(writeTo), preview.workerConfig);
    console.log(`已写入 ${path.resolve(writeTo)}（旧配置未修改）`);
  } else {
    console.log(JSON.stringify(preview, null, 2));
  }
}

async function cmdInstallService() {
  const cfgPath = defaultConfigPath();
  if (!fs.existsSync(cfgPath)) {
    const created = await createDefaultConfig();
    writeJsonAtomic(cfgPath, created.config);
    console.log(`已自动生成默认配置：${cfgPath}`);
  }
  const startNow = !hasFlag('--no-start');
  const res = installAutoStart(path.join(ROOT, 'bin', 'agent-fleet.mjs'), cfgPath, { startNow });
  console.log(`已开启开机自启（${res.spec.platform} / ${res.spec.kind}）`);
  if (res.spec.filePath) console.log(`  启动文件：${res.spec.filePath}`);
  if (startNow) {
    console.log('已在后台启动，现在可以安全关闭终端。');
    console.log('控制台地址：http://127.0.0.1:4310');
  } else {
    console.log('（--no-start 模式，未立即启动后台进程）');
  }
}

function cmdUninstallService() {
  const cfgPath = defaultConfigPath();
  uninstallAutoStart(cfgPath);
  console.log('已关闭并移除开机自启服务');
}

function cmdStatus() {
  const cfgPath = defaultConfigPath();
  const cfg = loadConfig(cfgPath);
  const out = { pc: cfg.pc, triggerMode: cfg.trigger?.mode ?? 'direct', projects: (cfg.projects ?? []).map(p => p.repo) };
  if (hasFlag('--json')) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`电脑名字：${out.pc}`);
  console.log(`怎么知道有新任务：${out.triggerMode === 'bell-sse' ? '云服务器通知' : '自己每分钟看一次 GitHub'}`);
  console.log(`接的项目：${out.projects.join('、') || '还没有'}`);
}

async function cmdClaim() {
  const sub = args[1];
  const repo = args[2];
  const task = args[3];
  if (sub !== 'release' || !repo || !task) {
    throw new Error('用法：soloyard claim release <owner/repo> <任务号>');
  }
  if (!Number.isInteger(Number(task)) || Number(task) <= 0) throw new Error(`任务号不对：${task}`);
  const cfgPath = defaultConfigPath();
  const cfg = loadConfig(cfgPath);
  const dataDir = cfg.dataDir ?? path.join(os.homedir(), '.agent-fleet-data');
  const mirrorPath = path.join(dataDir, 'mirrors', repo.replace(/[^a-zA-Z0-9._-]/g, '_') + '.git');
  const project = cfg.projects?.find(p => p.repo === repo);
  if (!fs.existsSync(mirrorPath)) throw new Error(`这台电脑没接过项目 ${repo}，没有可以释放的任务`);
  await releaseClaim(mirrorPath, Number(task), { sshKeyPath: project?.sshKeyPath });
  console.log(`已释放 ${repo} 任务 #${task}，别的电脑可以重新接`);
}

async function cmdLogs() {
  const cfgPath = defaultConfigPath();
  const cfg = readJsonSafe(cfgPath, {});
  const dataDir = cfg.dataDir
    ? (path.isAbsolute(cfg.dataDir) ? cfg.dataDir : path.resolve(path.dirname(cfgPath), cfg.dataDir))
    : path.join(os.homedir(), '.agent-fleet-data');
  const runtimeDir = path.join(dataDir, 'runtime');
  const runId = args[1] && !args[1].startsWith('-') ? args[1] : null;
  const follow = hasFlag('-f') || hasFlag('--follow');

  if (!runId) {
    const entries = fs.existsSync(runtimeDir)
      ? fs.readdirSync(runtimeDir, { withFileTypes: true })
          .filter(e => e.isDirectory())
          .map(e => {
            const env = readJsonSafe(path.join(runtimeDir, e.name, 'envelope.json'), {});
            return {
              runId: e.name,
              task: env.task ?? null,
              status: env.status ?? 'running',
              role: env.role ?? '',
              startedAt: env.startedAt ?? null,
            };
          })
          .sort((a, b) => b.runId.localeCompare(a.runId))
          .slice(0, 20)
      : [];
    if (hasFlag('--json')) {
      console.log(JSON.stringify(entries, null, 2));
    } else if (entries.length === 0) {
      console.log('暂无运行日志');
    } else {
      for (const e of entries) console.log(`${e.runId}  #${e.task ?? '?'}  ${e.status}  ${e.role}`);
    }
    return;
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error('非法的 runId');
  const logFile = path.join(runtimeDir, runId, 'output.log');
  if (!fs.existsSync(logFile)) throw new Error(`找不到日志文件：${logFile}`);
  let offset = 0;
  const readNew = () => {
    const stat = fs.statSync(logFile);
    if (stat.size <= offset) return;
    const fd = fs.openSync(logFile, 'r');
    try {
      const buf = Buffer.alloc(stat.size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      process.stdout.write(buf.toString('utf8'));
      offset = stat.size;
    } finally {
      fs.closeSync(fd);
    }
  };
  readNew();
  if (follow) {
    await new Promise(resolve => {
      const t = setInterval(readNew, 500);
      const stop = () => { clearInterval(t); resolve(); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
  }
}

async function cmdUpgrade() {
  const dryRun = hasFlag('--dry-run');
  const res = await applyUpgrade(ROOT, { cfgPath: defaultConfigPath(), dryRun });
  if (res.upToDate) {
    console.log(`已是最新版本 (${res.currentSha})`);
    if (res.skillsRefreshed?.length > 0) {
      console.log(`已同步更新 ${res.skillsRefreshed.length} 个本机 AI Skill`);
    }
    return;
  }
  console.log(`新版 ${res.upgradedTo} 已通过全量 ${res.checkedFiles} 个 .mjs 语法校验与 doctor 自检`);
  if (res.dryRun) {
    console.log('（--dry-run 模式，未切换版本）');
    return;
  }
  console.log(`已安全升级到 ${res.upgradedTo}`);
  if (res.skillsRefreshed?.length > 0) {
    console.log(`已同步更新 ${res.skillsRefreshed.length} 个本机 AI Skill`);
  }
}

// Works on the running console, so this computer and the ones paired with it are all reachable.
// A working copy of a project, wherever it is kept. Plain git works in it afterwards.
async function cmdClone() {
  const [, want, folder] = args;
  if (!want) throw new Error('用法：soloyard clone <项目> [文件夹]');
  const cfg = loadConfig(defaultConfigPath());
  const found = (cfg.projects ?? []).filter(p => [p.repo, p.displayName, p.repo.split('/').pop()].includes(want));
  if (found.length !== 1) throw new Error(`${found.length ? '有几个项目都叫' : '这台电脑没接过项目'} ${want}，可选：${(cfg.projects ?? []).map(p => p.repo).join('、')}`);
  const { repo, branch = 'dev', url = `https://github.com/${repo}.git`, sshKeyPath } = found[0];
  const dir = path.resolve(folder ?? repo.split('/').pop());
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(process.cwd(), ['clone', '-q', '-b', branch, url, dir], { env: { ...sshEnv(sshKeyPath), ...extra }, timeoutMs: 30 * 60_000 }), url);
  } catch (err) { throw new Error(explainGitError(err, { repo, branch }), { cause: err }); }
  const at = parseStoreUrl(url);
  if (at) {
    const env = storeGitEnv();
    fs.chmodSync(path.join(dir, '.git', 'config'), 0o600);
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i += 1) {
      const key = env[`GIT_CONFIG_KEY_${i}`];
      if (!key.endsWith('.extraHeader') || key.includes(`/git/${at.id}/`)) gitExec(dir, ['config', '--local', key, env[`GIT_CONFIG_VALUE_${i}`]]);
    }
  }
  console.log(`取好了：${dir}（${branch} 分支）`);
}

async function cmdProjects() {
  const sub = args[1] ?? '';
  const baseUrl = getFlag('--url', process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const token = getFlag('--token', process.env.AGENT_FLEET_TOKEN || '');
  const call = async (subPath, body) => {
    const res = await fetch(`${baseUrl}${subPath}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    }).catch(() => { throw new Error(`连不上控制台 ${baseUrl}，先运行 soloyard up`); });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `没有成功（HTTP ${res.status}）`);
    return data;
  };
  // --tool dev-1=codex changes a role's AI tool, --tool dev-1= leaves that role out.
  const tools = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '--tool' ? [[a.split('=')[0], a.split('=').slice(1).join('=')]] : [])));
  const dryRun = hasFlag('--dry-run');
  const showRoles = p => p.roles.forEach(r => console.log(`  ${r.id}  ${r.taken ? '那边已有同名岗位，用那边的' : r.id in tools ? (tools[r.id] || '先不要这个岗位') : r.hasCli ? r.cli : `缺 ${r.cli}，用 --tool ${r.id}=别的工具 换一个`}`));

  if (sub === 'export') {
    const repo = getFlag('--repo');
    const text = `${JSON.stringify(await call(`/api/projects/export${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`), null, 2)}\n`;
    const out = getFlag('--out');
    if (!out) return void process.stdout.write(text);
    fs.writeFileSync(out, text);
    console.log(`已存到 ${path.resolve(out)}`);
    return;
  }
  if (sub === 'import' && args[2] && !args[2].startsWith('--')) {
    const file = fs.readFileSync(args[2], 'utf8');
    const preview = await call('/api/projects/import', { file, dryRun: true });
    const repo = getFlag('--repo');
    const picks = preview.projects.filter(p => (repo ? p.repo === repo : hasFlag('--overwrite') || !p.exists));
    for (const p of preview.projects) {
      console.log(`${p.repo}${p.exists ? '（这台已经接了）' : ''}${picks.includes(p) ? '' : '  跳过，要覆盖就加 --overwrite'}`);
      showRoles({ roles: p.roles.map(r => ({ ...r, taken: false })) });
    }
    if (dryRun || !picks.length) return;
    const { results } = await call('/api/projects/import', { file, dryRun: false, projects: picks.map(p => ({ repo: p.repo, tools })) });
    for (const r of results) console.log(r.ok ? `已导入 ${r.repo}${r.warning ? `，但还读不到它：${r.warning}` : ''}` : `没导入 ${r.repo}：${r.error}`);
    if (results.some(r => !r.ok)) process.exitCode = 1;
    return;
  }
  const move = { repo: getFlag('--repo'), from: getFlag('--from', 'local'), to: getFlag('--to') };
  if (sub === 'move' && move.repo && move.to) {
    const plan = await call('/api/projects/move', { ...move, dryRun: true });
    console.log(`${move.repo}：${plan.from} → ${plan.to}`);
    showRoles(plan.project);
    if (plan.running.length) console.log(`${plan.from} 正在做 #${plan.running.join('、#')}，等做完才能搬`);
    if (dryRun) return;
    const done = await call('/api/projects/move', { ...move, tools, keepWatching: hasFlag('--keep-watching'), dryRun: false });
    console.log(`已搬到 ${done.to}`);
    return;
  }
  throw new Error('用法：soloyard projects export [--repo R] [--out 文件] | import <文件> [--repo R] [--overwrite] | move --repo R [--from 电脑] --to 电脑 [--keep-watching]；都可以加 --tool 岗位=工具、--dry-run');
}

async function cmdGc() {
  const cfgPath = defaultConfigPath();
  const cfg = readJsonSafe(cfgPath, {});
  const dataDir = cfg.dataDir
    ? (path.isAbsolute(cfg.dataDir) ? cfg.dataDir : path.resolve(path.dirname(cfgPath), cfg.dataDir))
    : path.join(os.homedir(), '.agent-fleet-data');
  const maxAgeDays = Number(getFlag('--days', '14'));
  const maxRuns = Number(getFlag('--keep', '200'));
  const dryRun = hasFlag('--dry-run');
  const pruneGitMirrors = !hasFlag('--no-mirrors');
  const activeWorkspaceNames = Array.isArray(cfg.projects) ? expectedWorkspaceNames(cfg) : null;
  const forceDirtyWorkspaces = hasFlag('--force-dirty');
  const res = await runMaintenance({
    dataDir,
    maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays >= 0 ? maxAgeDays : 14,
    maxRuns: Number.isFinite(maxRuns) && maxRuns >= 0 ? maxRuns : 200,
    activeWorkspaceNames,
    forceDirtyWorkspaces,
    pruneGitMirrors,
    dryRun,
  });
  if (hasFlag('--json')) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const freedMb = (res.runtime.freedBytes / (1024 * 1024)).toFixed(2);
  console.log(`${dryRun ? '[预览] ' : ''}维护清理完成（${dataDir}）：`);
  console.log(`  运行日志：清理 ${res.runtime.removed} 个，保留 ${res.runtime.kept} 个，释放 ${freedMb} MB`);
  if (res.workspaces && (res.workspaces.removed > 0 || res.workspaces.skippedDirty > 0)) {
    const wsFreedMb = (res.workspaces.freedBytes / (1024 * 1024)).toFixed(2);
    console.log(`  没人用的文件夹：清理 ${res.workspaces.removed} 个，跳过未提交 ${res.workspaces.skippedDirty} 个，释放 ${wsFreedMb} MB`);
  }
  console.log(`  审计日志：${res.audit.rotated ? `已轮转（原 ${(res.audit.previousBytes / 1024).toFixed(1)} KB -> audit.log.1）` : '无需轮转'}`);
  if (pruneGitMirrors) {
    console.log(`  Git 镜像：检查 ${res.mirrors.checked} 个，维护 ${res.mirrors.pruned} 个`);
  }
}

async function cmdMcp() {
  const baseUrl = getFlag('--url', process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310');
  const token = getFlag('--token', process.env.AGENT_FLEET_TOKEN || '');
  await startMcpStdioServer({ baseUrl, token });
}

function cmdSetupAgent() {
  const targets = getFlag('--target', 'auto');
  const url = getFlag('--url', process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310');
  const dryRun = hasFlag('--dry-run') || hasFlag('--print');
  const quiet = hasFlag('--quiet');
  const res = setupAgentIntegrations({ repoRoot: ROOT, targets, url, dryRun });
  if (hasFlag('--print')) {
    console.log(JSON.stringify(res.mcpSnippet, null, 2));
    return;
  }
  if (hasFlag('--json')) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (quiet) {
    const count = res.mcpConfigured.length + res.skillsInstalled.length;
    if (count > 0) {
      console.log(`    Auto-integrated AI clients: skills=${res.skillsInstalled.map(x => x.client).join(',') || 'none'} mcp=${res.mcpConfigured.map(x => x.client).join(',') || 'none'}`);
    }
    return;
  }
  console.log(dryRun ? '预览模式（未写入文件）：' : '已完成外部 AI Agent 接入：');
  if (res.skillsInstalled.length) {
    console.log('  已安装 Skill:');
    for (const s of res.skillsInstalled) console.log(`    - [${s.client}] ${s.path}`);
  }
  if (res.mcpConfigured.length) {
    console.log('  已配置 MCP Server:');
    for (const m of res.mcpConfigured) console.log(`    - [${m.client}] ${m.path}`);
  }
  if (!res.skillsInstalled.length && !res.mcpConfigured.length) {
    console.log('  未检测到已安装的 AI 客户端目录，可手动粘贴以下 MCP 配置：');
    console.log(JSON.stringify(res.mcpSnippet, null, 2));
  }
}

async function cmdTasks() {
  const sub = args[1] ?? 'list';
  const baseUrl = getFlag('--url', process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
  const token = getFlag('--token', process.env.AGENT_FLEET_TOKEN || '');
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  if (sub === 'list') {
    const res = await fetch(`${baseUrl}/api/tasks`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`获取任务列表失败（HTTP ${res.status}）`);
    const data = await res.json();
    let tasks = data.tasks ?? [];
    const repoFilter = getFlag('--repo');
    const statusFilter = getFlag('--status');
    if (repoFilter) tasks = tasks.filter(t => t.repo === repoFilter);
    if (statusFilter) tasks = tasks.filter(t => t.status === statusFilter);
    if (hasFlag('--json')) {
      console.log(JSON.stringify({ count: tasks.length, tasks }, null, 2));
      return;
    }
    if (tasks.length === 0) {
      console.log('暂无匹配任务');
      return;
    }
    for (const t of tasks) {
      console.log(`#${t.id} [${t.status}] (${t.repo}) ${t.title}${t.doer ? ` · ${t.doer}` : ''}`);
    }
    return;
  }

  if (sub === 'add') {
    const repo = getFlag('--repo');
    const title = getFlag('--title');
    if (!repo || !title) {
      throw new Error('用法：soloyard tasks add --repo <owner/repo> --title "<任务标题>" [--branch dev] [--assignee dev-1] [--note "..."] [--depends 1,2 [--depends-accepted]] [--review-mode auto|manager|manual|step|concentrated|batch] [--dry-run] [--json]');
    }
    // Go through the running service: it knows the roles of every computer and refuses a wrong name.
    const viaService = await fetch(`${baseUrl}/api/tasks/add`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo,
        title,
        ...(getFlag('--branch') ? { branch: getFlag('--branch') } : {}),
        assignee: getFlag('--assignee', ''),
        note: getFlag('--note', ''),
        dependsOn: getFlag('--depends', ''),
        reviewMode: getFlag('--review-mode') ?? undefined,
        dependsAccepted: hasFlag('--depends-accepted'),
        dryRun: hasFlag('--dry-run'),
      }),
      signal: AbortSignal.timeout(90_000),
    }).catch(err => {
      if (err?.name === 'TimeoutError') throw new Error('等太久没有回应，先用 soloyard tasks list 看看任务加上没有');
      return null;
    });
    let out;
    if (viaService) {
      out = await viaService.json().catch(() => ({}));
      if (!viaService.ok) throw new Error(out.error || `派任务失败（HTTP ${viaService.status}）`);
    } else {
      const cfg = readJsonSafe(defaultConfigPath(), {});
      const proj = (cfg.projects ?? []).find(p => p.repo === repo);
      const mode = getFlag('--review-mode') ?? proj?.reviewPolicy?.defaultMode ?? cfg.reviewPolicy?.defaultMode ?? 'auto';
      out = await dispatchPlanTask({
        repo,
        url: proj?.url ?? null,
        branch: getFlag('--branch', proj?.branch ?? 'dev'),
        title,
        assignee: getFlag('--assignee', ''),
        note: getFlag('--note', ''),
        dependsOn: getFlag('--depends', ''),
        reviewMode: mode === 'auto+batch' ? 'auto' : mode,
        dependsAccepted: hasFlag('--depends-accepted'),
        sshKeyPath: proj?.sshKeyPath ?? null,
        dryRun: hasFlag('--dry-run'),
      });
      out.warning = '后台服务没开，没法核对岗位名；任务已写进任务表';
    }
    if (hasFlag('--json')) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`${out.dryRun ? '[预览，没有真的派] ' : '已派：'}#${out.id} ${title}`);
      if (out.warning) console.log(`注意：${out.warning}`);
    }
    return;
  }

  if (sub === 'logs') {
    const runId = args[2];
    if (!runId) throw new Error('用法：soloyard tasks logs <runId> [--url URL] [--json]');
    const res = await fetch(`${baseUrl}/api/logs/${encodeURIComponent(runId)}`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`获取运行日志失败（HTTP ${res.status}）`);
    const data = await res.json();
    if (hasFlag('--json')) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      if (!data.envelope && !data.log) throw new Error(`没有这次运行的记录：${runId}`);
      if (data.envelope) console.log(JSON.stringify(data.envelope, null, 2));
      if (data.log) console.log('\n--- LOG ---\n' + data.log);
    }
    return;
  }

  if (sub === 'intervene') {
    const repo = getFlag('--repo');
    const task = Number(getFlag('--task'));
    if (!repo || !Number.isInteger(task) || task <= 0) {
      throw new Error('用法：soloyard tasks intervene --repo <owner/repo> --task <N> [--cli <cli>] [--role <role>] [--model <m>] [--instruction "..."] [--force-release] [--dry-run] [--url URL] [--json]');
    }
    const res = await fetch(`${baseUrl}/api/control/intervene`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo,
        task,
        roleId: getFlag('--role', ''),
        cli: getFlag('--cli', ''),
        model: getFlag('--model', ''),
        instruction: getFlag('--instruction', ''),
        forceRelease: hasFlag('--force-release'),
        dryRun: hasFlag('--dry-run'),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `介入失败（HTTP ${res.status}）`);
    if (hasFlag('--json')) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`${data.dryRun ? '[预览] ' : ''}已发起 AI 介入：${data.repo} #${data.task} → ${data.role} (${data.cli}/${data.model})`);
    }
    return;
  }

  if (sub === 'review') {
    const repo = getFlag('--repo');
    const task = Number(getFlag('--task'));
    const verdict = hasFlag('--accept') ? 'accept' : hasFlag('--redo') ? 'redo' : '';
    if (!repo || !Number.isInteger(task) || task <= 0 || !verdict) {
      throw new Error('用法：soloyard tasks review --repo <owner/repo> --task <任务号> --accept | --redo --note "哪里要改" [--json]');
    }
    const res = await fetch(`${baseUrl}/api/tasks/review`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, task, verdict, note: getFlag('--note', ''), reviewer: getFlag('--reviewer', '') }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `验收失败（HTTP ${res.status}）`);
    console.log(hasFlag('--json') ? JSON.stringify(data, null, 2) : `#${data.id} ${data.title}：${verdict === 'accept' ? '验收通过' : '已打回重做'}`);
    return;
  }

  throw new Error(`没有这个命令：tasks ${sub}（可用：list、add、review、intervene、logs）`);
}

const HELP_EN = `soloyard — the AIs on your machines pick up work by themselves

Every day
  soloyard up                       start the service and the console (http://127.0.0.1:4310)
  soloyard status [--json]          projects on this machine
  soloyard doctor [--smoke]         check AI tools, sign-ins and disk space
  soloyard env [install]            check the basic tools; add install to get what is missing
  soloyard env install-cli NAME     install one AI tool
  soloyard self-check [--cli TOOL] [--show]   let the AIs here find out what they can do and what is missing
  soloyard logs [RUN_ID] [-f]       run logs
  soloyard upgrade [--dry-run]      update to the latest version (checked first, kept back if it fails)

Tasks
  soloyard tasks list [--repo R] [--status S]
  soloyard tasks add --repo R --title "what to do" [--assignee ROLE] [--depends 1,2 [--depends-accepted]] [--review-mode auto|manager|manual|step|concentrated|batch] [--note "when it is done"] [--dry-run]
  soloyard tasks review --repo R --task N --accept | --redo --note "what to change"
  soloyard tasks intervene --repo R --task N [--cli TOOL] [--instruction "..."]
  soloyard tasks logs <RUN_ID>
  soloyard claim release <owner/repo> <TASK>   release a stuck task so another machine can take it

Move and back up
  soloyard projects export [--repo R] [--out FILE]    save project settings to a file (no passwords or keys)
  soloyard projects import <FILE> [--overwrite]      import from a file
  soloyard projects move --repo R [--from MACHINE] --to MACHINE [--keep-watching]   hand a project to another machine
    the last two take --tool ROLE=TOOL (change the AI) and --dry-run (only look)

Setup and more machines
  soloyard init [--force]           create the settings (existing ones are left alone)
  soloyard install | uninstall      start with the computer: on | off
  soloyard setup-repo <FOLDER>      add automatic checks and merging to a project
                 [--branch <name>] [--force]   merge into this branch / replace changed files (old ones are backed up)
                 [--merge-by computer|github]  who tests and merges: this computer (free) / GitHub (uses its minutes)
  soloyard setup-relay [--url URL]  create settings for the notification service on a cloud server
  soloyard relay-node add <MACHINE>   add a machine on the cloud server
  soloyard join <URL> <KEY> [--pc NAME]   connect this machine to the cloud server
  soloyard migrate --from-poll <FOLDER>    preview how old poll.mjs settings convert

For AIs
  soloyard setup-agent [--print]    let AI apps on this machine operate the fleet
  soloyard mcp [--url URL]          start the MCP server (called by AI apps)

Maintenance
  soloyard run [--dry-run]          service only, no console
  soloyard ui [--port 4310]         console only, takes no work
  soloyard gc [--days 14] [--keep 200] [--dry-run]   remove old logs
  soloyard version                  show the version

Language: "ui": { "locale": "en-US" } or "zh-CN" in worker.json, or AGENT_FLEET_LANG=en|zh for one command.
`;

function printHelp() {
  if (lang === 'en') return console.log(HELP_EN);
  console.log(`soloyard — 让几台电脑上的 AI 自动接活

日常
  soloyard up                       启动后台和控制台（http://127.0.0.1:4310）
  soloyard status [--json]          看这台电脑接了哪些项目
  soloyard doctor [--smoke]         体检：AI 工具装没装、登没登录、硬盘够不够
  soloyard env [install]            看基础工具齐不齐；加 install 自动补齐
  soloyard env install-cli 名字      装一个 AI 工具
  soloyard self-check [--cli 工具] [--show]   让这台电脑上的 AI 自己查能做什么、缺什么
  soloyard logs [运行编号] [-f]      看运行日志
  soloyard upgrade [--dry-run]      更新到最新版（先自检，不过不换）

任务
  soloyard tasks list [--repo R] [--status S]
  soloyard tasks add --repo R --title "做什么" [--assignee 岗位] [--depends 1,2 [--depends-accepted]] [--review-mode auto|manager|manual|step|concentrated|batch] [--note "验收标准"] [--dry-run]
  soloyard tasks review --repo R --task N --accept | --redo --note "哪里要改"
  soloyard tasks intervene --repo R --task N [--cli 工具] [--instruction "..."]
  soloyard tasks logs <运行编号>
  soloyard claim release <owner/repo> <任务号>   任务卡住时放开，让别的电脑重新接

换电脑、备份
  soloyard clone <项目> [文件夹]     取一份代码到这台电脑，存在哪都行
  soloyard projects export [--repo R] [--out 文件]    把项目设置存成文件（没有密码和密钥）
  soloyard projects import <文件> [--overwrite]      从文件导入
  soloyard projects move --repo R [--from 电脑] --to 电脑 [--keep-watching]   交给另一台电脑做
    后两个可加 --tool 岗位=工具（换 AI）、--dry-run（只看不改）

安装和多台电脑
  soloyard init [--force]           生成配置（已有配置时不动它）
  soloyard install | uninstall      打开 | 关闭开机自动启动
  soloyard setup-repo <项目文件夹>   给项目装上自动检查和合并
                 [--branch <分支>] [--force]   合并到哪个分支 / 换掉改过的旧文件（会先备份）
                 [--merge-by computer|github]  由谁测试并合并：这台电脑（免费）/ GitHub（会用掉免费额度）
  soloyard setup-relay [--url 网址]  生成云服务器通知服务的配置
  soloyard relay-node add <电脑名字>  在云服务器上加一台电脑
  soloyard join <地址> <密钥> [--pc 名字]  把这台电脑接到云服务器
  soloyard migrate --from-poll <文件夹>    预览旧版 poll.mjs 配置怎么转换

给 AI 用
  soloyard setup-agent [--print]    让本机的 AI 软件能直接操作车队
  soloyard mcp [--url URL]          启动 MCP 服务（由 AI 软件自己调用）

维护
  soloyard run [--dry-run]          只跑后台，不开控制台
  soloyard ui [--port 4310]         只开控制台，不接活
  soloyard gc [--days 14] [--keep 200] [--dry-run]   清理旧日志
  soloyard version                  看版本
`);
}

ensureLocalBinOnPath(localBinDir());

try {
  switch (cmd) {
    case 'init': await cmdInit(); break;
    case 'doctor': await cmdDoctor(); break;
    case 'env': await cmdEnv(); break;
    case 'self-check': await cmdSelfCheck(); break;
    case 'up':
    case 'start': await cmdRun({ withUi: true }); break;
    case 'run': await cmdRun({ withUi: false }); break;
    case 'ui': await cmdUi(); break;
    case 'mcp': await cmdMcp(); break;
    case 'setup-agent': cmdSetupAgent(); break;
    case 'tasks': await cmdTasks(); break;
    case 'setup-relay': await cmdSetupRelay(); break;
    case 'relay-node': cmdRelayNode(); break;
    case 'join': cmdJoin(); break;
    case 'setup-repo': cmdSetupRepo(); break;
    case 'migrate': cmdMigrate(); break;
    case 'install': await cmdInstallService(); break;
    case 'uninstall': cmdUninstallService(); break;
    case 'status': cmdStatus(); break;
    case 'claim': await cmdClaim(); break;
    case 'logs': await cmdLogs(); break;
    case 'projects': await cmdProjects(); break;
    case 'clone': await cmdClone(); break;
    case 'gc': await cmdGc(); break;
    case 'upgrade': await cmdUpgrade(); break;
    case 'version':
    case '--version':
    case '-v': {
      const v = getRepoVersion(ROOT);
      console.log(`soloyard ${readJsonSafe(path.join(ROOT, 'package.json'), {}).version ?? ''} (${v?.sha ?? '未知版本'})`);
      break;
    }
    case 'help':
    case '--help':
    case '-h': printHelp(); break;
    default:
      throw new Error(`没有这个命令：${cmd}。运行 soloyard help 看全部命令`);
  }
} catch (err) {
  console.error(`错误：${err?.message ?? err}`);
  process.exit(1);
}
