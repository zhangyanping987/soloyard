// Three-layer auto-discovery & doctor check:
//   L1: static environment (Node, Git, gh, bwrap, disk, GPU, Unity, localTools like ComfyUI)
//   L2: CLI adapters (installed, version lock, 3-tier auth check including `ready (lazy)`)
//   L3: optional --smoke live arithmetic + temp file write check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeVersion } from '../adapters/base.mjs';
import { loadAdapters } from '../adapters/index.mjs';
import { resolveEffort, resolveModelPolicy } from './model-policy.mjs';
import { probeComfyUi } from '../tools/comfyui-tool.mjs';
import { runAcpProcess } from './acp-client.mjs';
import { inTheirLanguage } from './lang.mjs';
import { runWebhookJob, WEBHOOK_ENV, webhookFingerprint } from './webhook-job.mjs';
import { extractQuotaHintFromText } from './accounts.mjs';
import { detectLocalCliAuth, getCliLoginMeta, listCliEnvKeyNames, loadCliEnv } from './cli-auth.mjs';
import { assertCliEnabled } from './config-store.mjs';
import { appsWithoutCli, formatRecommended, listAiApps, recommendClis } from './desktop-apps.mjs';
import { listPlugins, pluginAllows } from './plugins.mjs';
import { scanRecoveryWorkspaces } from './maintenance.mjs';
import { detectHardware, findBinary, getSandboxCapability, recommendSlotsForHardware, sanitizeEnv, spawnProcess, wrapSandbox, removeTempDir } from './platform.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

function smokeCachePath(dataDir) {
  return path.join(dataDir, 'cli-smoke.json');
}

