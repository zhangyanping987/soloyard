// Cross-platform OS adaptation layer (Windows 10/11, Ubuntu/Linux, macOS).
// All subprocess invocations use argument arrays (no shell string concatenation).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const IS_LINUX = process.platform === 'linux';

const SENSITIVE_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GIT_ASKPASS',
  'GIT_TERMINAL_PROMPT',
  'GCM_INTERACTIVE',
  'BELL_TOKEN',
  'WEBHOOK_SECRET',
  'STATUS_TOKEN',
];

export function searchDirs() {
  const home = os.homedir();
  const dirs = [];
  if (IS_WIN) {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    if (process.env.LOCALAPPDATA) {
      const programsDir = path.join(process.env.LOCALAPPDATA, 'Programs');
      dirs.push(programsDir);
      try {
        for (const ent of fs.readdirSync(programsDir, { withFileTypes: true })) {
          if (ent.isDirectory()) dirs.push(path.join(programsDir, ent.name));
        }
      } catch { /* ignore */ }
    }
    dirs.push(path.join(home, '.local', 'bin'));
    dirs.push(path.join(home, '.npm-global', 'bin'));
    dirs.push(path.join(home, '.grok', 'bin'));
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'));
    dirs.push(path.join(home, '.npm-global', 'bin'));
    dirs.push(path.join(home, '.bun', 'bin'));
    dirs.push(path.join(home, '.cargo', 'bin'));
    dirs.push(path.join(home, 'bin'));
    dirs.push(path.join(home, '.grok', 'bin'));
    dirs.push('/snap/bin', '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin');
  }
  const envPath = Object.entries(process.env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const p of envPath.split(path.delimiter)) {
    if (p && !dirs.includes(p)) dirs.push(p);
  }
  return dirs;
}

// Background services start with a short PATH; tools installed by `env install` live in ~/.local/bin.
export function ensureLocalBinOnPath(dir, env = process.env) {
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  const parts = String(env[key] ?? '').split(path.delimiter).filter(Boolean);
  if (!parts.includes(dir)) env[key] = [...parts, dir].join(path.delimiter);
}

// Desktop (Electron) apps often install a launcher under the CLI's name. Running it with `--version`
// starts, or crashes, the app itself, so a binary shipped next to an app.asar is never treated as a CLI.
export function isDesktopAppBinary(file) {
  try {
    const dir = path.dirname(fs.realpathSync(file));
    return [path.join(dir, 'resources', 'app.asar'), path.join(dir, '..', 'Resources', 'app.asar')].some(f => fs.existsSync(f));
  } catch {
    return false;
  }
}

export function findBinary(names) {
  const list = Array.isArray(names) ? names : [names];
  const exts = IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const name of list) {
    if (name && path.isAbsolute(name)) {
      for (const ext of exts) {
        const candidate = name.endsWith(ext) ? name : name + ext;
        try {
          if (fs.statSync(candidate).isFile() && !isDesktopAppBinary(candidate)) return candidate;
        } catch { /* continue */ }
      }
    }
  }
  for (const dir of searchDirs()) {
    for (const name of list) {
      if (!name || path.isAbsolute(name)) continue;
      for (const ext of exts) {
        const full = path.join(dir, name.endsWith(ext) ? name : name + ext);
        try {
          if (fs.statSync(full).isFile() && !isDesktopAppBinary(full)) return full;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

// Windows cannot delete a folder while a program an AI left behind still uses it. Tidying up must never lose the result.
export function removeTempDir(dir, { rm = fs.rmSync, laterMs = 60_000 } = {}) {
  const opts = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
  try { rm(dir, opts); } catch {
    setTimeout(() => { try { rm(dir, opts); } catch { /* left for the system to clear */ } }, laterMs).unref();
  }
}

// Windows runs .cmd files only through cmd.exe, which would also act on whatever a prompt contains, so Node
// refuses to start them. npm's .cmd files only point at the real program; that is what gets started here.
export function realProgram(cmd, args = [], { win = IS_WIN, find = findBinary, bashDir = () => windowsBashDir(process.env.PATH) } = {}) {
  if (!win) return [cmd, args];
  if (/^bash(\.exe)?$/i.test(cmd)) {
    const dir = bashDir();
    if (dir) return [path.win32.join(dir, 'bash.exe'), args];
  }
  const file = path.win32.basename(cmd) === cmd && !/\.exe$/i.test(cmd) ? (find(cmd) ?? cmd) : cmd;
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* reported below */ }
  const dir = path.dirname(file);
  const at = rel => path.join(dir, ...rel.split(/[\\/]+/).filter(Boolean));
  const tool = path.win32.basename(file).replace(/\.\w+$/, '');
  const own = /^np[mx]$/i.test(tool) ? new RegExp(`${tool}_CLI_JS=%~dp0([^"\\r\\n]+)`, 'i').exec(text)?.[1] : null;
  const target = own ?? [...text.matchAll(/"%(?:~dp0|dp0%)([^"\r\n]+?\.(?:[cm]?js|exe))"(?=[^\r\n]*%\*)/gi)]
    .map(m => m[1]).filter(t => !/^[\\/]*node\.exe$/i.test(t)).pop();
  if (!target || !fs.existsSync(at(target))) throw new Error(`${path.win32.basename(file)} 不能直接启动，换成 npm 安装的版本，或者填 .exe 的完整路径`);
  if (/\.exe$/i.test(target)) return [at(target), args];
  const node = path.join(dir, 'node.exe');
  return [fs.existsSync(node) ? node : process.execPath, [at(target), ...args]];
}

let bwrapUsableCache = null;

export function hasBwrap() {
  if (!IS_LINUX) return false;
  if (bwrapUsableCache !== null) return bwrapUsableCache;
  const bwrap = findBinary('bwrap');
  if (!bwrap) {
    bwrapUsableCache = false;
    return false;
  }
  try {
    execFileSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    bwrapUsableCache = true;
  } catch {
    bwrapUsableCache = false;
  }
  return bwrapUsableCache;
}

// On Windows `bash` finds the empty WSL launcher in System32 first, and every command an AI runs through it fails.
// Git for Windows brings a real one, in a folder that is usually not on PATH.
export function windowsBashDir(pathValue, { exists = fs.existsSync, sep = ';' } = {}) {
  const dirs = String(pathValue ?? '').split(sep).map(d => d.replace(/^"|"$/g, '')).filter(Boolean);
  const first = dirs.find(d => exists(path.win32.join(d, 'bash.exe')));
  if (first && !/\\(system32|sysnative|windowsapps)\\?$/i.test(first)) return '';
  for (const d of dirs) {
    if (!exists(path.win32.join(d, 'git.exe'))) continue;
    for (const up of ['..', '..\\..']) {
      const bin = path.win32.join(d, up, 'bin');
      if (exists(path.win32.join(bin, 'bash.exe'))) return bin;
    }
  }
  return '';
}

export const SAFE_SHARED_CACHE_KEYS = Object.freeze([
  'PNPM_STORE_DIR',
  'PIP_CACHE_DIR',
  'UV_CACHE_DIR',
  'CARGO_HOME',
  'NPM_CONFIG_CACHE',
]);

export const SANDBOX_BACKENDS = Object.freeze(['auto', 'bwrap', 'container', 'env-only']);

const SENSITIVE_CACHE_MARKERS = [
  '/.ssh', '/.gnupg', '/.aws', '/.config/gh', '/.agent-fleet', '/etc', '/root/.ssh',
];

export function resolveSharedCaches(sharedCaches) {
  if (!sharedCaches || typeof sharedCaches !== 'object' || Array.isArray(sharedCaches)) return {};
  const allowed = new Set(SAFE_SHARED_CACHE_KEYS);
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(sharedCaches)) {
    const key = String(rawKey ?? '').trim();
    if (!allowed.has(key)) continue;
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
    const p = rawVal.trim();
    if (!path.isAbsolute(p)) continue;
    const resolved = path.resolve(p);
    const norm = resolved.replace(/\\/g, '/').toLowerCase();
    if (SENSITIVE_CACHE_MARKERS.some(m => norm === m || norm.startsWith(`${m}/`) || norm.includes(`${m}/`) || norm.endsWith(m))) {
      continue;
    }
    out[key] = resolved;
  }
  return out;
}

export function sanitizeEnv(baseEnv = process.env, { cliHome = null, extra = {}, sharedCaches = null } = {}) {
  const env = { ...baseEnv };
  for (const key of SENSITIVE_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  }
  // Ensure current node directory stays at the front of PATH
  const pathKey = Object.keys(env).find(k => (IS_WIN ? k.toUpperCase() : k) === 'PATH') ?? 'PATH';
  env[pathKey] = [path.dirname(process.execPath), IS_WIN ? windowsBashDir(env[pathKey]) : '', env[pathKey]].filter(Boolean).join(path.delimiter);
  if (cliHome) {
    env.HOME = cliHome;
    env.XDG_CONFIG_HOME = path.join(cliHome, '.config');
    env.XDG_DATA_HOME = path.join(cliHome, '.local', 'share');
    env.XDG_CACHE_HOME = path.join(cliHome, '.cache');
    if (IS_WIN) {
      env.USERPROFILE = cliHome;
      env.APPDATA = path.join(cliHome, 'AppData', 'Roaming');
      env.LOCALAPPDATA = path.join(cliHome, 'AppData', 'Local');
    }
  }
  // ~/.npm is read-only inside the file isolation, ~/.cache is not.
  if (IS_LINUX && !env.npm_config_cache && !env.NPM_CONFIG_CACHE) {
    env.npm_config_cache = path.join(env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), '.cache'), 'agent-fleet-npm');
  }
  Object.assign(env, resolveSharedCaches(sharedCaches), extra);
  return env;
}

