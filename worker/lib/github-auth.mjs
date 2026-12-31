// Cross-platform GitHub authentication & repository discovery helper.
// Supports both `gh` CLI (browser device code flow) and direct Personal Access Token login
// (useful on machines like Windows without `gh` installed).
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBinary } from './platform.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const DEFAULT_DATA_DIR = () => path.join(os.homedir(), '.agent-fleet-data');

export function tokenFilePath(dataDir = DEFAULT_DATA_DIR()) {
  return path.join(dataDir, '.github-token');
}

export function hasGhCli() {
  return Boolean(findBinary(['gh']));
}

function readSavedToken(dataDir) {
  const f = tokenFilePath(dataDir);
  if (!fs.existsSync(f)) return null;
  const data = readJsonSafe(f, null);
  if (!data || !data.token) return null;
  return { token: String(data.token), username: String(data.username ?? '') };
}

const GH_CACHE_TTL_MS = 5 * 60_000;
let ghLoginCache = { checkedAt: 0, result: null };
let gitCredCache = { checkedAt: 0, result: null };
let localTokenCache = { checkedAt: 0, key: '', result: null };

function invalidateGhCache() {
  ghLoginCache = { checkedAt: 0, result: null };
  gitCredCache = { checkedAt: 0, result: null };
  localTokenCache = { checkedAt: 0, key: '', result: null };
}

export const GITHUB_METHOD_LABELS = {
  gh: '本机 gh 命令行登录',
  token: 'Soloyard 已保存的 Token',
  env: '环境变量 GH_TOKEN / GITHUB_TOKEN',
  'gh-hosts': 'gh 配置文件 hosts.yml',
  'git-credential': '本机 Git 凭据管理器',
};