function loadSmokeCache(dataDir) {
  if (!dataDir) return {};
  const data = readJsonSafe(smokeCachePath(dataDir), {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function saveSmokeRecord(dataDir, name, record) {
  if (!dataDir || !name) return;
  const cache = loadSmokeCache(dataDir);
  cache[String(name)] = record;
  writeJsonAtomic(smokeCachePath(dataDir), cache);
}

export function clearSmokeRecord(dataDir, name) {
  if (!dataDir || !name) return;
  const f = smokeCachePath(dataDir);
  if (!fs.existsSync(f)) return;
  const cache = loadSmokeCache(dataDir);
  if (!(name in cache)) return;
  delete cache[name];
  writeJsonAtomic(f, cache);
}

function classifySmokeOutcome({ ok, reached, fileWritten, timedOut, errClass }) {
  if (ok && reached) return { kind: 'reached', label: '叫得到' };
  if (ok && fileWritten) return { kind: 'ready_code', label: '可写代码' };
  if (ok && !fileWritten) return { kind: 'chat_only', label: '仅对话' };
  if (timedOut) return { kind: 'timeout', label: '测试超时' };
  switch (errClass?.kind) {
    case 'need_login': return { kind: 'need_login', label: '未登录' };
    case 'quota_exceeded': return { kind: 'quota_exceeded', label: '额度受限' };
    case 'access_blocked': return { kind: 'access_blocked', label: '访问受限' };
    case 'sandbox_error': return { kind: 'sandbox_error', label: '沙箱失败' };
    case 'network_error': return { kind: 'network_error', label: '网络异常' };
    default: return { kind: 'error', label: '异常退出' };
  }
}

// Tools that a plugin describes completely, so they can be connected as soon as they are found.
// Tools of one plugin are versions of the same product (Cursor became Grok Build), so one of them is enough.
const pluginProbes = config => listPlugins().filter(p => pluginAllows(config, p.id))
  .flatMap(p => Object.values(p.tools).filter(t => t.binaries).map(t => ({ ...t, family: p.id })));

export const MIN_FREE_DISK_GB = 5;
const TIGHT_DISK_GB = 15;

// Below the limit no new task starts. A little above it work goes on, with a word in advance.
export function diskAlert(freeGb, minFreeDiskGb = MIN_FREE_DISK_GB) {
  if (freeGb === null) return null;
  if (freeGb >= minFreeDiskGb) {
    if (freeGb >= TIGHT_DISK_GB || minFreeDiskGb !== MIN_FREE_DISK_GB) return null;
    return {
      level: 'warn', code: 'disk_low', conclusion: `本机磁盘还剩 ${freeGb}GB，不多了`,
      action: `现在还能干活，低于 ${minFreeDiskGb}GB 会先停下不接新任务`, fixCommand: '',
    };
  }
  return {
    level: 'bad',
    code: 'disk_low',
    conclusion: `本机磁盘只剩 ${freeGb}GB，先不接新任务了`,
    action: `清理到 ${minFreeDiskGb}GB 以上会自动接着做`,
    fixCommand: '',
  };
}

export function recoveryAlert(scan, { warnGb = 1 } = {}) {
  if (!scan || !scan.count || (scan.totalGb < warnGb && !scan.staleCount)) return null;
  let conclusion;
  if (scan.totalGb >= 0.1) {
    conclusion = `旧暂存目录（${scan.count} 个）共占 ${scan.totalGb}GB 磁盘`;
  } else if ((scan.totalBytes ?? 0) >= 1024 * 1024) {
    const mb = Math.max(1, Math.round(scan.totalBytes / (1024 ** 2)));
    conclusion = `旧暂存目录（${scan.count} 个）共占 ${mb}MB 磁盘`;
  } else {
    conclusion = `旧暂存目录（${scan.count} 个）占不到 1MB 磁盘`;
  }
  return {
    level: 'warn',
    code: 'recovery_leftovers',
    conclusion,
    action: '确认里面没有要留的改动后，可到数据目录 workspaces/.recovery-* 手动删掉腾出空间',
    fixCommand: '',
  };
}

export async function runDoctor(config = {}, { smoke = false, baseDir = process.cwd() } = {}) {
  const dataDir = config.dataDir ?? path.join(os.homedir(), '.agent-fleet-data');
  const minFreeDiskGb = config.minFreeDiskGb ?? MIN_FREE_DISK_GB;
  const hw = detectHardware(fs.existsSync(dataDir) ? dataDir : os.homedir());
  const gitBin = findBinary('git');
  const ghBin = findBinary('gh');

  const alerts = [];
  const disk = diskAlert(hw.freeDiskGb, minFreeDiskGb);
  if (disk) alerts.push(disk);
  const recovery = scanRecoveryWorkspaces(path.join(dataDir, 'workspaces'));
  const recAlert = recoveryAlert(recovery);
  if (recAlert) alerts.push(recAlert);

  // Probe declared local capabilities (e.g. ComfyUI)
  const localTools = {};
  if (config.localTools?.comfyui) {
    const endpoint = config.localTools.comfyui.endpoint ?? 'http://127.0.0.1:8188';
    const probe = await probeComfyUi(endpoint);
    localTools.comfyui = { endpoint, status: probe.online ? 'online' : 'offline', ...probe };
    if (!probe.online) {
      alerts.push({
        level: 'warn',
        code: 'comfyui_offline',
        conclusion: `本机 ComfyUI 未启动（${endpoint}）`,
        action: '打开 ComfyUI 后自动恢复出图接单',
        fixCommand: '',
      });
    }
  }
  if (hw.unity) {
    localTools.unity = { status: 'online', binary: hw.unity };
  }

  const adapters = await loadAdapters({
    customAdaptersDir: config.customAdaptersDir ?? null,
    baseDir,
  });

  const disabledSet = new Set(config.disabledClis ?? []);
  const smokeCache = loadSmokeCache(dataDir);
  const clis = [];
  for (const adapter of adapters.values()) {
    const disabled = disabledSet.has(adapter.name);
    const meta = getCliLoginMeta(adapter.name, adapter);
    // Strict full-path block: NEVER spawn adapter.detect() (e.g. `claude --version`), checkAuth(), or smoke on disabled CLIs.
    if (disabled) {
      clis.push({
        name: adapter.name,
        displayName: adapter.displayName,
        builtin: Boolean(adapter.builtin),
        disabled: true,
        installed: false,
        bin: null,
        version: null,
        protocol: adapter.protocol ?? 'cli',
        args: Array.isArray(adapter.argsTemplate) ? adapter.argsTemplate : null,
        status: 'disabled',
        fixHint: '已在 disabledClis 中禁用',
        fixCommand: '',
        lastSmoke: null,
        localAuth: { detected: false, source: null, label: '', mtimeMs: null, accountLabel: '' },
        billingMode: null,
        loginMeta: {
          loginCommand: meta.loginCommand,
          loginMode: meta.loginMode,
          canWebLogin: false,
          envKeys: meta.envKeys,
          configuredKeys: listCliEnvKeyNames(dataDir, adapter.name),
        },
      });
      continue;
    }
    const detected = adapter.detect();
    const extraEnv = loadCliEnv(dataDir, adapter.name);
    const auth = adapter.checkAuth(detected, { extraEnv });
    const localAuth = detected.installed
      ? detectLocalCliAuth(adapter.name, { extraEnv })
      : { detected: false, source: null, label: '', mtimeMs: null, accountLabel: '' };
    let lastSmoke = smokeCache[adapter.name] ?? null;
    if (lastSmoke?.kind === 'need_login' && localAuth.detected && Number.isFinite(localAuth.mtimeMs)) {
      const testedMs = Date.parse(lastSmoke.testedAt || '');
      if (Number.isFinite(testedMs) && localAuth.mtimeMs > testedMs) {
        clearSmokeRecord(dataDir, adapter.name);
        delete smokeCache[adapter.name];
        lastSmoke = null;
      }
    }
    let billingMode = null;
    if (detected.installed && adapter.protocol !== 'webhook') {
      const apiKeys = Array.isArray(meta.envKeys) ? meta.envKeys : [];
      const savedKey = apiKeys.find(k => typeof extraEnv?.[k] === 'string' && extraEnv[k].trim().length > 0);
      const hostEnvKey = !savedKey ? apiKeys.find(k => typeof process.env?.[k] === 'string' && process.env[k].trim().length > 0) : null;
      if (savedKey) {
        billingMode = { kind: 'api_key', envKey: savedKey, source: 'saved', label: `API 计费 (${savedKey})` };
      } else if (hostEnvKey) {
        billingMode = { kind: 'api_key', envKey: hostEnvKey, source: 'host_env', label: `API 计费 (${hostEnvKey})` };
      } else if (localAuth.source === 'local-session' || lastSmoke?.kind === 'ready_code' || auth.status === 'ready') {
        billingMode = { kind: 'subscription', envKey: null, source: 'oauth', label: '订阅 / OAuth 登录' };
      }
    }
    const entry = {
      ...(adapter.protocol === 'webhook' ? { webhookHash: webhookFingerprint(extraEnv[WEBHOOK_ENV.url]) } : {}),
      name: adapter.name,
      displayName: adapter.displayName,
      builtin: Boolean(adapter.builtin),
      disabled,
      installed: detected.installed,
      bin: detected.bin,
      version: detected.version,
      protocol: adapter.protocol ?? 'cli',
      args: Array.isArray(adapter.argsTemplate) ? adapter.argsTemplate : null,
      status: auth.status,
      fixHint: auth.fixHint ?? '',
      fixCommand: auth.fixCommand ?? '',
      lastSmoke,
      localAuth,
      billingMode,
      loginMeta: {
        loginCommand: meta.loginCommand,
        loginMode: meta.loginMode,
        canWebLogin: Array.isArray(meta.loginArgs),
        envKeys: meta.envKeys,
        configuredKeys: listCliEnvKeyNames(dataDir, adapter.name),
      },
    };

    if (!disabled && detected.installed && auth.status === 'need_login') {
      alerts.push({
        level: 'bad',
        code: `cli_login:${adapter.name}`,
        conclusion: `${adapter.displayName} 登录已失效`,
        action: '在终端重新登录后自动恢复',
        fixCommand: auth.fixCommand ?? '',
      });
    }
    if (!disabled && detected.installed && auth.status === 'version_mismatch') {
      alerts.push({
        level: 'bad',
        code: `cli_version:${adapter.name}`,
        conclusion: `${adapter.displayName} 版本不匹配，已停用`,
        action: auth.fixHint,
        fixCommand: auth.fixCommand ?? '',
      });
    }

    if (!disabled && smoke && detected.installed && ['ready', 'ready (lazy)'].includes(auth.status)) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `af-smoke-${adapter.name}-`));
      try {
        const prompt = 'Compute 130 + 457 and write "587" into smoke.txt. Reply with 587.';
        const built = adapter.buildCommand({ bin: detected.bin, prompt, workdir: tmpDir });
        const wrapped = wrapSandbox(built.cmd, built.args, {
          workdir: tmpDir,
          useBwrap: config.useBwrap !== false,
          sandboxBackend: config.sandboxBackend,
          containerConfig: config.containerSandbox ?? null,
          extraConfigDirs: [...(config.sandboxExtraConfigDirs ?? []), ...(adapter.configDirs ?? [])],
          extraShareDirs: [...(config.sandboxExtraShareDirs ?? []), ...(adapter.shareDirs ?? [])],
          disabledClis: config.disabledClis ?? [],
          hideDirs: config.sandboxHideDirs ?? [],
        });
        const proto = built.protocol ?? adapter.protocol ?? 'cli';
        const res = proto === 'acp'
          ? await runAcpProcess(wrapped.cmd, wrapped.args, {
              cwd: tmpDir,
              env: sanitizeEnv(process.env, { extra: extraEnv }),
              prompt,
              timeoutMs: 90_000,
            })
          : await spawnProcess(wrapped.cmd, wrapped.args, {
              cwd: tmpDir,
              env: sanitizeEnv(process.env, { extra: extraEnv }),
              timeoutMs: 90_000,
            });
        const fileOk = fs.existsSync(path.join(tmpDir, 'smoke.txt')) && fs.readFileSync(path.join(tmpDir, 'smoke.txt'), 'utf8').includes('587');
        entry.smoke = {
          ok: res.code === 0 && (res.stdout.includes('587') || fileOk),
          code: res.code,
          fileWritten: fileOk,
          sandbox: wrapped.sandboxKind,
        };
      } catch (err) {
        entry.smoke = { ok: false, error: err.message };
      } finally {
        removeTempDir(tmpDir);
      }
    }

    clis.push(entry);
  }

  // Warn when autoFailover is enabled on a multi-account pool (compliant API Key pools only).
  if (config.cliAccounts && typeof config.cliAccounts === 'object') {
    for (const [cliName, grp] of Object.entries(config.cliAccounts)) {
      if (disabledSet.has(String(cliName).toLowerCase())) continue;
      const acctCount = Array.isArray(grp?.accounts) ? grp.accounts.filter(a => a?.enabled !== false).length : 0;
      if (grp?.autoFailover === true && acctCount > 1) {
        alerts.push({
          level: 'warn',
          code: `account_autofailover:${cliName}`,
          conclusion: `${cliName} 额度用完会自动换到另一个账号`,
          action: '有封号风险。不是公司允许的多账号，就在「账号与额度」里关掉自动切换',
          fixCommand: '',
        });
      }
    }
  }

  const discoveredClis = [];
  const present = new Set(clis.filter(c => c.installed).map(c => c.name));
  const probes = pluginProbes(config);
  const covered = new Set(probes.filter(p => present.has(p.name)).map(p => p.family));
  for (const probe of probes) {
    const bin = findBinary(probe.binaries);
    if (bin) present.add(probe.name);
    if (!bin || adapters.has(probe.name) || covered.has(probe.family) || disabledSet.has(probe.name)) continue;
    covered.add(probe.family);
    discoveredClis.push({
      name: probe.name,
      displayName: probe.displayName,
      binary: bin,
      version: probeVersion(bin),
      protocol: probe.protocol ?? 'cli',
      args: probe.args,
    });
  }

  const apps = listAiApps();
  const recommendedClis = recommendClis({ apps, hasCli: name => present.has(name), disabledClis: disabledSet, config });

  const sandbox = getSandboxCapability(config.useBwrap !== false, {
    sandboxBackend: config.sandboxBackend,
    containerConfig: config.containerSandbox,
  });
  const capSet = new Set(['code', ...(Array.isArray(config.capabilities) ? config.capabilities.map(s => String(s).trim().toLowerCase()).filter(Boolean) : [])]);
  capSet.add(`os:${hw.platform}`);
  if (hw.isWsl) capSet.add('os:wsl2');
  if (hw.gpu) capSet.add('gpu');
  if (hw.memGb >= 32) capSet.add('ram:high');
  if (localTools.comfyui?.status === 'online') capSet.add('comfyui');
  if (hw.unity) capSet.add('unity');
  if (findBinary('git-lfs')) capSet.add('lfs');
  if (sandbox.osIsolated) capSet.add(`sandbox:${sandbox.kind}`);
  const capabilities = [...capSet];

  if (sandbox.kind === 'unavailable') {
    alerts.push({
      level: 'bad',
      code: 'sandbox_unavailable',
      conclusion: `设置的文件隔离用不了，没有开工：${sandbox.note}`,
      action: '装好它，或到“⋯ → 设置”里把沙箱模式改成自动',
      fixCommand: config.sandboxBackend === 'bwrap' && hw.platform === 'linux' ? 'sudo apt install -y bubblewrap' : '',
    });
  } else if (!sandbox.osIsolated) {
    const action = hw.platform === 'win32'
      ? '推荐在 WSL2 (Ubuntu) 内安装 bubblewrap 运行 Worker（步骤见 README「Windows / WSL2 隔离指南」），或使用专用低权限 Windows 账号'
      : hw.platform === 'darwin'
        ? '建议在高敏仓库使用专用低权限 macOS 用户运行 Worker'
        : '执行 sudo apt install -y bubblewrap 即可开启 bwrap 强隔离';
    alerts.push({
      level: 'warn',
      code: 'sandbox_env_only',
      conclusion: '这台电脑没有文件隔离，AI 能碰到项目以外的文件',
      action,
      fixCommand: hw.platform === 'linux' ? 'sudo apt install -y bubblewrap' : '',
    });
  }

  return {
    ok: alerts.every(a => a.level !== 'bad'),
    checkedAt: new Date().toISOString(),
    environment: {
      ...hw,
      recommendedSlots: recommendSlotsForHardware(hw),
      git: gitBin,
      gh: ghBin,
      gitLfs: findBinary('git-lfs'),
      sandbox,
    },
    capabilities,
    localTools,
    clis,
    discoveredClis,
    recommendedClis,
    appsWithoutCli: appsWithoutCli(apps).filter(a => !adapters.has(a.toLowerCase().replace(' ', '-'))),
    recovery,
    alerts,
  };
}