export const DEFAULT_SANDBOX_CONFIG_DIRS = [
  'doubao', 'Doubao', 'DoubaoWork', 'codex', 'gemini', 'copilot', 'github-copilot',
  'opencode', 'qwen', 'kimi', 'cursor', 'Cursor', 'grok',
  'workbuddy', 'WorkBuddy', 'workbuddy-cli', 'codebuddy', 'CodeBuddy',
  'agy', 'Antigravity', 'antigravity', 'aider', 'goose', 'crush', 'kilo',
  'uv', 'pip', 'pnpm', 'npm',
];

export const DEFAULT_SANDBOX_LOCAL_SHARE_DIRS = [
  'doubao_cli', 'doubao', 'codex', 'gemini', 'copilot',
  'opencode', 'qwen', 'kimi', 'cursor', 'cursor-agent', 'grok',
  'workbuddy', 'workbuddy-cli', 'CodeBuddyExtension', 'codebuddy',
  'agy', 'antigravity', 'goose', 'crush', 'kilo', 'kiro-cli', 'uv', 'pnpm', 'pipx',
];

const BLOCKED_SANDBOX_CONFIG_DIRS = new Set([
  'gh', 'git', 'systemd', 'autostart', 'gcloud', 'aws', 'ssh', 'gnupg', 'agent-fleet', 'keyrings',
]);

export function detectWsl() {
  if (!IS_LINUX) return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    const ver = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(ver);
  } catch {
    return false;
  }
}

export function resolveSandboxBackend({
  sandboxBackend = 'auto',
  useBwrap = true,
  containerConfig = null,
  platform = process.platform,
  findBinaryFn = findBinary,
} = {}) {
  const requested = String(sandboxBackend ?? 'auto').trim().toLowerCase();
  // Isolation someone asked for by name is never swapped for none: nothing starts until it works.
  const missing = reason => ({ backend: 'unavailable', bin: null, requested, reason });
  if (requested && !SANDBOX_BACKENDS.includes(requested)) return missing(`不认识的隔离方式“${requested.slice(0, 40)}”，配置文件里的 sandboxBackend 只能写 ${SANDBOX_BACKENDS.join('、')}`);
  if (requested === 'env-only') {
    return { backend: 'env-only', bin: null, reason: 'configured env-only' };
  }
  if (requested === 'container') {
    const rt = String(containerConfig?.runtime ?? '').trim().toLowerCase();
    const bin = /^(docker|podman)$/.test(rt)
      ? findBinaryFn(rt)
      : (findBinaryFn('docker') || findBinaryFn('podman'));
    const image = String(containerConfig?.image ?? '').trim();
    if (!image || !/^[a-zA-Z0-9._:/@-]{1,128}$/.test(image)) {
      return missing('没有填容器镜像（配置文件里的 containerSandbox.image）');
    }
    if (!bin) {
      return missing('没找到 Docker 或 Podman');
    }
    return { backend: 'container', bin, image, runtime: path.basename(bin), reason: '' };
  }
  if (requested === 'bwrap') {
    if (platform !== 'linux') return missing('bwrap 只能在 Linux 上用');
    const bwrap = findBinaryFn('bwrap');
    return bwrap ? { backend: 'bwrap', bin: bwrap, reason: '' } : missing('没装 bubblewrap');
  }
  if (platform === 'linux' && useBwrap) {
    const bwrap = findBinaryFn('bwrap');
    if (bwrap) return { backend: 'bwrap', bin: bwrap, reason: '' };
    return { backend: 'env-only', bin: null, reason: 'bwrap not found' };
  }
  return {
    backend: 'env-only',
    bin: null,
    reason: platform !== 'linux' ? 'non-linux host' : 'bwrap disabled',
  };
}

