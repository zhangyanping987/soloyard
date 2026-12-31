// Finds the AI desktop apps on this computer and offers the command-line version the fleet can start by itself.
// Only the commands listed here can ever run, and only when a person asks for that one.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBinary } from './platform.mjs';
import { listPlugins } from './plugins.mjs';

const VSCODE_COPILOT = 'VS Code 里的 GitHub Copilot';

// Taken from the plugins. Names are compared whole: "Copilot" alone is Microsoft's chat app, not GitHub's.
export const appClis = () => listPlugins().filter(p => p.install).map(p => ({
  id: p.id, label: p.label, names: p.apps, clis: Object.keys(p.tools), ...p.install,
}));

// Recognised, but without an official command line. Grok Bot uses the Webhook adapter.
export const APPS_WITHOUT_CLI = ['Grok Bot'];

export function appsWithoutCli(apps = listAiApps()) {
  const names = new Set(apps.map(a => a.toLowerCase()));
  return APPS_WITHOUT_CLI.filter(n => names.has(n.toLowerCase()));
}

function appFolders(platform, home, env) {
  if (platform === 'darwin') return ['/Applications', path.join(home, 'Applications')];
  if (platform === 'win32') {
    return [env.APPDATA, env.ProgramData].filter(Boolean).map(d => path.join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  return [
    '/usr/share/applications', '/usr/local/share/applications', path.join(home, '.local', 'share', 'applications'),
    '/var/lib/snapd/desktop/applications', '/var/lib/flatpak/exports/share/applications',
    path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
  ];
}

// Names come from the menu entries, so no app is ever started to find out what it is.
export function listDesktopApps({ platform = process.platform, home = os.homedir(), env = process.env, folders = appFolders(platform, home, env) } = {}) {
  const ext = { darwin: '.app', win32: '.lnk' }[platform] ?? '.desktop';
  const found = new Set();
  const scan = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.name.toLowerCase().endsWith(ext)) {
        if (ext !== '.desktop') { found.add(ent.name.slice(0, -ext.length)); continue; }
        try {
          const main = fs.readFileSync(full, 'utf8').split(/^\[(?!Desktop Entry\])/m)[0];
          if (/^NoDisplay\s*=\s*true/mi.test(main)) continue;
          const name = main.match(/^Name\s*=\s*(.+)$/m)?.[1].trim();
          if (name) found.add(name);
        } catch { /* unreadable entry */ }
      } else if (ent.isDirectory() && depth > 0) scan(full, depth - 1);
    }
  };
  for (const dir of folders) scan(dir, platform === 'win32' ? 2 : 0);
  return [...found];
}

// Copilot has no menu entry of its own when it lives inside VS Code. Newer versions ship it to everyone,
// so only an added extension or a folder it has written to counts.
export function hasVscodeCopilot({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const user = platform === 'win32' ? path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Code')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Code')
      : path.join(home, '.config', 'Code');
  return [path.join(home, '.vscode', 'extensions'), path.join(user, 'User', 'globalStorage')].some(dir => {
    try { return fs.readdirSync(dir).some(n => /^github\.copilot(-|$)/i.test(n)); } catch { return false; }
  });
}

export function listAiApps() {
  return [...listDesktopApps(), ...(hasVscodeCopilot() ? [VSCODE_COPILOT] : [])];
}

export function installCommand(item, platform = process.platform) {
  if (item.npm) return `npm install -g ${item.npm}`;
  return platform === 'win32' ? `irm ${item.script.win32} | iex` : `curl -fsSL ${item.script.posix} | bash`;
}

export function recommendClis({ apps = listAiApps(), hasCli, disabledClis = [], platform = process.platform, config = {} } = {}) {
  const names = new Map(apps.map(a => [a.toLowerCase(), a]));
  const off = new Set([...disabledClis].map(s => String(s).toLowerCase()));
  return appClis().flatMap(item => {
    if (config.plugins?.[item.id]?.off) return [];
    const app = item.names.map(n => names.get(n.toLowerCase())).find(Boolean);
    if (!app || item.clis.some(c => off.has(c) || hasCli(c))) return [];
    return [{
      id: item.id, label: item.label, app, by: item.by, command: installCommand(item, platform),
      ...(item.sizeMb ? { sizeMb: item.sizeMb } : {}), ...(item.warn ? { warn: item.warn } : {}),
    }];
  });
}

