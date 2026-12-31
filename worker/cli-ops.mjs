// CLI setup and diagnostics share the runner’s active jobs, account manager and settings.
import fs from 'node:fs';
import path from 'node:path';
import { isQuotaLow } from './lib/quota.mjs';
import { loadAdapters } from './adapters/index.mjs';
import { checkWebhookUrl, cleanKey, WEBHOOK_ENV, webhookFingerprint } from './lib/webhook-job.mjs';
import { cancelCliLogin, getCliLoginMeta, getCliLoginStatus, loadCliEnv, saveCliEnv, startCliLogin } from './lib/cli-auth.mjs';
import { assertCliEnabled, buildCustomAdapterSpec } from './lib/config-store.mjs';
import { checkBaseEnv, installBaseEnv } from './lib/base-env.mjs';
import { appClis, installAppCli } from './lib/desktop-apps.mjs';
import { listPlugins, pluginAllows, pluginPermissions, pluginsInfo, reloadPlugins, removeUserPlugin, saveUserPlugin, setPluginConfig } from './lib/plugins.mjs';
import { clearSmokeRecord, smokeTestCli } from './lib/doctor.mjs';
import { ABILITIES, loadSelfChecks, recordSelfCheckError, runSelfCheck } from './lib/self-check.mjs';
import { githubDetourEnv } from './lib/git-engine.mjs';
import { readJsonSafe, writeJsonAtomic } from './lib/state.mjs';
import { installExtension, listExtensions, removeExtension } from './lib/extension-store.mjs';
import { applySigninUpdate } from './lib/signin.mjs';

export async function saveWebhookAdapter(runner, { name, displayName, url, key, edit = false } = {}) {
  const spec = buildCustomAdapterSpec({ name, displayName, protocol: 'webhook' });
  const id = spec.name;
  assertCliEnabled(runner.config, id, '接入 Bot');
  const address = checkWebhookUrl(url);
  const hash = webhookFingerprint(address);
  const secret = cleanKey(key);
  if (!secret) throw new Error('请填写密钥');
  const dir = runner._resolveCustomAdaptersDir();
  const adapters = await loadAdapters({ customAdaptersDir: dir });
  const existing = adapters.get(id);
  const file = path.join(dir, id + '.json');
  const old = readJsonSafe(file, null);
  if (edit === true) {
    if (existing?.protocol !== 'webhook' || old?.name !== id || old.protocol !== 'webhook') {
      throw new Error('找不到原来的 Bot，请刷新后重试');
    }
  } else if (existing || fs.existsSync(file) || Object.keys(loadCliEnv(runner.dataDir, id)).length) {
    throw new Error('这个代号已经用过，请换一个。要改原来的 Bot，请从它的账号卡片进入');
  }
  for (const adapter of adapters.values()) {
    if (adapter.protocol !== 'webhook' || adapter.name === id) continue;
    const other = loadCliEnv(runner.dataDir, adapter.name)[WEBHOOK_ENV.url];
    if (webhookFingerprint(other) === hash) {
      throw new Error('这个网址已在这台电脑上接入，请检查 ' + adapter.name);
    }
  }
  // The address and key belong only in the private environment store.
  if (!runner.config.customAdaptersDir) {
    runner.config.customAdaptersDir = './my-adapters';
    runner.saveConfig();
  }
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(file, { ...old, ...spec });
  saveCliEnv(runner.dataDir, id, { [WEBHOOK_ENV.url]: address, [WEBHOOK_ENV.key]: secret });
  clearSmokeRecord(runner.dataDir, id);
  return { adapter: spec, doctor: await runner.refreshDoctor() };
}

export function getEnvironmentStatus(runner) {
  const usable = (runner.doctorReport?.clis ?? []).filter(c => c.installed && !c.disabled && c.protocol !== 'webhook');
  return {
    ready: Boolean(runner.doctorReport),
    base: checkBaseEnv(),
    installing: Boolean(runner._envInstall),
    installingIds: runner._envInstallingIds ?? [],
    installFailed: runner._envFailed ?? [],
    recommended: runner.doctorReport?.recommendedClis ?? [],
    appsWithoutCli: runner.doctorReport?.appsWithoutCli ?? [],
    installingCli: runner._cliInstall ?? null,
    cliInstallFailed: runner._cliInstallFailed ?? null,
    abilityLabels: ABILITIES,
    running: runner._selfCheck?.current ?? null,
    waiting: runner._selfCheck?.queue ?? [],
    clis: usable.map(c => c.name),
    reports: loadSelfChecks(runner.dataDir),
  };
}