export function getSandboxCapability(useBwrap = true, { sandboxBackend = 'auto', containerConfig = null } = {}) {
  const isWsl = detectWsl();
  const runtimeEnv = isWsl ? 'wsl2' : process.platform;
  const resolved = resolveSandboxBackend({ sandboxBackend, useBwrap, containerConfig });
  if (resolved.backend === 'bwrap') {
    return {
      kind: 'bwrap',
      backend: 'bwrap',
      supported: true,
      osIsolated: true,
      runtimeEnv,
      isWsl,
      label: isWsl ? '隔离运行（WSL2）' : '隔离运行',
      note: 'bwrap',
    };
  }
  if (resolved.backend === 'container') {
    return {
      kind: 'container',
      backend: 'container',
      supported: true,
      osIsolated: true,
      runtimeEnv,
      isWsl,
      label: `容器隔离（${resolved.runtime}）`,
      note: `${resolved.runtime}:${resolved.image}`,
    };
  }
  if (resolved.backend === 'unavailable') {
    return {
      kind: 'unavailable',
      backend: 'unavailable',
      supported: false,
      osIsolated: false,
      runtimeEnv,
      isWsl,
      label: `隔离用不了（${resolved.reason}）`,
      note: resolved.reason,
    };
  }
  return {
    kind: 'env-only',
    backend: 'env-only',
    supported: false,
    osIsolated: false,
    runtimeEnv,
    isWsl,
    label: IS_LINUX
      ? (isWsl ? 'env-only（WSL2 未启用 bwrap）' : 'env-only（未启用 bwrap）')
      : 'env-only（仅工作目录与环境变量脱敏）',
    note: resolved.reason,
  };
}