const run = (cmd, args, { env = process.env, timeout }) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { env, timeout, windowsHide: true, maxBuffer: 1 << 25 }, (err, out, stderr) => {
    if (!err) return resolve(String(out));
    const last = String(stderr || out || err.message).trim().split(/\r?\n/).filter(l => l.trim()).pop() ?? '';
    reject(new Error(err.killed ? '等太久没装完，多半是网络不通' : last.slice(0, 200)));
  });
  child.stdin?.end();
});

function npmCli() {
  const dir = path.dirname(process.execPath);
  const shipped = [path.join(dir, 'node_modules'), path.join(dir, '..', 'lib', 'node_modules')].map(d => path.join(d, 'npm', 'bin', 'npm-cli.js'));
  const hit = shipped.find(f => fs.existsSync(f));
  if (hit) return hit;
  const bin = findBinary('npm');
  const real = bin ? fs.realpathSync(bin) : '';
  if (real.endsWith('.js')) return real;
  throw new Error('这台电脑上没找到 npm');
}

const NO_DOWNLOAD = '下载不了安装程序';
// PowerShell prints errors in the system's own encoding and ends them with internal ids; only the plain sentence is kept.
const windowsScript = url => '$ErrorActionPreference="Stop"; $ProgressPreference="SilentlyContinue"; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
  'try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch {}; ' +
  `try { $s = irm "${url}" -TimeoutSec 40 } catch { [Console]::Error.WriteLine("${NO_DOWNLOAD}"); exit 3 }; ` +
  'try { iex $s } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 4 }';

// Most of these come from abroad, so a failed download nearly always means the proxy is off.
export function explainInstallError(message, url) {
  if (!url || !/下载不了安装程序|^curl:|timed? ?out|timeout|超时|unable to connect|无法连接|could not (be )?resolve|无法解析/i.test(message)) return message;
  return `连不上 ${new URL(url).hostname}，下载不了。先打开这台电脑的代理软件（要开“系统代理”），再点一次安装`;
}

export async function installAppCli(id, { platform = process.platform, home = os.homedir(), exec = run, find = findBinary, timeout = 20 * 60_000 } = {}) {
  const item = appClis().find(a => a.id === id);
  if (!item) throw new Error('没有这个命令行');
  // npm's own install scripts call `node`, which a background service may not have on its PATH.
  const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  const env = { ...process.env, [pathKey]: [path.dirname(process.execPath), process.env[pathKey]].filter(Boolean).join(path.delimiter) };
  if (item.npm) {
    // The system-wide folder needs an administrator on Linux and macOS; ~/.local does not.
    const prefix = platform === 'win32' ? [] : ['--prefix', path.join(home, '.local')];
    await exec(process.execPath, [npmCli(), 'install', '-g', ...prefix, '--no-fund', '--no-audit', item.npm], { env, timeout });
  } else if (platform === 'win32') {
    await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', windowsScript(item.script.win32)], { env, timeout })
      .catch(err => { throw new Error(explainInstallError(err.message, item.script.win32)); });
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-cli-'));
    try {
      const file = path.join(dir, 'install.sh');
      await exec('curl', ['-fsSL', '--connect-timeout', '15', '--max-time', '60', '-o', file, item.script.posix], { env, timeout: 70_000 })
        .catch(err => { throw new Error(explainInstallError(`curl: ${err.message}`, item.script.posix)); });
      if (!fs.readFileSync(file, 'utf8').startsWith('#!')) throw new Error('下载到的不是安装程序');
      await exec('bash', [file], { env, timeout });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const bin = find(item.bin);
  if (!bin) throw new Error('装完了，但没找到命令');
  return { id: item.id, label: item.label, bin };
}

export function formatRecommended(list) {
  return list.map(r => `  · ${r.label}：装了软件，还没装命令行（${r.by}${r.sizeMb ? `，约 ${r.sizeMb}MB` : ''}${r.warn ? `；${r.warn}` : ''}）。安装：soloyard env install-cli ${r.id}`).join('\n');
}