// Both jobs outlive a web request, so they run in the background and the page polls the status.
export function startEnvInstall(runner, { ids = null, source = 'ui' } = {}) {
  if (!runner._envInstall) {
    const cleanIds = Array.isArray(ids) && ids.length > 0 ? ids.map(String).filter(Boolean) : null;
    runner._writeAudit({ event: 'env_install', ids: cleanIds, source });
    runner._envFailed = [];
    runner._envInstallingIds = cleanIds ?? [];
    runner._envInstall = installBaseEnv({ ids: cleanIds })
      .then(out => { runner._envFailed = out.failed; })
      .catch(err => { runner._envFailed = [{ id: '', label: '基础工具', error: err?.message ?? '没装上', command: '' }]; })
      .finally(() => {
        runner._envInstall = null;
        runner._envInstallingIds = [];
        return runner.refreshDoctor().catch(() => {});
      });
  }
  return runner.getEnvironmentStatus();
}

// Every plugin as this computer sees it: what is here, what it would be allowed to do, what is switched on.
export function getPlugins(runner) {
  const here = new Set([...(runner.doctorReport?.clis ?? []).filter(c => c.installed || c.disabled), ...(runner.doctorReport?.discoveredClis ?? [])].map(c => c.name));
  const apps = new Map((runner._signinTools()?.apps ?? []).map(a => [a.toLowerCase(), a]));
  const signin = runner.config.signin ?? {};
  const { dir, broken } = pluginsInfo();
  return {
    ready: Boolean(runner.doctorReport),
    dir,
    broken: broken.map(b => ({ file: path.basename(b.file), error: b.error })),
    installing: runner._cliInstall ?? null,
    waiting: [...(runner._cliInstallQueue ?? [])],
    failed: runner._cliInstallFailed ?? null,
    autoSelfCheck: runner.config.autoSelfCheck !== false,
    extensions: listExtensions(),
    working: runner.activeRuns?.size ?? 0,
    plugins: listPlugins().map(p => {
      const mine = runner.config.plugins?.[p.id] ?? {};
      return {
        id: p.id, label: p.label, about: p.about, untested: p.untested === true, source: p.source, fingerprint: p.fingerprint,
        app: p.apps.map(a => apps.get(a.toLowerCase())).find(Boolean) ?? '',
        installed: Object.keys(p.tools).some(t => here.has(t)),
        installable: Boolean(p.install),
        off: mine.off === true,
        agreed: p.source === 'builtin' || mine.agreed === p.fingerprint,
        changed: p.source === 'mine' && Boolean(mine.agreed) && mine.agreed !== p.fingerprint,
        on: {
          quota: pluginAllows(runner.config, p.id, 'quota'),
          signin: Boolean(p.signin) && pluginAllows(runner.config, p.id) && signin.enabled === true && signin.providerEnabled?.[`${p.id}.default`] !== false,
        },
        permissions: pluginPermissions(p),
      };
    }),
  };
}

export function setPluginOptions(runner, { autoSelfCheck } = {}, { source = 'ui' } = {}) {
  if (typeof autoSelfCheck !== 'boolean') throw new Error('没有要改的');
  runner.config.autoSelfCheck = autoSelfCheck;
  runner.saveConfig();
  runner._writeAudit({ event: 'plugin_options', autoSelfCheck, source });
  return runner.getPlugins();
}