function sanitizeSandboxSubdirList(defaults, extras = []) {
  const out = [];
  const seen = new Set();
  for (const raw of [...defaults, ...(Array.isArray(extras) ? extras : [])]) {
    const name = String(raw ?? '').trim();
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue;
    if (BLOCKED_SANDBOX_CONFIG_DIRS.has(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export const CLI_SANDBOX_STATE_MAP = {
  codex: { homeRels: ['.codex'], configDirs: ['codex'], shareDirs: ['codex'] },
  claude: { homeRels: ['.claude', '.claude.json'], configDirs: ['claude'], shareDirs: ['claude'] },
  gemini: { homeRels: ['.gemini'], configDirs: ['gemini'], shareDirs: ['gemini'] },
  copilot: { homeRels: ['.copilot'], configDirs: ['copilot', 'github-copilot'], shareDirs: ['copilot'] },
  doubao: { homeRels: ['.doubao', 'Doubao', '.DoubaoWork'], configDirs: ['doubao', 'Doubao', 'DoubaoWork'], shareDirs: ['doubao_cli', 'doubao'] },
  cursor: { homeRels: ['.cursor'], configDirs: ['cursor', 'Cursor'], shareDirs: ['cursor', 'cursor-agent'] },
  grok: { homeRels: ['.grok'], configDirs: ['grok'], shareDirs: ['grok'] },
  workbuddy: { homeRels: ['.workbuddy', 'WorkBuddy', '.workbuddy-cli', '.workbuddy-key-fallback'], configDirs: ['workbuddy', 'WorkBuddy', 'workbuddy-cli'], shareDirs: ['workbuddy', 'workbuddy-cli'] },
  codebuddy: { homeRels: ['.codebuddy'], configDirs: ['codebuddy', 'CodeBuddy'], shareDirs: ['CodeBuddyExtension', 'codebuddy'] },
  opencode: { homeRels: ['.opencode'], configDirs: ['opencode'], shareDirs: ['opencode'] },
  qwen: { homeRels: ['.qwen'], configDirs: ['qwen'], shareDirs: ['qwen'] },
  kimi: { homeRels: ['.kimi'], configDirs: ['kimi'], shareDirs: ['kimi'] },
  agy: { homeRels: ['.agy', '.antigravity'], configDirs: ['agy', 'Antigravity', 'antigravity'], shareDirs: ['agy', 'antigravity'] },
  aider: { homeRels: ['.aider.conf.yml', '.aider.model.settings.yml'], configDirs: ['aider'], shareDirs: [] },
  goose: { homeRels: [], configDirs: ['goose'], shareDirs: ['goose'] },
  crush: { homeRels: [], configDirs: ['crush'], shareDirs: ['crush'] },
  kilo: { homeRels: [], configDirs: ['kilo'], shareDirs: ['kilo'] },
  cline: { homeRels: ['.cline'], configDirs: [], shareDirs: [] },
  droid: { homeRels: ['.factory'], configDirs: [], shareDirs: [] },
  qoder: { homeRels: ['.qoder'], configDirs: [], shareDirs: [] },
  auggie: { homeRels: ['.augment'], configDirs: [], shareDirs: [] },
  kiro: { homeRels: ['.kiro'], configDirs: [], shareDirs: ['kiro-cli'] },
};

function sanitizeHideRelPath(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s || s === '.' || s.startsWith('/')) return null;
  const parts = s.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return null;
  return path.join(...parts);
}

export function parseTmpDbusSocketPath(dbusAddr) {
  const raw = String(dbusAddr ?? '').trim();
  if (!raw) return null;
  const m = raw.match(/unix:path=(\/tmp\/[^,;\s]+)/);
  if (!m) return null;
  const sock = path.posix.resolve(m[1]);
  if (!sock.startsWith('/tmp/') || sock === '/tmp') return null;
  return sock;
}

function isLiveTmpDbus(addr) {
  const sock = parseTmpDbusSocketPath(addr);
  if (!sock) return true;
  try { return fs.lstatSync(sock).isSocket(); } catch { return false; }
}

// Resolve a live D-Bus session bus address when an inherited/unit /tmp/dbus-* socket has gone stale
// (e.g. after desktop session restart). Falls back to $XDG_RUNTIME_DIR/bus-address or $XDG_RUNTIME_DIR/bus.
export function resolveLiveDbusAddress(dbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS, runtimeDir = process.env.XDG_RUNTIME_DIR) {
  const raw = String(dbusAddress ?? '').trim();
  if (raw && isLiveTmpDbus(raw)) return raw;
  const rt = String(runtimeDir ?? '').trim();
  if (rt) {
    try {
      const addrFile = path.join(rt, 'bus-address');
      if (fs.existsSync(addrFile)) {
        const line = fs.readFileSync(addrFile, 'utf8').split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
        if (line && isLiveTmpDbus(line)) return line;
      }
    } catch { /* unreadable or missing */ }
    try {
      const busSock = path.join(rt, 'bus');
      if (fs.lstatSync(busSock).isSocket()) return `unix:path=${busSock}`;
    } catch { /* missing or not a socket */ }
  }
  return raw;
}

// Device nodes a program needs to use the graphics card (NVIDIA, Mesa, and WSL2's /dev/dxg).
export function listGpuDevices(devDir = '/dev') {
  try {
    return fs.readdirSync(devDir).filter(n => /^(nvidia.*|dri|dxg|kfd)$/.test(n)).sort().map(n => path.join(devDir, n));
  } catch {
    return [];
  }
}

export function taskWantsGpu(task = {}, role = {}) {
  return [task, role].some(x =>
    (Array.isArray(x?.needs) && x.needs.some(n => ['gpu', 'comfyui'].includes(String(n).toLowerCase())))
    || Number(x?.slots?.gpu ?? 0) > 0);
}

// Why no AI may start here, or '' when it may.
export function sandboxProblem(config = {}, opts = {}) {
  const r = resolveSandboxBackend({
    sandboxBackend: config.sandboxBackend, useBwrap: config.useBwrap !== false, containerConfig: config.containerSandbox ?? null, ...opts,
  });
  return r.backend === 'unavailable' ? sandboxRefusal(r) : '';
}

const sandboxRefusal = r => (/^不认识/.test(r.reason) ? `设置的文件隔离方式用不了：${r.reason}。到“⋯ → 设置”里把沙箱模式改成自动` : `设置了${r.requested === 'container' ? '容器' : ' bwrap '}隔离，但现在用不了：${r.reason}。装好它，或到“⋯ → 设置”里把沙箱模式改成自动`);

export function wrapSandbox(cmd, args, {
  workdir,
  cliHome = null,
  accountsRoot = null,
  useBwrap = true,
  sandboxBackend = 'auto',
  containerConfig = null,
  sharedCaches = null,
  findBinaryFn = findBinary,
  extraConfigDirs = [],
  extraShareDirs = [],
  disabledClis = [],
  hideDirs = [],
  activeCli = null,
  readOnlyDirs = [],
  gpu = false,
  gpuDevices = listGpuDevices(),
  homeDir = os.homedir(),
  dbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS,
  runtimeDir = process.env.XDG_RUNTIME_DIR,
} = {}) {
  const resolved = resolveSandboxBackend({ sandboxBackend, useBwrap, containerConfig, findBinaryFn });
  if (resolved.backend === 'unavailable') throw new Error(sandboxRefusal(resolved));
  const cachePaths = Object.values(resolveSharedCaches(sharedCaches)).filter(p => fs.existsSync(p));
  if (resolved.backend === 'env-only') {
    return { cmd, args, sandboxed: false, sandboxKind: 'env-only', backend: 'env-only', reason: resolved.reason };
  }
  if (resolved.backend === 'container') {
    const containerArgs = ['run', '--rm', '--workdir', workdir, '-v', `${workdir}:${workdir}`];
    for (const dir of cachePaths) containerArgs.push('-v', `${dir}:${dir}`);
    for (const dir of readOnlyDirs) containerArgs.push('-v', `${dir}:${dir}:ro`);
    if (containerConfig?.network === 'none') containerArgs.push('--network', 'none');
    containerArgs.push(resolved.image, cmd, ...args);
    return { cmd: resolved.bin, args: containerArgs, sandboxed: true, sandboxKind: 'container', backend: 'container' };
  }
  const bwrap = resolved.bin;
  const home = homeDir;
  const disabledSet = new Set(
    (Array.isArray(disabledClis) ? disabledClis : []).map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean)
  );
  const hiddenHomeRels = new Set();
  const hiddenConfigDirs = new Set();
  const hiddenShareDirs = new Set();
  for (const name of disabledSet) {
    const spec = CLI_SANDBOX_STATE_MAP[name];
    if (!spec) continue;
    for (const r of spec.homeRels) hiddenHomeRels.add(path.normalize(r));
    for (const c of spec.configDirs) hiddenConfigDirs.add(c);
    for (const sh of spec.shareDirs) hiddenShareDirs.add(sh);
  }
  for (const raw of (Array.isArray(hideDirs) ? hideDirs : [])) {
    const rel = sanitizeHideRelPath(raw);
    if (rel) hiddenHomeRels.add(path.normalize(rel));
  }
  const wrapArgs = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/dev/shm',
  ];
  // The private /dev above has no graphics card; only tasks that ask for one get it.
  if (gpu) for (const dev of gpuDevices) wrapArgs.push('--dev-bind-try', dev, dev);
  // Pass through a single D-Bus session Unix socket under /tmp when desktop environments
  // (e.g. X11/sandboxed desktops) place $DBUS_SESSION_BUS_ADDRESS there instead of $XDG_RUNTIME_DIR/bus,
  // so CLIs like `agy` can reuse the desktop keyring session without exposing the rest of /tmp.
  const effectiveDbus = resolveLiveDbusAddress(dbusAddress, runtimeDir);
  const tmpDbusSock = parseTmpDbusSocketPath(effectiveDbus);
  if (tmpDbusSock) {
    try {
      if (fs.lstatSync(tmpDbusSock).isSocket()) {
        wrapArgs.push('--ro-bind', tmpDbusSock, tmpDbusSock);
      }
    } catch { /* socket missing or unreadable */ }
  }
  // Keep $XDG_RUNTIME_DIR under --ro-bind / / (read-only) rather than hiding it with --tmpfs,
  // so desktop/Electron CLIs (e.g. doubao) can still reach the D-Bus session socket ($XDG_RUNTIME_DIR/bus).
  // Ensure ~/.cursor/projects exists so cursor-agent does not crash with ENOENT on non-recursive mkdir.
  const cursorDir = path.join(home, '.cursor');
  if (!disabledSet.has('cursor') && !hiddenHomeRels.has('.cursor') && fs.existsSync(cursorDir)) {
    try { fs.mkdirSync(path.join(cursorDir, 'projects'), { recursive: true }); } catch { /* ignore */ }
  }
  // Allow CLIs to update their own session/token/log/cache files under $HOME.
  const stateRels = [
    '.doubao', 'Doubao', '.DoubaoWork', '.codex', '.gemini', '.copilot',
    '.workbuddy', 'WorkBuddy', '.workbuddy-cli', '.workbuddy-key-fallback', '.codebuddy', '.opencode', '.qwen', '.kimi', '.cursor', '.grok',
    '.cline', '.factory', '.qoder', '.augment', '.kiro',
    '.agy', '.antigravity', '.cache',
    path.join('.local', 'state'),
  ];
  const allowClaudeState = String(activeCli ?? '').trim().toLowerCase() === 'claude'
    && !disabledSet.has('claude')
    && !hiddenHomeRels.has('.claude');
  for (const stateRel of stateRels) {
    if (hiddenHomeRels.has(path.normalize(stateRel))) continue;
    const target = path.join(home, stateRel);
    if (fs.existsSync(target)) wrapArgs.push('--bind', target, target);
  }
  if (allowClaudeState) {
    for (const rel of ['.claude', '.claude.json']) {
      if (hiddenHomeRels.has(path.normalize(rel))) continue;
      const target = path.join(home, rel);
      if (fs.existsSync(target)) wrapArgs.push('--bind', target, target);
    }
  }
  const effectiveExtraConfigDirs = allowClaudeState ? [...extraConfigDirs, 'claude'] : extraConfigDirs;
  const effectiveExtraShareDirs = allowClaudeState ? [...extraShareDirs, 'claude'] : extraShareDirs;
  // Mask ~/.config with tmpfs and explicitly allowlist only known CLI config directories
  // (plus opt-in extraConfigDirs from worker config / declarative adapters).
  const configDir = path.join(home, '.config');
  if (fs.existsSync(configDir)) {
    wrapArgs.push('--tmpfs', configDir);
    for (const name of sanitizeSandboxSubdirList(DEFAULT_SANDBOX_CONFIG_DIRS, effectiveExtraConfigDirs)) {
      if (hiddenConfigDirs.has(name) || (name === 'claude' && !allowClaudeState)) continue;
      const target = path.join(configDir, name);
      if (fs.existsSync(target)) wrapArgs.push('--bind', target, target);
    }
  }
  // Mask ~/.local/share with tmpfs and explicitly allowlist only known CLI data directories
  // (plus opt-in extraConfigDirs/extraShareDirs, while always hiding keyrings, kwalletd, browser data).
  const localShareDir = path.join(home, '.local', 'share');
  if (fs.existsSync(localShareDir)) {
    wrapArgs.push('--tmpfs', localShareDir);
    for (const name of sanitizeSandboxSubdirList(DEFAULT_SANDBOX_LOCAL_SHARE_DIRS, [...effectiveExtraConfigDirs, ...effectiveExtraShareDirs])) {
      if (name === 'keyrings' || hiddenShareDirs.has(name) || (name === 'claude' && !allowClaudeState)) continue;
      const target = path.join(localShareDir, name);
      if (fs.existsSync(target)) wrapArgs.push('--bind', target, target);
    }
  }
  // Hide host credentials, browser profiles, Claude interactive state (except when Claude itself runs), disabled CLI states & orchestrator configs.
  const resolvedWorkdir = path.resolve(workdir);
  const secretRels = [
    '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.netrc', '.git-credentials',
    '.mozilla', '.pki',
    ...(allowClaudeState ? [] : ['.claude', '.claude.json', path.join('.config', 'claude'), path.join('.local', 'share', 'claude')]),
    path.join('.config', 'gh'),
    '.agent-fleet',
    path.join('.agent-fleet-data', '.github-token'),
    path.join('.local', 'share', 'keyrings'),
    ...hiddenHomeRels,
  ];
  for (const secretRel of secretRels) {
    const target = path.join(home, secretRel);
    const resolvedTarget = path.resolve(target);
    if (resolvedWorkdir === resolvedTarget || resolvedWorkdir.startsWith(resolvedTarget + path.sep)) continue;
    if (fs.existsSync(target)) {
      const st = fs.statSync(target);
      if (st.isDirectory()) wrapArgs.push('--tmpfs', target);
      else wrapArgs.push('--ro-bind', '/dev/null', target);
    }
  }
  // Hide sibling isolated accounts' credential directories before binding only the active account's cliHome.
  if (accountsRoot && fs.existsSync(accountsRoot)) {
    const resolvedAccountsRoot = path.resolve(accountsRoot);
    if (resolvedWorkdir !== resolvedAccountsRoot && !resolvedWorkdir.startsWith(resolvedAccountsRoot + path.sep)) {
      wrapArgs.push('--tmpfs', accountsRoot);
    }
  }
  // Bind dedicated CLI account home read-write if configured.
  if (cliHome && fs.existsSync(cliHome)) {
    wrapArgs.push('--bind', cliHome, cliHome);
  }
  // Bind workdir last so it is always writable even when nested under $HOME/.agent-fleet-data.
  // .NET keeps its named mutexes in a folder there, and every dotnet command fails when it cannot make one.
  if (runtimeDir && fs.existsSync(runtimeDir)) {
    const dotnetDir = path.join(runtimeDir, '.dotnet');
    try {
      fs.mkdirSync(dotnetDir, { recursive: true, mode: 0o700 });
      wrapArgs.push('--bind', dotnetDir, dotnetDir);
    } catch { /* not writable for us either */ }
  }
  for (const dir of cachePaths) {
    wrapArgs.push('--bind', dir, dir);
  }
  // After the folders hidden above, so these can be read wherever they are.
  for (const dir of readOnlyDirs) if (fs.existsSync(dir)) wrapArgs.push('--ro-bind', dir, dir);
  wrapArgs.push('--bind', workdir, workdir, '--chdir', workdir, '--die-with-parent');
  wrapArgs.push('--', cmd, ...args);
  return { cmd: bwrap, args: wrapArgs, sandboxed: true, sandboxKind: 'bwrap', backend: 'bwrap' };
}

export function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } catch {
      // ignore
    }
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
  setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }, 8000).unref();
}