export function formatDoctorReport(report) {
  const lines = [
    `环境体检（${report.checkedAt}）`,
    `  系统：${report.environment.os} (${report.environment.platform}/${report.environment.arch}) · Node ${report.environment.nodeVersion}`,
    `  硬件：${report.environment.memGb}GB RAM · 剩 ${report.environment.freeDiskGb ?? '?'}GB 磁盘${report.environment.gpu ? ` · GPU: ${report.environment.gpu}` : ''}${report.environment.bwrap ? ' · bwrap ✓' : ''}`,
    `  能力：${report.capabilities.join(', ')}`,
    '',
    '  CLI 适配器：',
  ];
  for (const c of report.clis) {
    const icon = c.status === 'ready' ? '✓' : c.status === 'ready (lazy)' ? '○' : c.status === 'not_installed' ? '-' : '✗';
    const extra = c.installed ? `${c.version ?? 'unknown'}${c.smoke ? ` · smoke=${c.smoke.ok ? 'PASS' : 'FAIL'}` : ''}` : '未安装';
    lines.push(`    ${icon} ${c.displayName} (${c.name}): ${c.status} · ${extra}`);
    if (c.fixCommand && c.status !== 'not_installed' && !c.status.startsWith('ready')) {
      lines.push(`      修复：${c.fixCommand}`);
    }
  }
  if (report.recommendedClis?.length) lines.push('', '  可以装的命令行：', formatRecommended(report.recommendedClis));
  if (Object.keys(report.localTools).length > 0) {
    lines.push('', '  本地工具：');
    for (const [k, v] of Object.entries(report.localTools)) {
      lines.push(`    ${v.status === 'online' ? '✓' : '✗'} ${k}: ${v.status}`);
    }
  }
  if (report.alerts.length > 0) {
    lines.push('', '  需要注意：');
    for (const a of report.alerts) {
      lines.push(`    [${a.level === 'bad' ? '红灯' : '提醒'}] ${a.conclusion} → ${a.action}`);
      if (a.fixCommand) lines.push(`      复制执行：${a.fixCommand}`);
    }
  }
  return lines.join('\n');
}