// What a person ticked for one plugin after reading its permissions. `seen` proves which version they read.
export async function applyPlugin(runner, { id, seen, off, quota, signin, install } = {}, { source = 'ui' } = {}) {
  reloadPlugins({ pluginsDir: runner.config.pluginsDir, baseDir: runner.baseDir });
  const p = setPluginConfig(runner.config, id, { seen, off, quota });
  if (signin !== undefined && p.signin) {
    // Agreeing to one sign-in is not agreeing to all the others that happen to be possible here.
    if (signin && runner.config.signin?.enabled !== true) {
      for (const other of listPlugins()) {
        if (other.signin && other.id !== id && runner.config.signin?.providerEnabled?.[`${other.id}.default`] === undefined) {
          applySigninUpdate(runner.config, { providerId: `${other.id}.default`, providerEnabled: false });
        }
      }
    }
    runner.updateSignin({ ...(signin ? { enabled: true } : {}), providerId: `${id}.default`, providerEnabled: signin === true }, { source });
  }
  runner.saveConfig();
  runner._writeAudit({ event: 'plugin_set', plugin: id, off, quota, signin, install, source });
  if (off !== undefined) {
    for (const name of Object.keys(p.tools)) {
      const installed = (runner.doctorReport?.clis ?? []).some(c => c.name === name && (c.installed || c.disabled));
      if (installed && (runner.config.disabledClis ?? []).includes(name) !== off) await runner.setCliDisabled(name, off, { source });
    }
  }
  if (install && !p.install) throw new Error('这个插件没有写怎么安装');
  if (install) runner.startCliInstall(id, { source, queue: true });
  else await runner.refreshDoctor();
  return runner.getPlugins();
}

// Adds or removes an optional part. It is loaded, or gone, after the next restart.
export async function setExtension(runner, { id = '', seen = '', install = false } = {}, { source = 'ui' } = {}) {
  if (install) await installExtension(id, { seen });
  else {
    await removeExtension(id);
    // Until the restart the old one is still in memory; it must not go on by itself.
    if (id === 'signin') {
      runner.signinService?.stop();
      runner.config.signin = { ...runner.config.signin, enabled: false };
      runner.saveConfig();
    }
  }
  runner._writeAudit({ event: 'extension', id, install, source });
  return runner.getPlugins();
}

