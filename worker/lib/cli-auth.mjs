// Cross-platform Model CLI login session manager & secure per-CLI API-key store.
// Keys are saved in `<dataDir>/.cli-env.json` with 0600 permissions and NEVER returned by GET APIs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';
import { realProgram } from './platform.mjs';
import { toolOf } from './plugins.mjs';

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const URL_RE = /https:\/\/[^\s"'<>)\]]+/g;
const CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const MANUAL_CODE_RE = /(?:paste|enter)\s+(?:the\s+)?(?:authorization|auth|verification)\s+code|press enter|粘贴.*(?:授权码|验证码)|输入.*(?:授权码|验证码)/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const QR_PATH_RE_POSIX = /(?:\/[^\s"'<>()|`]+)+\.png/gi;
const QR_PATH_RE_WIN = /[A-Za-z]:[\\/][^\s"'<>()|`]+\.png/gi;

function isInsideDir(filePath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tryReadQrPngDataUrl(text) {
  const raw = String(text ?? '');
  const candidates = [
    ...(raw.match(QR_PATH_RE_POSIX) ?? []),
    ...(raw.match(QR_PATH_RE_WIN) ?? []),
  ];
  const tmpRoot = os.tmpdir();
  const homeRoot = os.homedir();
  for (const cand of candidates) {
    try {
      const resolved = path.resolve(cand);
      if (!isInsideDir(resolved, tmpRoot) && !isInsideDir(resolved, homeRoot)) continue;
      if (!fs.existsSync(resolved)) continue;
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 8 || st.size > 512 * 1024) continue;
      const buf = fs.readFileSync(resolved);
      if (!buf.subarray(0, 8).equals(PNG_MAGIC)) continue;
      return `data:image/png;base64,${buf.toString('base64')}`;
    } catch { /* ignore unreadable candidates */ }
  }
  return null;
}

// How each tool signs in is in its plugin; Grok Bot has no command line, only an address and a key.
const GROK_BOT_LOGIN = { loginArgs: null, loginCommand: '', envKeys: ['GROK_BOT_URL', 'GROK_BOT_KEY'], loginMode: 'key' };
const loginOf = cli => (cli === 'grok-bot' ? GROK_BOT_LOGIN : toolOf(cli)?.login ?? null);

export function cliEnvFilePath(dataDir = path.join(os.homedir(), '.agent-fleet-data')) {
  return path.join(dataDir, '.cli-env.json');
}

function readAllCliEnv(dataDir) {
  const f = cliEnvFilePath(dataDir);
  if (!fs.existsSync(f)) return {};
  const data = readJsonSafe(f, {});
  return data && typeof data === 'object' ? data : {};
}

export function cliEnvStorageKey(cliName, accountId = null) {
  const cleanCli = String(cliName ?? '').trim().toLowerCase();
  const cleanAcct = String(accountId ?? '').trim();
  if (!cleanAcct || cleanAcct === 'default') return cleanCli;
  return `${cleanCli}@${cleanAcct}`;
}

export function loadCliEnv(dataDir, cliName, accountId = null) {
  if (!dataDir || !cliName) return {};
  const all = readAllCliEnv(dataDir);
  const entry = all[cliEnvStorageKey(cliName, accountId)];
  if (!entry || typeof entry !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (ENV_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

export function listCliEnvKeyNames(dataDir, cliName, accountId = null) {
  return Object.keys(loadCliEnv(dataDir, cliName, accountId)).sort();
}

export function deleteCliEnvEntry(dataDir, cliName, accountId = null) {
  if (!dataDir || !cliName) return;
  const f = cliEnvFilePath(dataDir);
  if (!fs.existsSync(f)) return;
  const all = readAllCliEnv(dataDir);
  const key = cliEnvStorageKey(cliName, accountId);
  if (!(key in all)) return;
  delete all[key];
  writeJsonAtomic(f, all);
  try { fs.chmodSync(f, 0o600); } catch { /* ignore on Windows */ }
}

export function saveCliEnv(dataDir, cliName, entries = {}, accountId = null) {
  const cleanName = String(cliName ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
    throw new Error('非法的 CLI 标识名');
  }
  const cleanAcct = String(accountId ?? '').trim();
  if (cleanAcct && cleanAcct !== 'default' && !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(cleanAcct)) {
    throw new Error('非法的账号 ID');
  }
  if (!entries || typeof entries !== 'object') {
    throw new Error('无效的环境变量配置');
  }
  const storageKey = cliEnvStorageKey(cleanName, cleanAcct);
  const all = readAllCliEnv(dataDir);
  const cur = { ...(all[storageKey] && typeof all[storageKey] === 'object' ? all[storageKey] : {}) };
  for (const [rawKey, rawVal] of Object.entries(entries)) {
    const key = String(rawKey ?? '').trim().toUpperCase();
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`环境变量名格式不正确：${rawKey}（应为大写字母/数字/下划线）`);
    }
    const val = String(rawVal ?? '').trim();
    if (!val) delete cur[key];
    else cur[key] = val;
  }
  if (Object.keys(cur).length === 0) delete all[storageKey];
  else all[storageKey] = cur;

  const f = cliEnvFilePath(dataDir);
  writeJsonAtomic(f, all);
  try { fs.chmodSync(f, 0o600); } catch { /* ignore on Windows */ }
  return { accountId: cleanAcct || 'default', configuredKeys: Object.keys(cur).sort() };
}

function hasNonEmptyFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function fileMtimeMs(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0 ? Math.round(st.mtimeMs) : null;
  } catch {
    return null;
  }
}

function jsonHasMarker(filePath, predicate) {
  if (!hasNonEmptyFile(filePath)) return false;
  const parsed = readJsonSafe(filePath, null);
  if (!parsed || typeof parsed !== 'object') return false;
  try { return Boolean(predicate(parsed)); } catch { return false; }
}

function latestAuthMtimeInDir(dirPath, nameRe = /(auth|token|cred|session|login|\.key$)/i) {
  let latest = null;
  try {
    if (!fs.existsSync(dirPath)) return null;
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (/\.(lock|log|tmp)$/i.test(ent.name)) continue;
      if (!nameRe.test(ent.name)) continue;
      const mt = fileMtimeMs(path.join(dirPath, ent.name));
      if (mt !== null && (latest === null || mt > latest)) latest = mt;
    }
  } catch { /* ignore */ }
  return latest;
}

function readSafeAccountLabel(cliName, filePath) {
  const parsed = readJsonSafe(filePath, null);
  if (!parsed || typeof parsed !== 'object') return '';
  if (cliName === 'workbuddy') {
    const nick = parsed.account?.nickname || parsed.account?.name || '';
    return typeof nick === 'string' ? nick.trim().slice(0, 64) : '';
  }
  if (cliName === 'copilot') {
    const u = parsed.last_logged_in_user;
    const lbl = typeof u === 'string' ? u : (u?.login || u?.username || '');
    return typeof lbl === 'string' ? lbl.trim().slice(0, 64) : '';
  }
  return '';
}

// Pure read-only probe for an already-logged-in local CLI session or key.
// NEVER returns raw secrets/tokens — only { detected, source, label, mtimeMs, accountLabel }.
export function detectLocalCliAuth(cliName, { homeDir = os.homedir(), env = process.env, extraEnv = {} } = {}) {
  const cleanName = String(cliName ?? '').trim().toLowerCase();
  const knownKeys = loginOf(cleanName)?.envKeys ?? [];
  const knownKeySet = new Set(knownKeys.map(k => k.toUpperCase()));
  if (extraEnv && typeof extraEnv === 'object') {
    const hasAuthKey = Object.entries(extraEnv).some(([k, v]) => {
      if (typeof v !== 'string' || v.trim().length === 0) return false;
      const upper = k.trim().toUpperCase();
      return knownKeySet.has(upper) || /(?:API_KEY|TOKEN|SECRET|AUTH_KEY|_KEY)$/i.test(upper);
    });
    if (hasAuthKey) {
      return { detected: true, source: 'saved-key', label: '已经填过密钥', mtimeMs: null, accountLabel: '' };
    }
  }

  const p = (...segs) => path.join(homeDir, ...segs);
  const foundFile = (filePath, { mtimeMs = fileMtimeMs(filePath), accountLabel = '' } = {}) => ({
    detected: true,
    source: 'local-session',
    label: `这台电脑上已经登录过${accountLabel ? `（${accountLabel}）` : ''}`,
    mtimeMs,
    accountLabel,
  });

  const hasNonEmptyKeys = obj => {
    if (!obj || typeof obj !== 'object') return false;
    return Object.entries(obj).some(([k, v]) => /(auth|token|key|oauth|cookie|session|access)/i.test(k) && Boolean(v));
  };

  if (cleanName === 'codex') {
    if (hasNonEmptyFile(p('.codex', 'auth.json'))) return foundFile(p('.codex', 'auth.json'));
  } else if (cleanName === 'claude') {
    for (const f of [p('.claude', '.credentials.json'), p('.claude.json'), p('.config', 'claude', 'credentials.json')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
  } else if (cleanName === 'gemini') {
    for (const f of [p('.gemini', 'oauth_creds.json'), p('.gemini', 'google_accounts.json')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
  } else if (cleanName === 'copilot') {
    const cfg = p('.copilot', 'config.json');
    if (jsonHasMarker(cfg, d => Boolean(d.last_logged_in_user) || (Array.isArray(d.logged_in_users) && d.logged_in_users.length > 0))) {
      return foundFile(cfg, { accountLabel: readSafeAccountLabel('copilot', cfg) });
    }
    for (const f of [p('.config', 'github-copilot', 'hosts.json'), p('.config', 'github-copilot', 'apps.json'), p('.copilot', 'session-store.db')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
  } else if (cleanName === 'doubao') {
    const roots = new Set([p('.local', 'share', 'doubao_cli')]);
    // Use the supplied account's profile when probing an alternate home.
    for (const base of [env.APPDATA, env.LOCALAPPDATA, p('AppData', 'Roaming'), p('AppData', 'Local')]) {
      if (!base || !path.isAbsolute(base)) continue;
      if (env === process.env && homeDir !== os.homedir() && !base.startsWith(homeDir + path.sep)) continue;
      for (const folder of ['doubao_cli', 'doubao-cli', 'doubao']) roots.add(path.join(base, folder));
    }
    for (const root of roots) {
      for (const leaf of ['account', 'generation']) {
        const file = path.join(root, 'doubao-cli-pc-login', leaf);
        if (hasNonEmptyFile(file)) return foundFile(file);
      }
      const keys = path.join(root, 'keys');
      const keysMt = latestAuthMtimeInDir(keys, /\.key$/i);
      if (keysMt !== null) return foundFile(keys, { mtimeMs: keysMt });
    }
    for (const dir of [p('.config', 'doubao'), p('.doubao'), ...roots]) {
      const mt = latestAuthMtimeInDir(dir);
      if (mt !== null) return foundFile(dir, { mtimeMs: mt });
    }
  } else if (cleanName === 'cursor') {
    for (const f of [p('.cursor', 'cli-config.json'), p('.cursor', 'auth.json'), p('.config', 'cursor', 'auth.json')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
  } else if (cleanName === 'grok') {
    if (hasNonEmptyFile(p('.grok', 'auth.json'))) return foundFile(p('.grok', 'auth.json'));
  } else if (cleanName === 'workbuddy') {
    for (const f of [p('.workbuddy-cli', 'auth.json'), p('.workbuddy-cli', 'config.json')]) {
      if (hasNonEmptyFile(f)) {
        return foundFile(f, { accountLabel: readSafeAccountLabel('workbuddy', f) });
      }
    }
  } else if (cleanName === 'codebuddy') {
    for (const f of [p('.codebuddy', 'auth.json'), p('.codebuddy', 'config.json')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
  } else if (cleanName === 'qwen') {
    if (hasNonEmptyFile(p('.qwen', 'oauth_creds.json'))) return foundFile(p('.qwen', 'oauth_creds.json'));
  } else if (cleanName === 'kimi') {
    if (hasNonEmptyFile(p('.kimi', 'credentials.json'))) return foundFile(p('.kimi', 'credentials.json'));
    if (jsonHasMarker(p('.kimi', 'kimi.json'), hasNonEmptyKeys)) return foundFile(p('.kimi', 'kimi.json'));
  } else if (cleanName === 'agy') {
    for (const f of [p('.gemini', 'antigravity-cli', 'antigravity-oauth-token'), p('.gemini', 'antigravity-cli', 'jetski_state.pbtxt')]) {
      if (hasNonEmptyFile(f)) return foundFile(f);
    }
    for (const dir of [p('.gemini', 'antigravity'), p('.config', 'agy')]) {
      const mt = latestAuthMtimeInDir(dir);
      if (mt !== null) return foundFile(dir, { mtimeMs: mt });
    }
  }

  for (const key of knownKeys) {
    if (env && typeof env[key] === 'string' && env[key].trim().length > 0) {
      return { detected: true, source: 'env-key', label: `已复用环境变量 ${key}`, mtimeMs: null, accountLabel: '' };
    }
  }

  return { detected: false, source: null, label: '', mtimeMs: null, accountLabel: '' };
}

export function getCliLoginMeta(cliName, adapter = null) {
  const known = adapter?.protocol === 'webhook' ? GROK_BOT_LOGIN : loginOf(cliName);
  if (known) {
    return {
      loginArgs: known.loginArgs,
      loginCommand: known.loginCommand,
      envKeys: known.envKeys,
      loginMode: known.loginMode ?? (Array.isArray(known.loginArgs) ? 'url' : 'key'),
    };
  }
  const cmdHint = adapter?.loginCommand ?? '';
  return {
    loginArgs: ['login'],
    loginCommand: cmdHint || `${cliName} login`,
    envKeys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    loginMode: 'url',
  };
}

let activeProc = null;
let activeTimer = null;
let loginState = {
  state: 'idle',
  name: null,
  accountId: 'default',
  displayName: null,
  urls: [],
  userCode: null,
  qrDataUrl: null,
  output: '',
  code: null,
  loginCommand: '',
};

function clearActive() {
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (activeProc) {
    try { activeProc.kill(); } catch { /* ignore */ }
    activeProc = null;
  }
}

function snapshot() {
  return {
    state: loginState.state,
    name: loginState.name,
    accountId: loginState.accountId || 'default',
    displayName: loginState.displayName,
    urls: [...loginState.urls],
    userCode: loginState.userCode,
    qrDataUrl: loginState.qrDataUrl,
    output: loginState.output,
    code: loginState.code,
    loginCommand: loginState.loginCommand,
    needsCallback: loginState.state === 'running' && Boolean(loginCallback(loginState.urls)),
    needsInput: loginState.state === 'running' && Boolean(activeProc?.stdin?.writable) && needsManualLoginInput(loginState.output),
  };
}

export function needsManualLoginInput(output = '') {
  return MANUAL_CODE_RE.test(String(output ?? ''));
}

export function submitCliLoginInput(raw) {
  if (loginState.state !== 'running' || !activeProc?.stdin?.writable) {
    throw new Error('现在没有在等输入授权码的登录，重新点“开始登录”');
  }
  const text = String(raw ?? '').trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!text) throw new Error('先粘贴授权码或回调网址');
  activeProc.stdin.write(`${text}\n`);
  return { ok: true };
}

export function getCliLoginStatus() {
  return snapshot();
}

// Some logins send the browser back to a port on the computer that is logging in.
export function loginCallback(urls = []) {
  for (const u of urls) {
    try {
      const back = new URL(new URL(u).searchParams.get('redirect_uri'));
      if (back.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(back.hostname) && back.port) return back;
    } catch { /* no such address in it */ }
  }
  return null;
}

// Hands over the address the browser ended up on when it runs on another computer.
export async function finishCliLogin(address, { fetchImpl = fetch } = {}) {
  const want = loginState.state === 'running' ? loginCallback(loginState.urls) : null;
  if (!want) {
    if (loginState.state === 'running' && activeProc?.stdin?.writable && needsManualLoginInput(loginState.output)) {
      return submitCliLoginInput(address);
    }
    throw new Error('现在没有在等这个地址的登录，重新点“开始登录”');
  }
  let got;
  try { got = new URL(String(address ?? '').trim()); } catch { throw new Error('这不是一个完整的网址，把地址栏里的整个复制过来'); }
  if (got.origin !== want.origin || got.pathname !== want.pathname || !got.search) {
    throw new Error(`要的是 ${want.origin}${want.pathname} 开头的那个地址`);
  }
  // Only ever reaches the port the login itself is waiting on.
  const res = await fetchImpl(`${want.origin}${want.pathname}${got.search}`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
    .catch(() => { throw new Error('没交过去，重新点“开始登录”再来一次'); });
  if (res.status >= 400) throw new Error('它没收下这次授权，重新点“开始登录”再来一次');
  return { ok: true };
}

export function cancelCliLogin() {
  clearActive();
  loginState = {
    state: 'idle',
    name: null,
    accountId: 'default',
    displayName: null,
    urls: [],
    userCode: null,
    qrDataUrl: null,
    output: '',
    code: null,
    loginCommand: '',
  };
  return { ok: true, ...snapshot() };
}

export function startCliLogin({ name, displayName, bin, loginArgs, loginCommand = '', accountId = 'default', cliHome = null, env = {}, onSuccess = null }) {
  if (!bin) throw new Error(`${displayName || name} 尚未安装`);
  if (!Array.isArray(loginArgs)) {
    throw new Error(`${displayName || name} 不支持网页授权登录，请使用 API Key 配置`);
  }
  const effectiveAcct = String(accountId ?? 'default').trim() || 'default';
  clearActive();
  loginState = {
    state: 'running',
    name,
    accountId: effectiveAcct,
    displayName: displayName || name,
    urls: [],
    userCode: null,
    qrDataUrl: null,
    output: '',
    code: null,
    loginCommand: loginCommand || `${path.basename(bin)} ${loginArgs.join(' ')}`.trim(),
  };

  return new Promise(resolve => {
    let settled = false;
    const finishInit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(initTimer);
      resolve({ ok: true, ...snapshot() });
    };

    const childEnv = { ...process.env, ...env, BROWSER: 'true', GH_BROWSER: 'true', NO_OPEN_BROWSER: '1', NO_COLOR: '1' };
    if (cliHome) {
      const dirs = [
        cliHome,
        path.join(cliHome, '.config'),
        path.join(cliHome, '.local', 'share'),
        path.join(cliHome, '.cache'),
      ];
      if (process.platform === 'win32') {
        dirs.push(path.join(cliHome, 'AppData', 'Roaming'), path.join(cliHome, 'AppData', 'Local'));
      }
      for (const d of dirs) {
        try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
      }
      childEnv.HOME = cliHome;
      childEnv.XDG_CONFIG_HOME = path.join(cliHome, '.config');
      childEnv.XDG_DATA_HOME = path.join(cliHome, '.local', 'share');
      childEnv.XDG_CACHE_HOME = path.join(cliHome, '.cache');
      if (process.platform === 'win32') {
        childEnv.USERPROFILE = cliHome;
        childEnv.APPDATA = path.join(cliHome, 'AppData', 'Roaming');
        childEnv.LOCALAPPDATA = path.join(cliHome, 'AppData', 'Local');
      }
    }

    const child = spawn(...realProgram(bin, loginArgs), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });
    activeProc = child;

    const initTimer = setTimeout(finishInit, 3000);
    activeTimer = setTimeout(() => {
      clearActive();
      if (loginState.state === 'running') {
        loginState.state = 'error';
        loginState.output = (loginState.output + '\n登录超时（5 分钟），请重试或改用终端命令登录').slice(-4000);
      }
    }, 5 * 60_000);
    activeTimer.unref?.();

    const onChunk = chunk => {
      const clean = chunk.toString('utf8').replace(ANSI_RE, '');
      loginState.output = (loginState.output + clean).slice(-4000);
      const urls = loginState.output.match(URL_RE) ?? [];
      for (const u of urls) {
        const trimmed = u.replace(/[.,;]+$/, '');
        if (!loginState.urls.includes(trimmed)) loginState.urls.push(trimmed);
      }
      if (!loginState.userCode) {
        const m = loginState.output.match(CODE_RE);
        if (m) loginState.userCode = m[1];
      }
      if (!loginState.qrDataUrl) {
        const qr = tryReadQrPngDataUrl(loginState.output);
        if (qr) loginState.qrDataUrl = qr;
      }
      if (loginState.urls.length > 0 || loginState.userCode || loginState.qrDataUrl) {
        finishInit();
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('error', err => {
      if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
      activeProc = null;
      loginState.state = 'error';
      loginState.output = (loginState.output + `\n启动失败：${err.message}`).slice(-4000);
      finishInit();
    });

    child.on('close', code => {
      if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
      activeProc = null;
      loginState.code = code;
      if (loginState.state === 'running') {
        loginState.state = code === 0 ? 'success' : 'error';
        if (code === 0) {
          try { onSuccess?.(); } catch { /* ignore */ }
        }
      }
      finishInit();
    });
  });
}