// Runs one AI once in `workdir`, with the same isolation as a real task.
export async function launchCli(adapter, bin, {
  prompt, title, workdir, timeoutMs, config = {}, dataDir, accountId = 'default', cliHome = null, accountsRoot = null, permissionMode, model, effort, sshKeyPath = null, onSpawn, onOutput,
}) {
  prompt = inTheirLanguage(prompt, config);
  // Nothing asked for: what the person set for this tool, as for any task.
  model ??= resolveModelPolicy({ config, adapter }).model;
  effort ||= resolveEffort({ config, adapter, model: model ?? '' }).effort;
  const built = adapter.buildCommand({ bin, prompt, workdir, title, permissionMode, model, effort });
  const sandboxOpts = {
    workdir,
    cliHome,
    accountsRoot,
    useBwrap: config.useBwrap !== false,
    sandboxBackend: config.sandboxBackend,
    containerConfig: config.containerSandbox ?? null,
    extraConfigDirs: [...(config.sandboxExtraConfigDirs ?? []), ...(adapter.configDirs ?? [])],
    extraShareDirs: [...(config.sandboxExtraShareDirs ?? []), ...(adapter.shareDirs ?? [])],
    disabledClis: config.disabledClis ?? [],
    hideDirs: config.sandboxHideDirs ?? [],
  };
  const wrapped = wrapSandbox(built.cmd, built.args, sandboxOpts);
  const env = sanitizeEnv(process.env, { cliHome, extra: loadCliEnv(dataDir, adapter.name, accountId) });
  const proto = built.protocol ?? adapter.protocol ?? 'cli';
  const res = proto === 'webhook'
    ? await runWebhookJob({ cwd: workdir, env, prompt, title, sshKeyPath, timeoutMs, onSpawn, onStdout: onOutput, onStderr: onOutput })
    : proto === 'acp'
    ? await runAcpProcess(wrapped.cmd, wrapped.args, { cwd: workdir, env, prompt, model, effort, timeoutMs, onSpawn, onStdout: onOutput, onStderr: onOutput })
    : await spawnProcess(wrapped.cmd, wrapped.args, { cwd: workdir, env, timeoutMs, onSpawn, onStdout: onOutput, onStderr: onOutput });
  // Named last: some apps put their own title on a session once it has an answer.
  const sessionId = adapter.renameArgs && title ? adapter.sessionIdRegex?.exec(`${res.stdout ?? ''}\n${res.stderr ?? ''}`)?.[1] : null;
  if (sessionId) {
    const named = wrapSandbox(bin, adapter.renameArgs({ sessionId, title }), sandboxOpts);
    await spawnProcess(named.cmd, named.args, { cwd: workdir, env, timeoutMs: 30_000 }).catch(() => {});
  }
  return { res, wrapped };
}