export async function importPlugin(runner, { json = null, url = '' } = {}, { source = 'ui' } = {}) {
  let rawObj = null;
  const cleanUrl = String(url ?? '').trim();
  if (cleanUrl) {
    let parsedUrl = null;
    try { parsedUrl = new URL(cleanUrl); } catch { /* below */ }
    if (parsedUrl?.protocol !== 'https:') throw new Error('插件下载链接必须是 https:// 开头');
    const res = await fetch(cleanUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/json' },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = String(res.headers.get('location') ?? '');
      if (loc && !/^https:\/\//i.test(loc)) throw new Error('拒绝跳转到非 https 地址');
      throw new Error('插件链接发生重定向，请直接粘贴最终 https 文件地址');
    }
    if (!res.ok) throw new Error(`下载插件失败（HTTP ${res.status}）`);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body ?? []) {
      bytes += chunk.byteLength;
      if (bytes > 64 * 1024) throw new Error('插件文件太大（上限 64KB）');
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    try { rawObj = JSON.parse(buf.toString('utf8')); } catch { throw new Error('下载内容不是合法 JSON'); }
  } else if (typeof json === 'string') {
    if (Buffer.byteLength(json, 'utf8') > 64 * 1024) throw new Error('插件内容太大（上限 64KB）');
    try { rawObj = JSON.parse(json); } catch { throw new Error('JSON 格式不对'); }
  } else if (json && typeof json === 'object' && !Array.isArray(json)) {
    rawObj = json;
  } else {
    throw new Error('请填写 https 插件链接或粘贴插件 JSON');
  }
  const saved = saveUserPlugin(rawObj, { pluginsDir: runner.config.pluginsDir, baseDir: runner.baseDir });
  runner._writeAudit({ event: 'plugin_import', plugin: saved.id, fromUrl: Boolean(cleanUrl), source });
  return runner.getPlugins();
}

export async function removePlugin(runner, { id = '' } = {}, { source = 'ui' } = {}) {
  const out = removeUserPlugin(id, { pluginsDir: runner.config.pluginsDir, baseDir: runner.baseDir });
  if (out.removed && runner.config.plugins && Object.hasOwn(runner.config.plugins, out.id)) {
    delete runner.config.plugins[out.id];
    runner.saveConfig();
  }
  runner._writeAudit({ event: 'plugin_remove', plugin: out.id, removed: out.removed, source });
  await runner.refreshDoctor();
  return runner.getPlugins();
}

// Installs the command-line version of a desktop app and connects it, so signing in is all that is left.
export function startCliInstall(runner, id, { source = 'ui', install = installAppCli, queue = false } = {}) {
  const item = appClis().find(a => a.id === id);
  if (!item) throw new Error('没有这个命令行');
  if (runner._cliInstall) {
    if (!queue) throw new Error('正在装另一个，等它装完');
    runner._cliInstallQueue ??= [];
    if (runner._cliInstall !== id && !runner._cliInstallQueue.includes(id)) runner._cliInstallQueue.push(id);
    return runner.getEnvironmentStatus();
  }
  if (listPlugins().find(p => p.id === id)?.source === 'mine' && !pluginAllows(runner.config, id)) throw new Error('先看一遍它要的权限，同意了再装');
  if (item.clis.some(c => (runner.config.disabledClis ?? []).includes(c))) throw new Error(`${item.label} 已停用，先启用再装`);
  runner._writeAudit({ event: 'cli_install', cli: id, source });
  runner._cliInstall = id;
  runner._cliInstallFailed = null;
  runner._cliInstallJob = (async () => {
    try {
      await install(id);
      const report = await runner.refreshDoctor();
      const found = report.discoveredClis.find(d => item.clis.includes(d.name));
      if (found) await runner.saveCustomAdapter(found);
      else if (!(report.clis ?? []).some(c => c.installed && item.clis.includes(c.name))) throw new Error('装好了，但没能接上');
      const ready = (runner.doctorReport?.clis ?? []).find(c => c.installed && item.clis.includes(c.name) && c.localAuth?.detected);
      if (ready) runner.prepareCli(ready.name);
    } catch (err) {
      runner._cliInstallFailed = { id, label: item.label, error: err?.message ?? '没装上' };
    } finally {
      runner._cliInstall = null;
      const next = runner._cliInstallQueue?.shift();
      const failed = runner._cliInstallFailed;
      if (next) {
        try { runner.startCliInstall(next, { source, install, queue: true }); } catch { /* the page shows it is still not installed */ }
        runner._cliInstallFailed ??= failed;
      }
    }
  })();
  return runner.getEnvironmentStatus();
}

// One AI at a time, so checking never crowds the computer. `onlyNew` skips the ones that already reported.
export function startSelfCheck(runner, { names = null, onlyNew = false, source = 'ui' } = {}) {
  const done = loadSelfChecks(runner.dataDir);
  const usable = (runner.doctorReport?.clis ?? []).filter(c => c.installed && !c.disabled && c.protocol !== 'webhook').map(c => c.name);
  const wanted = usable.filter(n => (!names?.length || names.includes(n)) && !(onlyNew && done[n]));
  if (names?.length && !wanted.length && !onlyNew) throw new Error('这台电脑上没有这个能用的 AI 工具');
  const job = runner._selfCheck ??= { queue: [], current: null };
  for (const n of wanted) if (n !== job.current && !job.queue.includes(n)) job.queue.push(n);
  if (!job.current && job.queue.length) {
    runner._writeAudit({ event: 'self_check', clis: [...job.queue], source });
    runner._drainSelfCheck(job);
  }
  return runner.getEnvironmentStatus();
}

export async function drainSelfCheck(runner, job) {
  while (job.queue.length) {
    const name = job.queue.shift();
    job.current = name;
    try {
      const giveUpAt = Date.now() + 60 * 60_000;
      while ([...runner.activeRuns.values()].some(r => r.cli === name)) {
        if (Date.now() > giveUpAt) throw new Error('它一直在干活，晚点再查');
        await new Promise(resolve => { setTimeout(resolve, 5_000).unref?.(); });
      }
      const account = runner.accountManager.resolveAccount(name, {});
      await runSelfCheck(name, runner.config, {
        baseDir: runner.baseDir, dataDir: runner.dataDir, accountId: account.id, cliHome: account.cliHome, accountsRoot: account.accountsRoot,
      });
    } catch (err) {
      recordSelfCheckError(runner.dataDir, name, err);
    }
    job.current = null;
  }
}

export async function testCli(runner, name, { accountId = null } = {}) {
  const cleanName = String(name ?? '').trim().toLowerCase();
  assertCliEnabled(runner.config, cleanName, '执行可用性测试');
  const account = runner.accountManager.resolveAccount(cleanName, { preferredAccountId: accountId });
  const result = await smokeTestCli(
    name,
    { ...runner.config, dataDir: runner.dataDir },
    { baseDir: runner.baseDir, accountId: account.id, cliHome: account.cliHome, accountsRoot: account.accountsRoot }
  );
  runner.accountManager.recordSmokeResult(cleanName, account.id, result);
  if (result.ok && runner._liftCoolDown(cleanName)) {
    runner.evaluateRepo(null).catch(() => {});
  }
  const doctor = await runner.refreshDoctor();
  return { result, doctor, accounts: runner.getAccountsStatus() };
}

// Nobody needs to click through the rest after a login or an install: prove it works, then have it report once.
export function prepareCli(runner, name, { accountId = null, test = () => runner.smokeTestCli(name, { accountId }) } = {}) {
  if (runner.config.autoSelfCheck === false) { runner._prepare = null; return; }
  const job = { name, accountId: accountId || 'default', state: 'testing' };
  runner._prepare = job;
  runner._prepareJob = (async () => {
    try {
      const { result } = await test();
      Object.assign(job, { state: result.ok ? 'ok' : 'bad', kind: result.kind, conclusion: result.conclusion ?? '', action: result.action ?? '' });
      const cli = (runner.doctorReport?.clis ?? []).find(c => c.name === name);
      if (result.kind === 'ready_code' && job.accountId === 'default' && !isQuotaLow(cli?.accountSummary?.quotaWindows)) {
        runner.startSelfCheck({ names: [name], onlyNew: true, source: 'auto' });
      }
    } catch (err) {
      Object.assign(job, { state: 'bad', conclusion: err?.message ?? '没测成', action: '' });
    }
  })();
}

export async function login(runner, name, { accountId = null } = {}) {
  const cleanName = String(name ?? '').trim().toLowerCase();
  assertCliEnabled(runner.config, cleanName, '启动登录');
  const adapters = await loadAdapters({
    customAdaptersDir: runner.config.customAdaptersDir ?? null,
    baseDir: runner.baseDir,
  });
  const adapter = adapters.get(cleanName);
  if (!adapter) throw new Error(`未找到 CLI 适配器：${cleanName}`);
  const detected = adapter.detect();
  if (!detected?.installed || !detected.bin) {
    throw new Error(`${adapter.displayName || cleanName} 尚未安装`);
  }
  const account = runner.accountManager.resolveAccount(cleanName, { preferredAccountId: accountId });
  const meta = getCliLoginMeta(cleanName, adapter);
  return await startCliLogin({
    name: cleanName,
    displayName: adapter.displayName || cleanName,
    bin: detected.bin,
    loginArgs: meta.loginArgs,
    loginCommand: meta.loginCommand,
    accountId: account.id,
    cliHome: account.cliHome,
    env: cleanName === 'copilot' ? await githubDetourEnv() : {},
    onSuccess: () => {
      if (account.id === 'default') clearSmokeRecord(runner.dataDir, cleanName);
      runner.prepareCli(cleanName, { accountId: account.id });
      runner._signinAfterLogin(cleanName, account.id);
      runner._emit('auth_updated', { target: 'cli', cli: cleanName, accountId: account.id });
    },
  });
}

export function loginStatus(runner) {
  const st = getCliLoginStatus();
  const mine = st.state === 'success' && runner._prepare?.name === st.name && runner._prepare.accountId === st.accountId;
  return mine ? { ...st, check: { ...runner._prepare } } : st;
}

export function cancelLogin() {
  return cancelCliLogin();
}

export async function storeCliEnv(runner, name, entries, { accountId = null } = {}) {
  const cleanName = String(name ?? '').trim().toLowerCase();
  const res = saveCliEnv(runner.dataDir, cleanName, entries, accountId);
  if (!accountId || accountId === 'default') clearSmokeRecord(runner.dataDir, cleanName);
  const report = await runner.refreshDoctor();
  return { ...res, doctor: report, accounts: runner.getAccountsStatus() };
}