// Some CLIs put the reply at the start of one JSON line that also carries every tool call of a long run.
const STDOUT_KEEP = 8_000_000;

export function spawnProcess(cmd, args, { cwd, env, timeoutMs = 4 * 60 * 60_000, onSpawn, onStdout, onStderr, onClose } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let effectiveEnv = env;
    if (!IS_WIN && !IS_MAC) {
      const baseEnv = env ?? process.env;
      const liveDbus = resolveLiveDbusAddress(baseEnv.DBUS_SESSION_BUS_ADDRESS, baseEnv.XDG_RUNTIME_DIR);
      if (liveDbus && liveDbus !== String(baseEnv.DBUS_SESSION_BUS_ADDRESS ?? '').trim()) {
        effectiveEnv = { ...baseEnv, DBUS_SESSION_BUS_ADDRESS: liveDbus };
      }
    }
    const child = spawn(...realProgram(cmd, args), {
      cwd,
      env: effectiveEnv,
      windowsHide: true,
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      finish({ code: -2, stdout, stderr: stderr + '\nTimed out', timedOut: true });
    }, timeoutMs);

    onSpawn?.(child.pid, () => killProcessTree(child.pid));
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 2 * STDOUT_KEEP) stdout = stdout.slice(-STDOUT_KEEP);
      onStdout?.(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-300_000);
      onStderr?.(chunk);
    });
    child.on('error', err => finish({ code: -1, stdout, stderr: stderr + '\n' + err.message, timedOut: false }));
    child.on('close', code => {
      if (!settled && Number.isInteger(code)) onClose?.(Date.now());
      finish({ code: code ?? -1, stdout, stderr, timedOut: false });
    });
    child.on('exit', code => {
      setTimeout(() => {
        try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* ignore */ }
        finish({ code: code ?? -1, stdout, stderr, timedOut: false });
      }, 5000).unref();
    });
  });
}