export async function smokeTestCli(name, config = {}, { baseDir = process.cwd(), timeoutMs = 90_000, accountId = null, cliHome = null, accountsRoot = null } = {}) {
  const cleanName = String(name ?? '').trim();
  const effectiveAcct = String(accountId ?? 'default').trim() || 'default';
  if (!cleanName) throw new Error('缺少要测试的 CLI 标识名');
  assertCliEnabled(config, cleanName, '执行可用性测试');
  const adapters = await loadAdapters({
    customAdaptersDir: config.customAdaptersDir ?? null,
    baseDir,
  });
  const adapter = adapters.get(cleanName);
  if (!adapter) throw new Error(`未找到 CLI 适配器：${cleanName}`);
  const detected = adapter.detect();
  if (!detected?.installed || !detected.bin) {
    throw new Error(`${adapter.displayName || cleanName} 尚未安装或未找到可执行文件`);
  }

  const dataDir = config.dataDir ?? path.join(os.homedir(), '.agent-fleet-data');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `af-smoke-${adapter.name}-`));
  const startedAt = Date.now();
  try {
    const prompt = 'Compute 130 + 457 and write "587" into smoke.txt. Reply with 587.';
    const { res, wrapped } = await launchCli(adapter, detected.bin, {
      prompt, title: '试 soloyard 能不能用', workdir: tmpDir, timeoutMs, config, dataDir, accountId: effectiveAcct, cliHome, accountsRoot,
    });
    const durationMs = Date.now() - startedAt;
    const smokeFile = path.join(tmpDir, 'smoke.txt');
    const fileWritten = fs.existsSync(smokeFile) && fs.readFileSync(smokeFile, 'utf8').includes('587');
    const replyOk = String(res.stdout ?? '').includes('587');
    // A web address only tells that the call arrived; whether work comes back shows in a real task.
    const reached = adapter.protocol === 'webhook';
    const ok = res.code === 0 && (reached || replyOk || fileWritten);
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const errClass = adapter.classifyError(combined, res.code);
    const { kind, label } = classifySmokeOutcome({
      ok,
      reached,
      fileWritten,
      timedOut: Boolean(res.timedOut),
      errClass,
    });
    const testedAt = new Date().toISOString();
    const conclusion = ok ? '测试通过' : (res.timedOut ? '测试超时' : (errClass?.conclusion || `退出码 ${res.code}`));
    const action = ok ? '' : (errClass?.action || '请检查命令行参数模板或重新登录');
    const quotaHint = extractQuotaHintFromText(combined);
    if (effectiveAcct === 'default') {
      saveSmokeRecord(dataDir, adapter.name, {
        testedAt,
        ok,
        fileWritten,
        replyOk,
        code: res.code,
        timedOut: Boolean(res.timedOut),
        durationMs,
        sandbox: wrapped.sandboxKind,
        kind,
        label,
        conclusion,
        action,
        outputTail: combined.trim().slice(-800),
      });
    }
    return {
      ok,
      name: adapter.name,
      accountId: effectiveAcct,
      displayName: adapter.displayName || adapter.name,
      bin: detected.bin,
      code: res.code,
      timedOut: Boolean(res.timedOut),
      durationMs,
      fileWritten,
      replyOk,
      sandbox: wrapped.sandboxKind,
      kind,
      label,
      testedAt,
      conclusion,
      action,
      ...(quotaHint ? { quotaHint } : {}),
      outputTail: combined.trim().slice(-1500),
    };
  } finally {
    removeTempDir(tmpDir);
  }
}