// Token exported to the service process environment (e.g. systemd Environment= or a login shell).
export function readEnvGithubToken(env = process.env) {
  const tok = String(env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  return tok || null;
}

export function ghHostsFileCandidates(env = process.env, homeDir = os.homedir()) {
  const out = [];
  if (env.GH_CONFIG_DIR) out.push(path.join(env.GH_CONFIG_DIR, 'hosts.yml'));
  if (env.XDG_CONFIG_HOME) out.push(path.join(env.XDG_CONFIG_HOME, 'gh', 'hosts.yml'));
  out.push(path.join(homeDir, '.config', 'gh', 'hosts.yml'));
  if (process.platform === 'win32' && env.APPDATA) out.push(path.join(env.APPDATA, 'GitHub CLI', 'hosts.yml'));
  return [...new Set(out)];
}

// Parses the plaintext `oauth_token` that gh writes to hosts.yml when no OS keyring is available.
// Works even when the `gh` binary itself is missing from the service PATH.
export function parseGhHostsToken(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const block = raw.match(/^github\.com:[ \t]*\n((?:[ \t]+.*(?:\n|$))*)/m);
  if (!block) return null;
  const tok = block[1].match(/^[ \t]+oauth_token:[ \t]*["']?([^\s"']+)/m);
  if (!tok) return null;
  const user = block[1].match(/^[ \t]+user:[ \t]*["']?([^\s"']+)/m);
  return { token: tok[1], username: user ? user[1] : '' };
}

export function readGhHostsToken(env = process.env, homeDir = os.homedir()) {
  for (const f of ghHostsFileCandidates(env, homeDir)) {
    try {
      if (!fs.existsSync(f)) continue;
      const parsed = parseGhHostsToken(fs.readFileSync(f, 'utf8'));
      if (parsed?.token) return parsed;
    } catch { /* unreadable */ }
  }
  return null;
}

async function fetchGithubLogin(token, timeoutMs = 6000) {
  try {
    const res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agent-fleet',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const user = await res.json();
    return String(user?.login ?? '').trim() || null;
  } catch {
    return null;
  }
}

// Looks for an already-logged-in GitHub identity from other local software (env / gh hosts.yml)
// so users never have to log in twice. Validated against the GitHub API and cached.
async function detectLocalTokenLogin({ force = false } = {}) {
  const envTok = readEnvGithubToken();
  const hosts = readGhHostsToken();
  const key = `${envTok ? envTok.slice(-6) : ''}|${hosts?.token ? hosts.token.slice(-6) : ''}`;
  const now = Date.now();
  if (!force && localTokenCache.checkedAt && localTokenCache.key === key && now - localTokenCache.checkedAt < GH_CACHE_TTL_MS) {
    return localTokenCache.result;
  }
  let result = null;
  if (envTok) {
    const login = await fetchGithubLogin(envTok);
    if (login) result = { loggedIn: true, method: 'env', username: login };
  }
  if (!result && hosts?.token) {
    const login = await fetchGithubLogin(hosts.token);
    if (login) result = { loggedIn: true, method: 'gh-hosts', username: login };
  }
  localTokenCache = { checkedAt: now, key, result };
  return result;
}

export function readGitCredentialsFile(homeDir = os.homedir()) {
  const f = path.join(homeDir, '.git-credentials');
  try {
    if (!fs.existsSync(f)) return null;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      let parsed;
      try { parsed = new URL(line); } catch { continue; }
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') continue;
      if (!parsed.password) continue;
      return {
        username: parsed.username ? decodeURIComponent(parsed.username) : '',
        password: decodeURIComponent(parsed.password),
      };
    }
  } catch { /* unreadable */ }
  return null;
}

function readGitCredentialRaw() {
  if (waitingForUnlock) return readGitCredentialsFile();
  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' },
    });
    const map = {};
    for (const line of String(out ?? '').split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    if (map.password) {
      return { username: map.username ?? '', password: map.password };
    }
  } catch { /* no credential stored */ }
  return readGitCredentialsFile();
}

async function detectGitCredentialLogin({ force = false } = {}) {
  const now = Date.now();
  if (!force && gitCredCache.checkedAt && now - gitCredCache.checkedAt < GH_CACHE_TTL_MS) {
    return gitCredCache.result;
  }
  const cred = readGitCredentialRaw();
  if (!cred?.password) {
    gitCredCache = { checkedAt: now, result: null };
    return null;
  }
  let result = null;
  try {
    const res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${cred.password}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agent-fleet',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const user = await res.json();
      const username = String(user?.login ?? '').trim();
      if (username) {
        result = { loggedIn: true, method: 'git-credential', username };
      }
    }
  } catch { /* unreachable or expired */ }
  gitCredCache = { checkedAt: now, result };
  return result;
}

function tokenToGitEnv(token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export function buildSavedTokenGitEnv(dataDir = DEFAULT_DATA_DIR()) {
  const saved = readSavedToken(dataDir);
  if (!saved?.token) return {};
  return tokenToGitEnv(saved.token);
}

// Git auth for clone/fetch/push: prefers the Soloyard saved token, then reuses a token that
// other local software already holds (GH_TOKEN env, gh hosts.yml). Otherwise falls back to the
// system git credential helper (returns {}).
export function buildGitAuthEnv(dataDir = DEFAULT_DATA_DIR(), { env = process.env, homeDir = os.homedir() } = {}) {
  const saved = readSavedToken(dataDir);
  if (saved?.token) return tokenToGitEnv(saved.token);
  const envTok = readEnvGithubToken(env);
  if (envTok) return tokenToGitEnv(envTok);
  const hosts = readGhHostsToken(env, homeDir);
  if (hosts?.token) return tokenToGitEnv(hosts.token);
  const credFile = readGitCredentialsFile(homeDir);
  if (credFile?.password) return tokenToGitEnv(credFile.password);
  return {};
}

// `gh` can keep the sign-in in the computer's keyring. While nobody is signed in to the desktop the keyring is locked,
// `gh` waits for somebody to open it, and Git hangs with it, which looks like a dead network.
// Every request left unanswered stays open in the keyring. A day of asking again and again filled it up, and then
// nobody could sign in to the desktop any more. So one request waits, and until it is answered nothing else asks.
let waitingForUnlock = null;
export const ghIsLocked = () => Boolean(waitingForUnlock);

export function ghLoginLocked({ gh = findBinary(['gh']), timeoutMs = 6000, onUnlock = null } = {}) {
  if (waitingForUnlock) return Promise.resolve(true);
  if (!gh) return Promise.resolve(false);
  return new Promise(resolve => {
    const stop = () => child.kill();
    const child = execFile(gh, ['auth', 'token'], { windowsHide: true }, err => {
      clearTimeout(timer);
      process.removeListener('exit', stop);
      resolve(false);
      if (waitingForUnlock !== child) return;
      waitingForUnlock = null;
      invalidateGhCache();
      onUnlock?.(!err);
    });
    process.once('exit', stop);
    const timer = setTimeout(() => {
      waitingForUnlock = child;
      for (const x of [child, child.stdout, child.stderr]) x?.unref?.();
      resolve(true);
    }, timeoutMs);
  });
}

// Whether Git on this computer can only get its GitHub sign-in from `gh` or another program that keeps it.
export const gitAsksForLogin = (project, url, authEnv = buildGitAuthEnv()) =>
  !project?.sshKeyPath && /^https:\/\/([^/@]*@)?github\.com\//i.test(url) && !Object.keys(authEnv).length;

export async function resolveActiveGithubToken({ dataDir = DEFAULT_DATA_DIR() } = {}) {
  const gh = waitingForUnlock ? null : findBinary(['gh']);
  if (gh) {
    try {
      const tok = execFileSync(gh, ['auth', 'token'], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (tok) return { token: tok, source: 'gh' };
    } catch { /* fall through */ }
  }
  const saved = readSavedToken(dataDir);
  if (saved?.token) return { token: saved.token, source: 'token' };
  const envTok = readEnvGithubToken();
  if (envTok) return { token: envTok, source: 'env' };
  const hosts = readGhHostsToken();
  if (hosts?.token) return { token: hosts.token, source: 'gh-hosts' };
  const cred = readGitCredentialRaw();
  if (cred?.password) return { token: cred.password, source: 'git-credential' };
  return null;
}

function detectGhLogin({ force = false } = {}) {
  const now = Date.now();
  if (!force && ghLoginCache.checkedAt && now - ghLoginCache.checkedAt < GH_CACHE_TTL_MS) {
    return ghLoginCache.result;
  }
  if (waitingForUnlock) return ghLoginCache.result;
  const gh = findBinary(['gh']);
  if (!gh) {
    ghLoginCache = { checkedAt: now, result: null };
    return null;
  }
  let result = null;
  // Prefer local `gh auth status` (fast, avoids hitting network on every UI refresh).
  try {
    const out = execFileSync(gh, ['auth', 'status'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const m = out.match(/Logged in to github\.com account\s+([^\s(]+)/i) || out.match(/account\s+([^\s(]+)/i);
    if (m) result = { loggedIn: true, method: 'gh', username: m[1] };
  } catch (err) {
    const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}`;
    const m = combined.match(/Logged in to github\.com account\s+([^\s(]+)/i);
    if (m) result = { loggedIn: true, method: 'gh', username: m[1] };
  }
  if (!result) {
    try {
      const login = execFileSync(gh, ['api', 'user', '--jq', '.login'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (login) result = { loggedIn: true, method: 'gh', username: login };
    } catch { /* not logged in */ }
  }
  ghLoginCache = { checkedAt: now, result };
  return result;
}

let activeLoginProc = null;
let activeLoginTimer = null;
let activeLoginState = {
  state: 'idle',
  userCode: null,
  verificationUri: null,
  error: null,
  username: null,
};

function clearActiveLoginProc() {
  if (activeLoginTimer) {
    clearTimeout(activeLoginTimer);
    activeLoginTimer = null;
  }
  if (activeLoginProc) {
    try { activeLoginProc.kill(); } catch { /* ignore */ }
    activeLoginProc = null;
  }
}

export async function getGithubStatus({ dataDir = DEFAULT_DATA_DIR(), force = false } = {}) {
  const ghInstalled = hasGhCli();
  // Reuse order: local gh login → Soloyard saved token → GH_TOKEN env / gh hosts.yml → git credential helper.
  const ghLogin = ghInstalled ? detectGhLogin({ force }) : null;
  const saved = !ghLogin ? readSavedToken(dataDir) : null;
  const localTok = !ghLogin && !saved ? await detectLocalTokenLogin({ force }) : null;
  const gitCred = !ghLogin && !saved && !localTok ? await detectGitCredentialLogin({ force }) : null;
  const hit = ghLogin || (saved?.token ? { method: 'token', username: saved.username } : null) || localTok || gitCred;
  const method = hit?.method ?? null;
  const loggedIn = Boolean(hit);
  return {
    ghInstalled,
    loggedIn,
    method,
    methodLabel: method ? GITHUB_METHOD_LABELS[method] ?? method : null,
    reusedLocal: Boolean(method && method !== 'token'),
    username: hit?.username || null,
    activeLogin: {
      state: activeLoginState.state,
      userCode: activeLoginState.userCode,
      verificationUri: activeLoginState.verificationUri,
      error: activeLoginState.error,
    },
  };
}

// `billing` keeps the login there is and only adds the permission to read the monthly usage.
export function startGhDeviceLogin({ billing = false, env = {} } = {}) {
  const gh = findBinary(['gh']);
  if (!gh) {
    throw new Error('本机未安装 gh 命令行，请直接使用下方 Token 方式登录 GitHub');
  }
  clearActiveLoginProc();
  activeLoginState = {
    state: 'pending',
    userCode: null,
    verificationUri: 'https://github.com/login/device',
    error: null,
    username: null,
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let combined = '';
    let sentEnter = false;

    const child = spawn(
      gh,
      billing
        ? ['auth', 'refresh', '--hostname', 'github.com', '--scopes', 'user']
        : ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--scopes', 'repo,workflow'],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...env, GH_BROWSER: 'true', BROWSER: 'true' },
      }
    );
    activeLoginProc = child;

    const initTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        clearActiveLoginProc();
        activeLoginState = { state: 'error', userCode: null, verificationUri: null, error: '获取授权码超时，请重试或改用 Token 登录', username: null };
        reject(new Error(activeLoginState.error));
      }
    }, 10_000);

    activeLoginTimer = setTimeout(() => {
      clearActiveLoginProc();
      if (activeLoginState.state === 'pending') {
        activeLoginState = { ...activeLoginState, state: 'error', error: '授权等待超时（10 分钟），请重新点击获取授权码' };
      }
    }, 10 * 60_000);
    activeLoginTimer.unref?.();

    const onChunk = chunk => {
      combined += chunk.toString('utf8');
      if (!activeLoginState.userCode) {
        const m = combined.match(/([A-Z0-9]{4}-[A-Z0-9]{4})/);
        if (m) {
          activeLoginState.userCode = m[1];
          if (!sentEnter) {
            sentEnter = true;
            try { child.stdin.write('\n'); } catch { /* ignore */ }
          }
          if (!settled) {
            settled = true;
            clearTimeout(initTimer);
            resolve({
              ok: true,
              state: 'pending',
              userCode: m[1],
              verificationUri: 'https://github.com/login/device',
            });
          }
        }
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('error', err => {
      clearTimeout(initTimer);
      clearActiveLoginProc();
      activeLoginState = { state: 'error', userCode: null, verificationUri: null, error: err.message, username: null };
      if (!settled) {
        settled = true;
        reject(new Error(`启动 gh 登录失败：${err.message}`));
      }
    });

    child.on('close', code => {
      clearTimeout(initTimer);
      if (activeLoginTimer) {
        clearTimeout(activeLoginTimer);
        activeLoginTimer = null;
      }
      activeLoginProc = null;
      if (code === 0) {
        try {
          execFileSync(gh, ['auth', 'setup-git'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
        } catch { /* best-effort */ }
        invalidateGhCache();
        const detected = detectGhLogin({ force: true });
        activeLoginState = {
          state: 'success',
          userCode: activeLoginState.userCode,
          verificationUri: null,
          error: null,
          username: detected?.username ?? null,
        };
      } else if (activeLoginState.state === 'pending') {
        const msg = combined.trim().split('\n').slice(-2).join(' ').slice(0, 200) || `gh 登录已退出 (${code})`;
        activeLoginState = { ...activeLoginState, state: 'error', error: msg };
        if (!settled) {
          settled = true;
          reject(new Error(msg));
        }
      }
    });
  });
}

export async function loginWithToken(rawToken, { dataDir = DEFAULT_DATA_DIR() } = {}) {
  const token = String(rawToken ?? '').trim();
  if (!token) throw new Error('请填写 GitHub Personal Access Token');
  let res;
  try {
    res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agent-fleet',
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new Error(`连接 GitHub 失败：${err?.message ?? '网络错误'}`);
  }
  if (res.status === 401) throw new Error('Token 无效或已过期，请检查后重试');
  if (!res.ok) throw new Error(`GitHub 验证失败（HTTP ${res.status}）`);
  const user = await res.json();
  const username = String(user?.login ?? '').trim();
  if (!username) throw new Error('未能获取 GitHub 用户名');

  const f = tokenFilePath(dataDir);
  writeJsonAtomic(f, { username, token, savedAt: new Date().toISOString() });
  try { fs.chmodSync(f, 0o600); } catch { /* ignore on Windows */ }

  // Register credential for git clone/fetch/push on private repos (best-effort)
  try {
    execFileSync('git', ['credential', 'approve'], {
      input: `protocol=https\nhost=github.com\nusername=${username}\npassword=${token}\n\n`,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
  } catch { /* best-effort */ }

  invalidateGhCache();
  activeLoginState = { state: 'success', userCode: null, verificationUri: null, error: null, username };
  return { ok: true, loggedIn: true, method: 'token', username };
}

export function logoutGithub({ dataDir = DEFAULT_DATA_DIR() } = {}) {
  invalidateGhCache();
  clearActiveLoginProc();
  activeLoginState = { state: 'idle', userCode: null, verificationUri: null, error: null, username: null };
  const f = tokenFilePath(dataDir);
  if (fs.existsSync(f)) {
    const saved = readJsonSafe(f, null);
    if (saved?.token) {
      try {
        execFileSync('git', ['credential', 'reject'], {
          input: `protocol=https\nhost=github.com\n${saved.username ? `username=${saved.username}\n` : ''}\n`,
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: 5000,
          windowsHide: true,
        });
      } catch { /* best-effort */ }
    }
    fs.rmSync(f, { force: true });
  }
  return { ok: true };
}

export async function listGithubRepos({ dataDir = DEFAULT_DATA_DIR() } = {}) {
  const gh = findBinary(['gh']);
  if (gh) {
    try {
      const out = execFileSync(
        gh,
        ['repo', 'list', '--limit', '100', '--json', 'nameWithOwner,isPrivate,defaultBranchRef,updatedAt'],
        { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const raw = JSON.parse(out);
      if (Array.isArray(raw)) {
        return {
          available: true,
          method: 'gh',
          repos: raw.map(r => ({
            nameWithOwner: r.nameWithOwner,
            isPrivate: Boolean(r.isPrivate),
            defaultBranch: r.defaultBranchRef?.name ?? 'main',
            updatedAt: r.updatedAt ?? null,
          })),
        };
      }
    } catch { /* fallback to token */ }
  }

  const resolved = await resolveActiveGithubToken({ dataDir });
  const apiToken = resolved?.token || '';
  const apiMethod = resolved?.source || 'token';
  if (apiToken) {
    try {
      const res = await fetch(
        'https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member',
        {
          headers: {
            Authorization: `Bearer ${apiToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'agent-fleet',
          },
          signal: AbortSignal.timeout(12_000),
        }
      );
      if (res.ok) {
        const raw = await res.json();
        return {
          available: true,
          method: apiMethod,
          repos: Array.isArray(raw)
            ? raw.map(r => ({
                nameWithOwner: r.full_name,
                isPrivate: Boolean(r.private),
                defaultBranch: r.default_branch ?? 'main',
                updatedAt: r.updated_at ?? null,
              }))
            : [],
        };
      }
    } catch { /* unavailable */ }
  }

  return { available: false, repos: [] };
}

// A new, private project with a first file in it, so that it can be cloned at once.
export async function createGithubRepo(name, { dataDir = DEFAULT_DATA_DIR(), fetchFn = fetch, findToken = resolveActiveGithubToken } = {}) {
  const clean = String(name ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(clean)) throw new Error('项目名只能用英文、数字和短横线，例如 my-shop；中文名在下面另外填');
  const { token } = await findToken({ dataDir }) ?? {};
  if (!token) throw new Error('先登录 GitHub');
  const res = await fetchFn('https://api.github.com/user/repos', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'agent-fleet', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: clean, private: true, auto_init: true }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { nameWithOwner: data.full_name, isPrivate: Boolean(data.private), defaultBranch: data.default_branch ?? 'main' };
  if (res.status === 422) throw new Error(`你的 GitHub 里已经有叫 ${clean} 的项目了，换个名字，或直接在上面选它`);
  if (res.status === 401 || res.status === 403) throw new Error('GitHub 的登录权限不够，到右上角 GitHub 里退出，再重新登录一次');
  throw new Error(`GitHub 没建成（${res.status}），过一会儿再试`);
}