export function getFreeDiskGb(targetPath = os.homedir()) {
  try {
    const st = fs.statfsSync(targetPath);
    return Math.round((st.bavail * st.bsize) / (2 ** 30) * 10) / 10;
  } catch {
    return null;
  }
}

export function detectHardware(targetPath = os.homedir()) {
  let osName = `${os.type()} ${os.release()}`;
  if (IS_WIN) {
    osName = os.version();
  } else {
    try {
      const m = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m);
      if (m) osName = m[1];
    } catch { /* keep default */ }
  }
  let gpu = null;
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) {
      gpu = out.split('\n').map(l => {
        const [name, mem] = l.split(',').map(x => x.trim());
        return `${name.replace(/^NVIDIA (GeForce )?/, '')} ${Math.round(Number(mem) / 1024)}GB`;
      }).join(', ');
    }
  } catch {
    // No NVIDIA GPU or driver
  }
  const unity = detectUnity();
  const bwrap = hasBwrap();
  const isWsl = detectWsl();
  const runtimeEnv = isWsl ? 'wsl2' : process.platform;
  const freeDiskGb = getFreeDiskGb(targetPath);
  return {
    platform: process.platform,
    runtimeEnv,
    isWsl,
    arch: os.arch(),
    os: osName,
    cpu: os.cpus()[0]?.model?.trim() ?? 'unknown',
    memGb: Math.round(os.totalmem() / (2 ** 30)),
    freeDiskGb,
    gpu,
    unity,
    bwrap,
    nodeVersion: process.versions.node,
  };
}

export function recommendSlotsForHardware(hw = {}) {
  const memGb = Number(hw?.memGb ?? 0);
  const total = memGb >= 32 ? 3 : memGb >= 16 ? 2 : 1;
  return {
    total,
    heavy: 1,
    gpu: hw?.gpu ? 1 : 0,
    unity: hw?.unity ? 1 : 0,
  };
}

export function detectUnity() {
  if (IS_WIN) {
    const roots = ['C:\\Program Files\\Unity\\Hub\\Editor', 'D:\\Program Files\\Unity\\Hub\\Editor'];
    for (const r of roots) {
      try {
        const vers = fs.readdirSync(r);
        for (const v of vers) {
          const bin = path.join(r, v, 'Editor', 'Unity.exe');
          if (fs.existsSync(bin)) return bin;
        }
      } catch { /* ignore */ }
    }
  } else {
    const hub = path.join(os.homedir(), 'Unity', 'Hub', 'Editor');
    try {
      for (const v of fs.readdirSync(hub)) {
        const bin = path.join(hub, v, 'Editor', 'Unity');
        if (fs.existsSync(bin)) return bin;
      }
    } catch { /* ignore */ }
  }
  return findBinary(['unity-editor', 'Unity']);
}

export const WIN_TASK_NAME = 'SoloyardWorker';

function windowsStartupVbsPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AgentFleetWorker.vbs');
}

function psSingleQuote(s) {
  return `'${String(s ?? '').replaceAll("'", "''")}'`;
}

// Registers an interactive desktop-logon Scheduled Task launching node.exe hidden via a small
// PowerShell wrapper with redirected stdio, preventing conhost QuickEdit freezes and antivirus
// removal of .vbs files while keeping Windows Credential Manager accessible.
export function buildWindowsScheduledTaskPs(nodeBin, entryScript, configPath, { taskName = WIN_TASK_NAME, startNow = false } = {}) {
  const cfgDir = path.win32.dirname(String(configPath ?? ''));
  const launcherPath = path.win32.join(cfgDir, 'soloyard-launch.ps1');
  const outLog = path.win32.join(cfgDir, 'worker.stdout.log');
  const errLog = path.win32.join(cfgDir, 'worker.stderr.log');
  const nodeArgs = `"${entryScript}" up --config "${configPath}"`;
  const launcherContent = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$exe = ${psSingleQuote(nodeBin)}`,
    `$argLine = ${psSingleQuote(nodeArgs)}`,
    `$outLog = ${psSingleQuote(outLog)}`,
    `$errLog = ${psSingleQuote(errLog)}`,
    `$dir = ${psSingleQuote(cfgDir)}`,
    `try { Start-Process -FilePath $exe -ArgumentList $argLine -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog } catch { Start-Process -FilePath $exe -ArgumentList $argLine -WorkingDirectory $dir -WindowStyle Hidden }`,
  ].join('\r\n');
  const taskArgs = `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcherPath}"`;
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$launcherDir = ${psSingleQuote(cfgDir)}`,
    `if ($launcherDir -and -not (Test-Path -LiteralPath $launcherDir)) { New-Item -ItemType Directory -Path $launcherDir -Force | Out-Null }`,
    `$launcherPath = ${psSingleQuote(launcherPath)}`,
    `$launcherBody = ${psSingleQuote(launcherContent)}`,
    `[System.IO.File]::WriteAllText($launcherPath, $launcherBody, [System.Text.UTF8Encoding]::new($true))`,
    `$id = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name`,
    `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psSingleQuote(taskArgs)}`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $id`,
    `$principal = New-ScheduledTaskPrincipal -UserId $id -LogonType Interactive`,
    `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 0)`,
    `Register-ScheduledTask -TaskName ${psSingleQuote(taskName)} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
  ];
  if (startNow) lines.push(`Start-ScheduledTask -TaskName ${psSingleQuote(taskName)}`);
  return lines.join('\r\n');
}

function hasWindowsScheduledTask(taskName = WIN_TASK_NAME) {
  if (!IS_WIN) return false;
  try {
    execFileSync('schtasks', ['/Query', '/TN', taskName], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function chooseBestWindowsDataDir(drives = [], { homeDrive = 'C', minSystemGb = 20, minAltGb = 30, folderName = 'soloyard-data' } = {}) {
  const homeKey = String(homeDrive || 'C').replace(/:.*$/, '').toUpperCase();
  const list = (Array.isArray(drives) ? drives : [])
    .map(d => ({ name: String(d?.name ?? '').replace(/:.*$/, '').toUpperCase(), freeGb: Number(d?.freeGb) }))
    .filter(d => /^[A-Z]$/.test(d.name) && Number.isFinite(d.freeGb) && d.freeGb >= 0);
  const sys = list.find(d => d.name === homeKey);
  if (!sys || sys.freeGb >= minSystemGb) return '';
  const alt = list.filter(d => d.name !== homeKey && d.freeGb >= minAltGb && d.freeGb >= sys.freeGb * 2)
    .sort((a, b) => b.freeGb - a.freeGb)[0];
  return alt ? `${alt.name}:\\${folderName}` : '';
}

export function detectWindowsBestDataDir() {
  if (!IS_WIN || typeof fs.statfsSync !== 'function') return '';
  const homeDrive = (process.env.SystemDrive || process.env.USERPROFILE || 'C:').slice(0, 1).toUpperCase();
  const drives = [];
  for (const letter of ['C', 'D', 'E', 'F']) {
    try {
      const st = fs.statfsSync(`${letter}:\\`);
      const freeGb = Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(2));
      drives.push({ name: letter, freeGb });
    } catch { /* drive absent or unready */ }
  }
  return chooseBestWindowsDataDir(drives, { homeDrive });
}

export function buildAutoStartSpec(entryScript, configPath) {
  const nodeBin = process.execPath;
  if (IS_WIN) {
    const vbsPath = windowsStartupVbsPath();
    const cmdLine = `"${nodeBin}" "${entryScript}" up --config "${configPath}"`;
    const content = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "${cmdLine.replace(/"/g, '""')}", 0, False\r\n`;
    return {
      platform: 'win32',
      kind: 'startup-folder',
      taskName: WIN_TASK_NAME,
      description: 'Windows Startup folder (hidden VBScript, zero Admin required)',
      filePath: vbsPath,
      content,
      command: `wscript.exe "${vbsPath}"`,
    };
  }
  if (IS_MAC) {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.agentfleet.worker.plist');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.agentfleet.worker</string>
  <key>ProgramArguments</key><array>
    <string>${nodeBin}</string><string>${entryScript}</string><string>up</string><string>--config</string><string>${configPath}</string>
  </array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>\n`;
    return { platform: 'darwin', kind: 'launchd', filePath: plistPath, content, command: `launchctl load -w "${plistPath}"` };
  }
  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'agent-fleet.service');
  const mergedPath = [...new Set([
    path.dirname(nodeBin),
    `${os.homedir()}/.local/bin`,
    `${os.homedir()}/.npm-global/bin`,
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean))].join(':');
  const sessionEnvLines = [
    'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  ]
    .filter(k => {
      if (typeof process.env[k] !== 'string' || !process.env[k].trim() || /[\r\n]/.test(process.env[k])) return false;
      // Ephemeral /tmp/dbus-* sockets change on desktop restart and would override PassEnvironment.
      if (k === 'DBUS_SESSION_BUS_ADDRESS' && parseTmpDbusSocketPath(process.env[k])) return false;
      return true;
    })
    .map(k => `Environment="${k}=${process.env[k].replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  const content = `[Unit]
Description=Soloyard Worker and Control UI
After=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${entryScript} up --config ${configPath}
Restart=always
RestartSec=2
PassEnvironment=DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR DISPLAY
Environment=PATH=${mergedPath}
${sessionEnvLines.length ? sessionEnvLines.join('\n') + '\n' : ''}
[Install]
WantedBy=default.target
`;
  return { platform: 'linux', kind: 'systemd-user', filePath: unitPath, content, command: 'systemctl --user daemon-reload && systemctl --user enable --now agent-fleet.service' };
}

// A terminal opened on the desktop hands down INVOCATION_ID too; only the process systemd started itself comes back
// when it ends.
export function isOwnService(env = process.env, pid = process.pid) {
  return Boolean(env.INVOCATION_ID) && (!env.SYSTEMD_EXEC_PID || env.SYSTEMD_EXEC_PID === String(pid));
}

// Restarting the service does nothing for a program started by hand with other settings.
export function serviceRuns(configPath, file = path.join(os.homedir(), '.config', 'systemd', 'user', 'agent-fleet.service')) {
  try {
    const buf = fs.readFileSync(file);
    const text = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
      ? buf.subarray(2).toString('utf16le')
      : buf.toString('utf8');
    return text.includes(configPath);
  } catch { return true; }
}

export function getAutoStartStatus() {
  if (IS_WIN) {
    const hasTask = hasWindowsScheduledTask();
    const hasVbs = fs.existsSync(windowsStartupVbsPath());
    return {
      supported: true,
      platform: 'win32',
      kind: hasTask ? 'scheduled-task' : 'startup-folder',
      enabled: hasTask || hasVbs,
      active: null,
      runningUnderService: false,
    };
  }
  if (IS_MAC) {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.agentfleet.worker.plist');
    const enabled = fs.existsSync(plistPath);
    let active = false;
    try {
      execFileSync('launchctl', ['list', 'com.agentfleet.worker'], { stdio: 'ignore', timeout: 4000 });
      active = true;
    } catch { /* not loaded */ }
    return { supported: true, platform: 'darwin', kind: 'launchd', enabled, active, runningUnderService: false };
  }
  // Linux systemd --user
  try {
    const enOut = execFileSync('systemctl', ['--user', 'is-enabled', 'agent-fleet.service'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    let active = false;
    try {
      const actOut = execFileSync('systemctl', ['--user', 'is-active', 'agent-fleet.service'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      active = actOut === 'active';
    } catch { /* inactive */ }
    return {
      supported: true,
      platform: 'linux',
      kind: 'systemd-user',
      enabled: enOut === 'enabled',
      active,
      runningUnderService: isOwnService(),
    };
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? '');
    if (/disabled|not-found|no such file|could not be found|unit agent-fleet\.service/i.test(msg)) {
      return {
        supported: true,
        platform: 'linux',
        kind: 'systemd-user',
        enabled: false,
        active: false,
        runningUnderService: isOwnService(),
      };
    }
    return {
      supported: false,
      platform: 'linux',
      kind: 'systemd-user',
      enabled: false,
      active: false,
      runningUnderService: isOwnService(),
      reason: msg.trim() || 'systemctl --user 不可用',
    };
  }
}

// Windows wscript.exe reads UTF-8 without BOM as local ANSI and mangles non-ASCII user paths; UTF-16 LE with BOM works on every locale.
export function writeAutoStartFile(spec) {
  if (!spec?.filePath || !spec?.content) return;
  fs.mkdirSync(path.dirname(spec.filePath), { recursive: true });
  if (spec.platform === 'win32') {
    fs.writeFileSync(spec.filePath, `\uFEFF${spec.content}`, 'utf16le');
  } else {
    fs.writeFileSync(spec.filePath, spec.content, 'utf8');
  }
}

export function installAutoStart(entryScript, configPath, { startNow = true } = {}) {
  const spec = buildAutoStartSpec(entryScript, configPath);
  if (IS_WIN) {
    try {
      const ps = buildWindowsScheduledTaskPs(process.execPath, entryScript, configPath, { startNow });
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        stdio: 'pipe',
        timeout: 15_000,
        windowsHide: true,
      });
      // Remove legacy Startup .vbs / task so it does not double-start on logon.
      const vbsPath = windowsStartupVbsPath();
      try { if (fs.existsSync(vbsPath)) fs.rmSync(vbsPath, { force: true }); } catch { /* ignore */ }
      try { execFileSync('schtasks', ['/Delete', '/F', '/TN', 'AgentFleetWorker'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); } catch { /* ignore */ }
      return {
        ok: true,
        enabled: true,
        started: Boolean(startNow),
        spec: {
          ...spec,
          kind: 'scheduled-task',
          description: 'Windows Scheduled Task (interactive desktop logon, zero Admin required)',
          command: `schtasks /Run /TN ${WIN_TASK_NAME}`,
        },
        status: getAutoStartStatus(),
      };
    } catch {
      // Fall back to Startup folder VBScript when Scheduled Task registration is blocked.
    }
  }
  writeAutoStartFile(spec);
  try {
    if (IS_WIN) {
      if (startNow) {
        const child = spawn('wscript.exe', [spec.filePath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      }
    } else if (IS_MAC) {
      try { execFileSync('launchctl', ['unload', '-w', spec.filePath], { stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
      if (startNow) {
        execFileSync('launchctl', ['load', '-w', spec.filePath], { stdio: 'pipe', timeout: 8000 });
      }
    } else {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', timeout: 8000 });
      const enableArgs = startNow
        ? ['--user', 'enable', '--now', 'agent-fleet.service']
        : ['--user', 'enable', 'agent-fleet.service'];
      execFileSync('systemctl', enableArgs, { stdio: 'pipe', timeout: 10_000 });
      try {
        const user = os.userInfo().username;
        if (user) execFileSync('loginctl', ['enable-linger', user], { stdio: 'ignore', timeout: 5000 });
      } catch { /* best-effort */ }
    }
  } catch (err) {
    const detail = String(err?.stderr ?? err?.message ?? '').trim();
    throw new Error(`自动注册开机自启失败${detail ? `（${detail}）` : ''}。可手动执行：${spec.command}`);
  }
  return {
    ok: true,
    enabled: true,
    started: Boolean(startNow),
    spec,
    status: getAutoStartStatus(),
  };
}

export function uninstallAutoStart(configPath = null) {
  try {
    if (IS_WIN) {
      const vbsPath = windowsStartupVbsPath();
      if (fs.existsSync(vbsPath)) fs.rmSync(vbsPath, { force: true });
      try { execFileSync('schtasks', ['/Delete', '/F', '/TN', WIN_TASK_NAME], { stdio: 'ignore', timeout: 5000, windowsHide: true }); } catch { /* ignore */ }
      try { execFileSync('schtasks', ['/Delete', '/F', '/TN', 'AgentFleetWorker'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); } catch { /* ignore */ }
      if (configPath) {
        const oldVbs = path.join(path.dirname(configPath), 'start-hidden.vbs');
        if (fs.existsSync(oldVbs)) fs.rmSync(oldVbs, { force: true });
      }
    } else if (IS_MAC) {
      const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.agentfleet.worker.plist');
      try { execFileSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
      if (fs.existsSync(plistPath)) fs.rmSync(plistPath, { force: true });
    } else {
      try { execFileSync('systemctl', ['--user', 'disable', '--now', 'agent-fleet.service'], { stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
      const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'agent-fleet.service');
      if (fs.existsSync(unitPath)) fs.rmSync(unitPath, { force: true });
      try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
    }
  } catch { /* best-effort */ }
  return { ok: true, enabled: false, status: getAutoStartStatus() };
}

// Set for a process that replaces a running one: it waits for the old one to release the port.
export const RESTART_ENV = 'AGENT_FLEET_RESTARTING';

export function scheduleServiceRestart(entryScript, configPath) {
  if (!IS_WIN && !IS_MAC && isOwnService()) {
    return { mode: 'systemd-exit' };
  }
  const st = getAutoStartStatus();
  if (!IS_WIN && !IS_MAC && st.enabled && serviceRuns(configPath)) {
    const child = spawn('sh', ['-c', 'sleep 1 && systemctl --user restart agent-fleet.service'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { mode: 'service-handover' };
  }
  if (IS_WIN) {
    if (hasWindowsScheduledTask()) {
      const child = spawn('schtasks.exe', ['/Run', '/TN', WIN_TASK_NAME], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return { mode: 'service-handover' };
    }
    // Start the program directly. Going through `cmd /c "... \"path\""` broke the quotes, and
    // wscript.exe reports the broken path as "not enough memory".
    const vbs = windowsStartupVbsPath();
    const viaVbs = st.enabled && fs.existsSync(vbs) && serviceRuns(configPath, vbs);
    const [cmd, args] = viaVbs
      ? ['wscript.exe', [vbs]]
      : [process.execPath, [entryScript, 'up', '--config', configPath]];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, [RESTART_ENV]: '1' },
    });
    child.unref();
    return { mode: viaVbs ? 'service-handover' : 'detached-respawn' };
  }
  const child = spawn('sh', ['-c', 'sleep 1 && exec "$0" "$1" up --config "$2"', process.execPath, entryScript, configPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return { mode: 'detached-respawn' };
}

function isTailscaleIp(ip) {
  const parts = String(ip ?? '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function listLocalNetworkUrls(port = 4310) {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [iface, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs ?? []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      const ip = addr.address;
      const isTs = isTailscaleIp(ip) || /tailscale|utun/i.test(iface);
      const isLan = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(ip);
      const isVirtual = /^(wg|tun|tap|zt|docker|br-|virbr|veth|vmnet|vbox)|vEthernet|VMware|VirtualBox|WireGuard|WSL/i.test(iface);
      const kind = isTs ? 'Tailscale' : isVirtual ? '虚拟网络' : isLan ? '局域网' : '本机网卡';
      list.push({ ip, kind, iface, url: `http://${ip}:${port}` });
    }
  }
  // The one that works for most people comes first; a computer next door cannot reach a VPN or Docker address.
  const rank = k => ['局域网', 'Tailscale', '本机网卡', '虚拟网络'].indexOf(k);
  list.sort((a, b) => rank(a.kind) - rank(b.kind) || a.ip.localeCompare(b.ip));
  return list;
}
