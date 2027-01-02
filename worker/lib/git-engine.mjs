// Git engine: multi-IP GitHub probing, loopback CONNECT relay (for git older than 2.37),
// three-tier persistent workspace management (preserving Unity Library/ and node_modules/),
// distributed Lease + Fencing Token (refs/claims/<task>), LFS pointer verification,
// and offline persistent push queue.
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseStoreUrl, storeGitEnv, storeName } from './code-link.mjs';
import { inUseText, programsIn } from './leftovers.mjs';
import { buildGitAuthEnv } from './github-auth.mjs';
import { SCHEMA_VERSION, formatUtcIso, readJsonSafe, writeJsonAtomic } from './state.mjs';

export const SPARE_GITHUB_IPS = [
  '20.27.177.113',
  '20.200.245.247',
  '20.207.73.82',
  '20.205.243.166',
  '140.82.112.3',
];

const OFFLINE_RE = /failed to connect|from proxy after CONNECT|CONNECT tunnel failed|too slow|没有响应|couldn't connect|could not (resolve|connect)|timed? ?out|connection (was )?reset|HTTP\/2 stream|recv (failure|error)|SSL_ERROR|SSL_connect|TLS connect|empty reply|closed abruptly|early EOF|unexpected eof|gnutls_handshake|SSL\/TLS connection failed|unexpected disconnect|RPC failed|error: 5\d\d/i;
const GIT_AUTH_ERR_RE = /could not read Username|Authentication failed|terminal prompts disabled|invalid username or password|\b401\b|\b403\b/i;

function isAuthError(err) {
  return GIT_AUTH_ERR_RE.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`);
}

function mergeGitConfigEnv(baseEnv = {}, extraCfg = {}) {
  const out = { ...baseEnv };
  const baseCount = Number(out.GIT_CONFIG_COUNT ?? 0) || 0;
  const extraCount = Number(extraCfg.GIT_CONFIG_COUNT ?? 0) || 0;
  for (const [k, v] of Object.entries(extraCfg)) {
    if (!/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) out[k] = v;
  }
  if (extraCount > 0) {
    let idx = baseCount;
    for (let i = 0; i < extraCount; i++) {
      if (extraCfg[`GIT_CONFIG_KEY_${i}`] !== undefined) {
        out[`GIT_CONFIG_KEY_${idx}`] = extraCfg[`GIT_CONFIG_KEY_${i}`];
        out[`GIT_CONFIG_VALUE_${idx}`] = extraCfg[`GIT_CONFIG_VALUE_${i}`] ?? '';
        idx += 1;
      }
    }
    out.GIT_CONFIG_COUNT = String(idx);
  }
  return out;
}

export function isOfflineError(err) {
  return OFFLINE_RE.test(`${err?.stderr ?? ''} ${err?.message ?? ''} ${err?.code ?? ''}`);
}

const gitEnv = env => {
  const base = { ...process.env };
  delete base.LC_ALL;
  return mergeGitConfigEnv({
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    LC_MESSAGES: 'C',
    LANGUAGE: 'en',
    ...env,
  }, storeGitEnv());
};

export function gitExec(cwd, args, { env = {}, input, timeoutMs = 120_000 } = {}) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1 << 26,
    windowsHide: true,
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: gitEnv(env),
  });
}

export function gitExecAsync(cwd, args, { env = {}, input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1 << 26,
      windowsHide: true,
      env: gitEnv(env),
    }, (err, stdout, stderr) => {
      if (err) {
        // A stalled connection ends with our own kill, which git reports as a bare failure.
        if (err.killed && !err.code) {
          err.code = 'ETIMEDOUT';
          err.message = `${err.message.trim()}（${Math.round(timeoutMs / 1000)} 秒没有响应）`;
        }
        err.stdout = err.stdout ?? stdout;
        err.stderr = err.stderr ?? stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

export function sshEnv(sshKeyPath) {
  if (!sshKeyPath) return {};
  const escaped = sshKeyPath.replace(/\\/g, '/');
  return { GIT_SSH_COMMAND: `ssh -i "${escaped}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new` };
}

export function probeGithubWaysAsync(ms = 6000, list = ['', ...SPARE_GITHUB_IPS]) {
  if (process.env.AGENT_FLEET_WAYS) return Promise.resolve(JSON.parse(process.env.AGENT_FLEET_WAYS));
  if (!Array.isArray(list) || list.length === 0) return Promise.resolve([]);
  return new Promise(resolve => {
    const ok = [];
    const reqs = [];
    let left = list.length;
    let settled = false;
    let earlyTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (earlyTimer) clearTimeout(earlyTimer);
      for (const req of reqs) {
        try { req.destroy(); } catch { /* ignore */ }
      }
      resolve(ok.includes('') ? ['', ...ok.filter(Boolean)] : ok);
    };
    const overallTimer = setTimeout(finish, ms);
    overallTimer.unref?.();
    for (const ip of list) {
      let over = false;
      const done = good => {
        if (over || settled) return;
        over = true;
        if (good) {
          ok.push(ip);
          if (ok.length === 1 && !earlyTimer) {
            earlyTimer = setTimeout(finish, 1000);
            earlyTimer.unref?.();
          }
        }
        if (!--left) finish();
      };
      try {
        const req = https.get({
          host: ip || 'github.com',
          servername: 'github.com',
          path: '/robots.txt',
          headers: { Host: 'github.com', 'User-Agent': 'agent-fleet' },
          agent: false,
        }, res => {
          res.resume();
          res.on('end', () => done(res.statusCode < 500));
          res.on('error', () => done(false));
        });
        req.on('error', () => done(false));
        reqs.push(req);
      } catch {
        done(false);
      }
    }
  });
}

let cachedGithubWay = { ip: null, expiresAt: 0 };

const relays = new Map(); // ip -> Promise<port>

// Loopback CONNECT relay to one GitHub address. It only passes bytes on: git still checks github.com's certificate.
// git itself waits minutes for an address that accepts the connection and then says nothing; here that ends after `quietMs`.
// With `others`, a tool that also talks to other sites can use it for everything; those go straight to where they asked.
export function githubRelayPort(ip, targetPort = 443, { others = false, quietMs = 30_000 } = {}) {
  const key = `${ip}:${targetPort}:${others}`;
  if (!relays.has(key)) {
    relays.set(key, new Promise((resolve, reject) => {
      const server = net.createServer(client => {
        let head = Buffer.alloc(0);
        client.on('error', () => client.destroy());
        const onData = chunk => {
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf('\r\n\r\n');
          if (end < 0) {
            if (head.length > 8192) client.destroy();
            return;
          }
          client.off('data', onData);
          client.pause();
          const host = /^CONNECT ([\w.-]+):443 /.exec(head.toString('latin1'))?.[1];
          if (!host || (host !== 'github.com' && !others)) {
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
          }
          let open = false;
          const upstream = net.connect({ host: host === 'github.com' ? ip : host, port: targetPort });
          upstream.setTimeout(8000, () => { if (!open) upstream.destroy(new Error('timeout')); });
          upstream.on('error', () => { if (!open) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); else client.destroy(); });
          upstream.once('connect', () => {
            open = true;
            upstream.setTimeout(others ? 0 : quietMs, () => { if (!others) upstream.destroy(); });
            client.write('HTTP/1.1 200 OK\r\n\r\n');
            if (head.length > end + 4) upstream.write(head.subarray(end + 4));
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on('close', () => { if (open) client.destroy(); });
          client.on('close', () => upstream.destroy());
        };
        client.on('data', onData);
      });
      server.on('error', err => { relays.delete(key); reject(err); });
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      server.unref();
    }));
  }
  return relays.get(key);
}

// For signing in with a tool that has no way around a dead github.com address: empty when it is reachable as it is.
export async function githubDetourEnv({ env = process.env, probe = probeGithubWaysAsync } = {}) {
  if (['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'].some(k => env[k])) return {};
  const [way] = await probe(3500);
  if (!way) return {};
  const url = `http://127.0.0.1:${await githubRelayPort(way, 443, { others: true })}`;
  return { HTTPS_PROXY: url, https_proxy: url, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' };
}

async function githubWayEnv(ip) {
  if (ip) {
    return {
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'http.proxy',
      GIT_CONFIG_VALUE_0: `http://127.0.0.1:${await githubRelayPort(ip)}`,
      GIT_CONFIG_KEY_1: 'http.version',
      GIT_CONFIG_VALUE_1: 'HTTP/1.1',
      GIT_CONFIG_KEY_2: 'http.lowSpeedLimit',
      GIT_CONFIG_VALUE_2: '1',
      GIT_CONFIG_KEY_3: 'http.lowSpeedTime',
      GIT_CONFIG_VALUE_3: '20',
    };
  }
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.lowSpeedLimit',
    GIT_CONFIG_VALUE_0: '1',
    GIT_CONFIG_KEY_1: 'http.lowSpeedTime',
    GIT_CONFIG_VALUE_1: '15',
  };
}

function getRemoteUrlSafe(repoDir, remote = 'origin') {
  try { return gitExec(repoDir, ['remote', 'get-url', remote]).trim(); } catch { return ''; }
}

async function runWithSavedTokenFallbackAsync(fn, wayEnv) {
  try {
    return await fn(wayEnv);
  } catch (err) {
    if (isAuthError(err)) {
      const authCfg = buildGitAuthEnv();
      if (authCfg.GIT_CONFIG_COUNT) {
        return await fn(mergeGitConfigEnv(wayEnv, authCfg));
      }
    }
    throw err;
  }
}

export async function runWithNetworkFallbackAsync(fn, remoteUrl = '') {
  const isGithubHttps = /^https:\/\/([^@/]*@)?github\.com\//.test(remoteUrl);
  if (!isGithubHttps) return await fn({});

  // git has no connect timeout, so check a route that has been idle before trusting it.
  if (cachedGithubWay.ip !== null && Date.now() - (cachedGithubWay.usedAt ?? 0) > 10_000) {
    const alive = await probeGithubWaysAsync(2500, [cachedGithubWay.ip]);
    if (alive.length === 0) cachedGithubWay = { ip: null, expiresAt: 0 };
  }
  if (cachedGithubWay.ip !== null && Date.now() < cachedGithubWay.expiresAt) {
    try {
      cachedGithubWay.usedAt = Date.now();
      return await runWithSavedTokenFallbackAsync(fn, await githubWayEnv(cachedGithubWay.ip));
    } catch (err) {
      if (!isOfflineError(err)) throw err;
      cachedGithubWay = { ip: null, expiresAt: 0 };
    }
  }

  const ways = await probeGithubWaysAsync(3500);
  const candidates = ways.length > 0 ? ways : ['', ...SPARE_GITHUB_IPS];
  let lastErr;
  for (const ip of candidates) {
    try {
      const res = await runWithSavedTokenFallbackAsync(fn, await githubWayEnv(ip));
      cachedGithubWay = { ip, expiresAt: Date.now() + 10 * 60_000, usedAt: Date.now() };
      return res;
    } catch (err) {
      if (!isOfflineError(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('GitHub network fallback failed');
}

const mirrorUrls = new Map(); // mirror -> where it gets its project from

export async function ensureMirror(mirrorsDir, repo, remoteUrl, { sshKeyPath = null } = {}) {
  const safeName = repo.replace(/[^a-zA-Z0-9._-]/g, '_') + '.git';
  const mirrorPath = path.join(mirrorsDir, safeName);
  const env = sshEnv(sshKeyPath);
  if (!fs.existsSync(path.join(mirrorPath, 'HEAD'))) {
    fs.mkdirSync(mirrorsDir, { recursive: true });
    await runWithNetworkFallbackAsync(extra => {
      fs.rmSync(mirrorPath, { recursive: true, force: true }); // what a broken-off clone left behind
      return gitExecAsync(mirrorsDir, ['clone', '--bare', remoteUrl, mirrorPath], { env: { ...env, ...extra }, timeoutMs: 10 * 60_000 });
    }, remoteUrl);
    mirrorUrls.set(mirrorPath, remoteUrl);
  } else if (mirrorUrls.get(mirrorPath) !== remoteUrl) {
    // The project has moved, to one of the person's own computers or back.
    const now = await gitExecAsync(mirrorPath, ['config', 'remote.origin.url']).then(t => t.trim(), () => '');
    if (now !== remoteUrl && (parseStoreUrl(now) || parseStoreUrl(remoteUrl))) await gitExecAsync(mirrorPath, ['remote', 'set-url', 'origin', remoteUrl]);
    mirrorUrls.set(mirrorPath, remoteUrl);
  }
  return mirrorPath;
}

// Git lets one folder at a time hold a branch. A role that tried a task keeps holding its branch afterwards, so whoever
// takes the task over could never start. Only the pointer is let go: the files in that folder stay exactly as they are.
async function letGoOfBranch(mirrorPath, branchName) {
  const list = await gitExecAsync(mirrorPath, ['worktree', 'list', '--porcelain']);
  for (const entry of list.split(/\r?\n\r?\n/)) {
    const lines = entry.split(/\r?\n/);
    if (!lines.includes(`branch refs/heads/${branchName}`)) continue;
    const dir = lines[0].replace(/^worktree /, '');
    if (!fs.existsSync(dir)) { await gitExecAsync(mirrorPath, ['worktree', 'prune']); continue; }
    if (!(await isValidGitWorktree(dir, mirrorPath))) continue;
    const head = (await gitExecAsync(dir, ['rev-parse', 'HEAD'])).trim();
    await gitExecAsync(dir, ['update-ref', '--no-deref', 'HEAD', head]);
  }
}

// A failed Git probe is not proof that a workspace is disposable.
// Rename atomically on the same filesystem. Never traverse or delete its contents.
export function preserveBrokenWorkspace(workspaceDir) {
  const recovery = fs.mkdtempSync(path.join(path.dirname(workspaceDir), '.recovery-'));
  const backup = path.join(recovery, path.basename(workspaceDir));
  try {
    fs.renameSync(workspaceDir, backup);
  } catch (err) {
    dropIfEmpty(recovery);
    throw err;
  }
  return backup;
}

// rmdir refuses a folder with anything in it, which is what keeps saved work safe.
const dropIfEmpty = dir => { try { fs.rmdirSync(dir); } catch { /* holds something */ } };

// Git for Windows may expand a short TEMP path (e.g. RUNNER~1) while Node
// retains the short spelling. Compare canonical paths, not their display form.
function sameLocation(left, right) {
  const a = fs.realpathSync.native(left);
  const b = fs.realpathSync.native(right);
  if (a === b) return true;
  if (process.platform !== 'win32') return false;
  const x = fs.statSync(left, { bigint: true });
  const y = fs.statSync(right, { bigint: true });
  return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
}

export async function isValidGitWorktree(workspaceDir, mirrorPath) {
  if (fs.lstatSync(workspaceDir, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const marker = path.join(workspaceDir, '.git');
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return false;
  try {
    const gitDir = (await gitExecAsync(workspaceDir, ['rev-parse', '--absolute-git-dir'])).trim();
    if (!sameLocation(path.dirname(gitDir), path.join(mirrorPath, 'worktrees'))) return false;
    const backLink = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim();
    return sameLocation(path.resolve(gitDir, backLink), marker);
  } catch {
    return false;
  }
}

// Reuse ignored caches, but never carry uncommitted files into a different task.
// Keep tracked edits with their index in a registered worktree. Otherwise move
// only untracked items and leave ignored caches in the original workspace.
async function preserveDirtyWork(workspaceDir, mirrorPath) {
  const tracked = await gitExecAsync(workspaceDir, ['status', '--porcelain', '-z', '--untracked-files=no']);
  const untracked = tracked ? [] : (await gitExecAsync(workspaceDir,
    ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
  if (!tracked && !untracked.length) return null;
  const recovery = fs.mkdtempSync(path.join(path.dirname(workspaceDir), '.recovery-'));
  const backup = path.join(recovery, path.basename(workspaceDir));
  try {
    if (tracked) {
      await gitExecAsync(mirrorPath, ['worktree', 'move', workspaceDir, backup]);
    } else {
      for (const file of untracked) {
        const dest = path.join(backup, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(path.join(workspaceDir, file), dest);
      }
    }
  } catch (err) {
    dropIfEmpty(recovery);
    throw err;
  }
  return backup;
}

// Switch the worktree to a new epoch branch without touching the index, tracked edits, or untracked files.
export async function switchWorktreeBranchLossless(mirrorPath, workspaceDir, branchName, expectedHead) {
  if (!(await isValidGitWorktree(workspaceDir, mirrorPath))) {
    throw new Error('无法确认原工作目录归属，已停止切换分支');
  }
  const head = gitExec(workspaceDir, ['rev-parse', '--verify', 'HEAD']).trim();
  if (head !== expectedHead) {
    throw new Error('工作目录基准提交已变化，已停止切换分支');
  }
  await letGoOfBranch(mirrorPath, branchName);
  gitExec(workspaceDir, ['update-ref', `refs/heads/${branchName}`, expectedHead]);
  gitExec(workspaceDir, ['symbolic-ref', 'HEAD', `refs/heads/${branchName}`]);
  return { branchName, head };
}

// Persistent per-role workspace using git worktree.
export async function prepareRoleWorkspace(mirrorPath, workspaceDir, branchName, {
  baseBranch = 'dev',
  lfsSkipSmudge = true,
  sshKeyPath = null,
} = {}) {
  const env = {
    ...sshEnv(sshKeyPath),
    ...(lfsSkipSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
  };
  const remoteUrl = (await gitExecAsync(mirrorPath, ['remote', 'get-url', 'origin'])).trim();
  await runWithNetworkFallbackAsync(extra => gitExecAsync(
    mirrorPath,
    ['fetch', '-q', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
    { env: { ...env, ...extra } }
  ), remoteUrl);

  const baseSha = (await gitExecAsync(mirrorPath, ['rev-parse', `refs/remotes/origin/${baseBranch}`])).trim();
  // Prevent CRLF churn on Windows laptops. Set before any file is written; worktrees share this config.
  await gitExecAsync(mirrorPath, ['config', '--local', 'core.autocrlf', 'false']);
  let recoveredPath;
  let previousBranch = '';
  try {
    if (await isValidGitWorktree(workspaceDir, mirrorPath)) {
      // Whose work is about to be put aside.
      previousBranch = (await gitExecAsync(workspaceDir, ['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => '')).trim();
      recoveredPath = await preserveDirtyWork(workspaceDir, mirrorPath);
    } else if (fs.lstatSync(workspaceDir, { throwIfNoEntry: false })) {
      if (!fs.lstatSync(workspaceDir).isSymbolicLink() && fs.lstatSync(path.join(workspaceDir, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
        throw Object.assign(new Error('工作目录里另有 Git 仓库，请改用空目录'), { notInUse: true });
      }
      recoveredPath = preserveBrokenWorkspace(workspaceDir);
    }
    await letGoOfBranch(mirrorPath, branchName);
    if (!fs.existsSync(workspaceDir)) {
      fs.mkdirSync(path.dirname(workspaceDir), { recursive: true });
      // Someone may have deleted the folder to free space; git refuses to make it again until it forgets the old one.
      await gitExecAsync(mirrorPath, ['worktree', 'prune']);
      await gitExecAsync(mirrorPath, ['worktree', 'add', '-B', branchName, workspaceDir, baseSha], { env });
    } else {
      await gitExecAsync(workspaceDir, ['checkout', '-B', branchName, baseSha], { env });
    }
  } catch (err) {
    // git only says "Permission denied"; who has the folder open is what can be acted on.
    const programs = err.notInUse ? [] : await programsIn(workspaceDir);
    const out = programs.length
      ? Object.assign(new Error(inUseText(programs), { cause: err }), { code: 'WORKSPACE_IN_USE', programs, workspaceDir })
      : err;
    // Already moved aside: the next round has to hear of it.
    if (recoveredPath) Object.assign(out, { recoveredPath, previousBranch });
    throw out;
  }
  return { workspaceDir, baseSha, branchName, ...(recoveredPath ? { recoveredPath, previousBranch } : {}) };
}

// GitHub runs the workflow files of the commit that is pushed, before any gate can look at it. So a task branch never
// carries changed ones: they go back to how they were, and the caller gets their names and the patch.
const RUNS_ON_PUSH = ['.github/workflows', '.github/actions'];

export function dropWorkflowEdits(workspaceDir, baseSha) {
  gitExec(workspaceDir, ['add', '-A']);
  const list = () => gitExec(workspaceDir, ['diff', '--cached', '--no-renames', '--name-only', '-z', baseSha, '--', ...RUNS_ON_PUSH]).split('\0').filter(Boolean);
  const files = list();
  if (!files.length) return { files, patch: '' };
  const patch = gitExec(workspaceDir, ['diff', '--cached', '--no-renames', baseSha, '--', ...RUNS_ON_PUSH]);
  gitExec(workspaceDir, ['--literal-pathspecs', 'restore', `--source=${baseSha}`, '--staged', '--worktree', '--', ...files]);
  if (list().length) throw new Error('could not put the workflow files back');
  return { files, patch };
}

export function getTouchedFiles(workspaceDir, baseSha, { strict = false } = {}) {
  try {
    const out = gitExec(workspaceDir, ['diff', '--name-only', '-z', baseSha, '--']);
    const staged = strict ? gitExec(workspaceDir, ['diff', '--cached', '--name-only', '-z', 'HEAD', '--']) : '';
    const untracked = gitExec(workspaceDir, ['ls-files', '-z', '--others', '--exclude-standard']);
    return [...new Set((out + staged + untracked).split('\0').filter(Boolean))].sort();
  } catch (err) {
    if (strict) throw err;
    return [];
  }
}

export function getDiffStats(workspaceDir, baseSha) {
  try {
    const shortstat = gitExec(workspaceDir, ['diff', '--shortstat', baseSha]).trim();
    const files = Number(/(\d+) files? changed/.exec(shortstat)?.[1] ?? 0);
    const insertions = Number(/(\d+) insertions?/.exec(shortstat)?.[1] ?? 0);
    const deletions = Number(/(\d+) deletions?/.exec(shortstat)?.[1] ?? 0);
    return { filesChanged: files, insertions, deletions };
  } catch {
    return { filesChanged: 0, insertions: 0, deletions: 0 };
  }
}

// Asks .gitattributes, not `git lfs ls-files`: that one does not know files that were just made.
export function lfsFiles(workspaceDir, files) {
  if (!files?.length) return [];
  // Keep each argv below Windows' command-line limit. This also works where
  // synchronous stdin pipes cannot deliver EOF to git check-attr.
  const hits = [];
  for (let start = 0; start < files.length;) {
    let end = start, size = 0;
    while (end < files.length && size < 12_000) size += files[end++].length + 3;
    const out = gitExec(workspaceDir, ['check-attr', '-z', 'filter', '--', ...files.slice(start, end)]).split('\0');
    for (let i = 0; i + 2 < out.length; i += 3) if (out[i + 2] === 'lfs') hits.push(out[i]);
    start = end;
  }
  return hits;
}

// git-lfs can be on a computer without ever being switched on, and then pictures go into git as they are.
// Switched on for our own copy only; not with `git lfs install`, whose push hook would upload a second time.
function lfsReady(workspaceDir) {
  gitExec(workspaceDir, ['lfs', 'version']);
  try { gitExec(workspaceDir, ['config', 'filter.lfs.clean']); return; } catch { /* never switched on */ }
  for (const [key, value] of [
    ['clean', 'git-lfs clean -- %f'], ['smudge', 'git-lfs smudge --skip -- %f'], ['process', 'git-lfs filter-process --skip'], ['required', 'true'],
  ]) gitExec(workspaceDir, ['config', '--local', `filter.lfs.${key}`, value]);
}

export function verifyLfsTracked(workspaceDir, files, { ready = lfsReady } = {}) {
  const media = (files ?? []).filter(f => /\.(png|mp4)$/i.test(f));
  try {
    const big = lfsFiles(workspaceDir, files);
    if (big.length > 0) ready(workspaceDir);
    const untracked = media.filter(f => !big.includes(f));
    return { ok: untracked.length === 0, untracked, lfs: big.length > 0 };
  } catch (err) {
    return { ok: false, untracked: media, lfs: false, error: err?.message ?? 'git-lfs not available' };
  }
}

// Which large files a role needs as real files, from `lfs.include` in the project's policy, e.g. { "dev-1": ["UnityProject/**"] }.
export function largeFilesFor(policy, roleId) {
  const list = policy?.lfs?.include?.[roleId];
  return (Array.isArray(list) ? list : []).map(p => String(p).trim()).filter(p => p && !p.startsWith('-') && !p.includes(','));
}

// Fetched before the AI starts: git-lfs does not follow git's spare address, so on a bad line the AI would wait for it forever.
// What already came down stays, so a later try goes on from there.
export async function pullLargeFiles(workspaceDir, patterns, { sshKeyPath = null, tries = 3, timeoutMs = 5 * 60_000 } = {}) {
  const remoteUrl = (await gitExecAsync(workspaceDir, ['remote', 'get-url', 'origin'])).trim();
  for (let i = 1; ; i++) {
    const detour = remoteUrl.startsWith('https://') ? await githubDetourEnv() : {};
    try {
      await runWithNetworkFallbackAsync(extra => gitExecAsync(
        workspaceDir,
        ['-c', 'lfs.dialtimeout=10', '-c', 'lfs.activitytimeout=30', 'lfs', 'pull', '--include', patterns.join(',')],
        { env: { ...sshEnv(sshKeyPath), ...extra, ...detour }, timeoutMs }
      ), remoteUrl);
      return;
    } catch (err) {
      if (i >= tries) throw new Error(`图片、声音这些大文件没下全，过一会儿会接着下：${String(err?.stderr || err?.message || err).replace(/\s+/g, ' ').trim().slice(-160)}`);
    }
  }
}

const PICTURE = /\.(png|jpe?g|webp|gif)$/i;
const PICTURES_MAX = 40;
const PICTURES_MAX_BYTES = 40 * 2 ** 20;

// The pictures handed in with these commits, as real files. An AI judging the work often may not go online itself.
// Returns what can be opened now; what could not be fetched is left out, the review goes on without it.
export async function pullPictures(workspaceDir, commits, { sshKeyPath = null, pull = pullLargeFiles } = {}) {
  if (!commits?.length) return [];
  const names = gitExec(workspaceDir, ['show', '-z', '--format=', '--name-only', '--diff-filter=AMR', ...commits]).split('\0').map(f => f.trim());
  const pictures = [...new Set(names)].filter(f => PICTURE.test(f) && !f.includes(',') && fs.existsSync(path.join(workspaceDir, f)));
  // Until it is fetched, a small text file stands in for the picture and says how big it is.
  const missingBytes = f => {
    const file = path.join(workspaceDir, f);
    if (fs.statSync(file).size > 1024) return 0;
    return Number(/^version https:\/\/git-lfs[^]*?\nsize (\d+)/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? 0);
  };
  const ready = pictures.filter(f => !missingBytes(f)).slice(0, PICTURES_MAX);
  const want = [];
  let bytes = 0;
  // Evidence comes before the art that went into the product.
  for (const f of pictures.filter(missingBytes).sort((a, b) => Number(b.startsWith('docs/')) - Number(a.startsWith('docs/')))) {
    const size = missingBytes(f);
    if (ready.length + want.length >= PICTURES_MAX || bytes + size > PICTURES_MAX_BYTES) continue;
    bytes += size;
    want.push(f);
  }
  if (want.length) await pull(workspaceDir, want.map(f => f.replace(/[\\*?[\]]/g, '\\$&')), { sshKeyPath, tries: 1, timeoutMs: 3 * 60_000 }).catch(() => {});
  return [...ready, ...want.filter(f => !missingBytes(f))];
}

// Large files go up first, on their own: git-lfs does not follow git's spare address, and GitHub refuses a branch whose files are missing.
export async function pushTaskBranch({ workspaceDir, branch, sha = null, sshKeyPath = null, lfs = false }) {
  const env = sshEnv(sshKeyPath);
  const remoteUrl = (await gitExecAsync(workspaceDir, ['remote', 'get-url', 'origin'])).trim();
  const detour = lfs && remoteUrl.startsWith('https://') ? await githubDetourEnv() : {};
  await runWithNetworkFallbackAsync(async extra => {
    if (lfs) await gitExecAsync(workspaceDir, ['lfs', 'push', 'origin', sha ?? branch], { env: { ...env, ...extra, ...detour }, timeoutMs: 20 * 60_000 });
    await gitExecAsync(workspaceDir, ['push', '-q', ...(lfs ? ['--no-verify'] : []), 'origin', `${sha ?? branch}:refs/heads/${branch}`], { env: { ...env, ...extra } });
  }, remoteUrl);
}

// A fresh computer has no git name or email, and git then refuses every commit, the AI's own included.
export function ensureGitIdentity(dir) {
  for (const [key, value] of [['user.name', 'agent-fleet'], ['user.email', 'agent-fleet@local']]) {
    try { gitExec(dir, ['config', key]); } catch { gitExec(dir, ['config', key, value]); }
  }
}

// --- Distributed Lease + Fencing Token (refs/claims/<task>) ---

// Older workers only check expiresAt when blocking a second execution.
const QUOTA_WAIT_EXPIRES_AT = '9999-12-31T23:59:59.999Z';

function claimRef(task) {
  return `refs/claims/${Number(task)}`;
}

function createEmptyCommit(repoDir, message, parentSha = null, env = {}) {
  const commitEnv = {
    GIT_AUTHOR_NAME: 'agent-fleet',
    GIT_AUTHOR_EMAIL: 'agent-fleet@local',
    GIT_COMMITTER_NAME: 'agent-fleet',
    GIT_COMMITTER_EMAIL: 'agent-fleet@local',
    ...env,
  };
  // An ignored stdin is EOF. Empty input pipes can leave mktree waiting indefinitely.
  const treeSha = gitExec(repoDir, ['mktree'], { env: commitEnv }).trim();
  const args = ['commit-tree', treeSha, ...(parentSha ? ['-p', parentSha] : []), '-m', message];
  return gitExec(repoDir, args, { env: commitEnv }).trim();
}

export async function readClaim(repoDir, task, { sshKeyPath = null, remote = 'origin' } = {}) {
  const ref = claimRef(task);
  const env = sshEnv(sshKeyPath);
  const remoteUrl = getRemoteUrlSafe(repoDir, remote);
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['fetch', '-q', remote, `+${ref}:${ref}`],
      { env: { ...env, ...extra }, timeoutMs: 30_000 }
    ), remoteUrl);
  } catch (err) {
    if (/couldn't find remote ref/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)) {
      return { exists: false, sha: null, claim: null };
    }
    throw err;
  }
  const sha = gitExec(repoDir, ['rev-parse', '--verify', ref]).trim();
  const msg = gitExec(repoDir, ['log', '-1', '--format=%B', sha]).trim();
  let claim = null;
  try { claim = JSON.parse(msg); } catch { claim = { raw: msg }; }
  return { exists: true, sha, claim };
}

async function taskBranches(repoDir, pattern, { sshKeyPath = null, remote = 'origin' } = {}) {
  const out = await runWithNetworkFallbackAsync(extra => gitExecAsync(
    repoDir, ['ls-remote', remote, `refs/heads/task/${pattern}`], { env: { ...sshEnv(sshKeyPath), ...extra }, timeoutMs: 30_000 }
  ), getRemoteUrlSafe(repoDir, remote));
  return new Set([...out.matchAll(/refs\/heads\/task\/(\d+-e\d+)$/gm)].map(m => m[1]));
}

async function isHandedIn(repoDir, claim, opts) {
  if (!claim?.epoch) return false;
  const name = `${Number(claim.task)}-e${Number(claim.epoch)}`;
  return (await taskBranches(repoDir, name, opts).catch(() => new Set())).has(name);
}

export async function tryClaim(repoDir, task, {
  role,
  pc,
  runId,
  leaseMinutes = 20,
  now = Date.now(),
  sshKeyPath = null,
  remote = 'origin',
  minEpoch = 1,
} = {}) {
  const ref = claimRef(task);
  const env = sshEnv(sshKeyPath);
  const existing = await readClaim(repoDir, task, { sshKeyPath, remote });
  let nextEpoch = Math.max(1, Number(minEpoch) || 1);
  let expectedOld = '';

  if (existing.exists) {
    const expMs = Date.parse(existing.claim?.expiresAt ?? '');
    if (existing.claim?.status === 'quota_wait' || (Number.isFinite(expMs) && expMs > now)) {
      return {
        acquired: false,
        reason: 'active_lease',
        epoch: Number(existing.claim?.epoch ?? 0),
        claim: existing.claim,
        sha: existing.sha,
      };
    }
    // Handed in and not merged yet, because nobody was there to do it: doing it again would only cost quota.
    if (await isHandedIn(repoDir, existing.claim, { sshKeyPath, remote })) {
      return { acquired: false, reason: 'waiting_merge', epoch: Number(existing.claim.epoch), claim: existing.claim, sha: existing.sha };
    }
    nextEpoch = Math.max(Number(existing.claim?.epoch ?? 0) + 1, nextEpoch);
    expectedOld = existing.sha;
  } else {
    // Numbering starts over with a new claim; a branch left from before would refuse the finished work.
    try {
      const used = [...await taskBranches(repoDir, `${Number(task)}-e*`, { sshKeyPath, remote })].map(n => Number(n.split('-e')[1]));
      nextEpoch = Math.max(nextEpoch, ...used.map(n => n + 1));
    } catch { /* offline: claiming fails below and says so */ }
  }

  const claim = {
    schemaVersion: SCHEMA_VERSION,
    task: Number(task),
    role: String(role),
    pc: String(pc),
    runId: String(runId),
    epoch: nextEpoch,
    status: 'running',
    leasedAt: formatUtcIso(now),
    expiresAt: formatUtcIso(now + leaseMinutes * 60_000),
    touchedFiles: [],
  };
  const commitSha = createEmptyCommit(repoDir, JSON.stringify(claim), existing.sha || null, env);
  const remoteUrl = getRemoteUrlSafe(repoDir, remote);
  try {
    const leaseArg = `--force-with-lease=${ref}:${expectedOld}`;
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['push', '-q', leaseArg, remote, `${commitSha}:${ref}`],
      { env: { ...env, ...extra }, timeoutMs: 30_000 }
    ), remoteUrl);
    gitExec(repoDir, ['update-ref', ref, commitSha], { env });
    return { acquired: true, epoch: nextEpoch, claim, sha: commitSha };
  } catch (err) {
    if (/stale info|rejected|failed to push/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)) {
      // A retry on another route is rejected when the first, timed-out push did arrive.
      const now2 = await readClaim(repoDir, task, { sshKeyPath, remote }).catch(() => null);
      if (now2?.claim?.runId === String(runId)) return { acquired: true, epoch: nextEpoch, claim, sha: now2.sha };
      return { acquired: false, reason: 'cas_lost', epoch: nextEpoch, claim: null, sha: null };
    }
    throw err;
  }
}

async function transitionQuotaClaim(repoDir, task, {
  expectedSha, previousRunId, runId, pc, role, status,
  leaseMinutes = 20, now = null, sshKeyPath = null, remote = 'origin',
}) {
  const denied = reason => ({ acquired: false, reason, epoch: null, claim: null, sha: null });
  if (!Number.isSafeInteger(task) || task < 1
      || typeof expectedSha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedSha)
      || ![previousRunId, runId, pc, role].every(value => typeof value === 'string' && value.trim())) {
    return denied('invalid_quota_transition');
  }

  const parking = status === 'quota_wait';
  try {
    const current = await readClaim(repoDir, task, { sshKeyPath, remote });
    const previous = current.claim;
    if (!current.exists || current.sha !== expectedSha) return denied('cas_lost');
    if (previous?.task !== task || previous.status !== (parking ? 'running' : 'quota_wait')
        || previous.runId !== previousRunId || previous.pc !== pc || previous.role !== role
        || !Number.isSafeInteger(previous.epoch) || previous.epoch < 1) {
      return denied('quota_owner_changed');
    }

    const transitionTime = now ?? Date.now();
    const runExpiry = transitionTime + leaseMinutes * 60_000;
    if (!Number.isFinite(transitionTime) || (!parking && (
      previousRunId === runId || previous.epoch === Number.MAX_SAFE_INTEGER
      || !Number.isFinite(leaseMinutes) || leaseMinutes <= 0 || runExpiry <= transitionTime
    ))) return denied('invalid_quota_transition');
    if (parking && !(Date.parse(previous.expiresAt) > transitionTime)) return denied('lease_expired');

    const claim = {
      schemaVersion: SCHEMA_VERSION,
      task,
      role,
      pc,
      runId,
      epoch: previous.epoch + (parking ? 0 : 1),
      status,
      leasedAt: parking ? previous.leasedAt : formatUtcIso(transitionTime),
      expiresAt: parking ? QUOTA_WAIT_EXPIRES_AT : formatUtcIso(runExpiry),
      touchedFiles: [],
      // Concurrent callers must not generate the same commit. Git treats a push
      // of the current object as up to date before inspecting its expected SHA.
      transitionId: randomUUID(),
    };
    const ref = claimRef(task);
    const env = sshEnv(sshKeyPath);
    const sha = createEmptyCommit(repoDir, JSON.stringify(claim), expectedSha, env);
    const remoteUrl = getRemoteUrlSafe(repoDir, remote);
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['push', '-q', `--force-with-lease=${ref}:${expectedSha}`, remote, `${sha}:${ref}`],
      { env: { ...env, ...extra }, timeoutMs: 30_000 }
    ), remoteUrl);
    try { gitExec(repoDir, ['update-ref', ref, sha, expectedSha], { env }); } catch { /* cache ref advanced */ }
    return { acquired: true, epoch: claim.epoch, claim, sha };
  } catch (err) {
    if (isOfflineError(err)) return denied('network_error');
    if (/stale info|rejected|failed to push/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)) {
      return denied('cas_lost');
    }
    return denied('quota_claim_error');
  }
}

export async function parkQuotaClaim(repoDir, task, options = {}) {
  return transitionQuotaClaim(repoDir, task, {
    ...options, previousRunId: options.runId, status: 'quota_wait',
  });
}

export async function resumeQuotaClaim(repoDir, task, options = {}) {
  return transitionQuotaClaim(repoDir, task, { ...options, status: 'running' });
}

// Renew lease while keeping the CLI alive.
// STRICT RULE: network errors return { ok: false, kind: 'network_error' } so callers DO NOT kill the CLI!
// Only explicit `current_epoch > local_epoch` returns { ok: false, kind: 'preempted' }.
export async function renewClaim(repoDir, task, {
  epoch,
  runId,
  role,
  pc,
  touchedFiles = [],
  leaseMinutes = 20,
  now = Date.now(),
  sshKeyPath = null,
  remote = 'origin',
} = {}) {
  const ref = claimRef(task);
  const env = sshEnv(sshKeyPath);
  let current;
  try {
    current = await readClaim(repoDir, task, { sshKeyPath, remote });
  } catch (err) {
    return { ok: false, kind: isOfflineError(err) ? 'network_error' : 'error', error: err.message };
  }
  if (!current.exists) {
    return { ok: false, kind: 'preempted', reason: 'claim_deleted', currentEpoch: 0 };
  }
  const curEpoch = Number(current.claim?.epoch ?? 0);
  if (current.claim?.status === 'quota_wait') {
    return { ok: false, kind: 'preempted', reason: 'quota_wait', currentEpoch: curEpoch };
  }
  if (curEpoch > Number(epoch) || (current.claim?.runId && current.claim.runId !== runId)) {
    return { ok: false, kind: 'preempted', reason: 'epoch_advanced', currentEpoch: curEpoch, holder: current.claim?.pc };
  }
  const updated = {
    ...current.claim,
    schemaVersion: SCHEMA_VERSION,
    task: Number(task),
    role: String(role ?? current.claim?.role ?? ''),
    pc: String(pc ?? current.claim?.pc ?? ''),
    runId: String(runId),
    epoch: Number(epoch),
    status: 'running',
    expiresAt: formatUtcIso(now + leaseMinutes * 60_000),
    touchedFiles: [...new Set(touchedFiles)].sort(),
  };
  const nextSha = createEmptyCommit(repoDir, JSON.stringify(updated), current.sha, env);
  const remoteUrl = getRemoteUrlSafe(repoDir, remote);
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['push', '-q', `--force-with-lease=${ref}:${current.sha}`, remote, `${nextSha}:${ref}`],
      { env: { ...env, ...extra }, timeoutMs: 30_000 }
    ), remoteUrl);
    gitExec(repoDir, ['update-ref', ref, nextSha], { env });
    return { ok: true, kind: 'renewed', epoch: Number(epoch), claim: updated, sha: nextSha };
  } catch (err) {
    if (isOfflineError(err)) return { ok: false, kind: 'network_error', error: err.message };
    // Re-check once to determine if preempted
    try {
      const check = await readClaim(repoDir, task, { sshKeyPath, remote });
      if (!check.exists) return { ok: false, kind: 'preempted', reason: 'claim_deleted', currentEpoch: 0 };
      if (check.claim?.status === 'quota_wait') {
        return { ok: false, kind: 'preempted', reason: 'quota_wait', currentEpoch: Number(check.claim.epoch) };
      }
      if (Number(check.claim?.epoch ?? 0) > Number(epoch) || (check.claim?.runId && check.claim.runId !== runId)) {
        return { ok: false, kind: 'preempted', reason: 'epoch_advanced', currentEpoch: Number(check.claim.epoch) };
      }
    } catch { /* ignore */ }
    return { ok: false, kind: 'error', error: err.message };
  }
}

export async function releaseClaim(repoDir, task, { sshKeyPath = null, remote = 'origin', expectedSha = null } = {}) {
  const ref = claimRef(task);
  expectedSha ??= (await readClaim(repoDir, task, { sshKeyPath, remote })).sha;
  if (!expectedSha) return false;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedSha)) throw new Error('任务记录已变，请刷新再试');
  const env = sshEnv(sshKeyPath);
  const remoteUrl = getRemoteUrlSafe(repoDir, remote);
  await runWithNetworkFallbackAsync(extra => gitExecAsync(
    repoDir,
    ['push', '-q', `--force-with-lease=${ref}:${expectedSha}`, remote, `:${ref}`],
    { env: { ...env, ...extra }, timeoutMs: 30_000 }
  ), remoteUrl);
  try { gitExec(repoDir, ['update-ref', '-d', ref, expectedSha], { env }); } catch { /* ignore */ }
  return true;
}

export async function listActiveClaims(repoDir, { repo = '', now = Date.now(), sshKeyPath = null, remote = 'origin', strict = false, planBranch = null, withHandedIn = false, fetched = false } = {}) {
  const env = sshEnv(sshKeyPath);
  const remoteUrl = getRemoteUrlSafe(repoDir, remote);
  if (!fetched) try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoDir,
      ['fetch', '-q', '--prune', remote, '+refs/claims/*:refs/claims/*',
        ...(planBranch ? [`+refs/heads/${planBranch}:refs/remotes/${remote}/${planBranch}`] : [])],
      { env: { ...env, ...extra }, timeoutMs: 30_000 }
    ), remoteUrl);
  } catch (err) {
    if (strict) throw err;
    // Use locally cached refs if offline
  }
  let out = '';
  try {
    out = gitExec(repoDir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/claims/'], { env }).trim();
  } catch (err) {
    if (strict) throw err;
    return [];
  }
  if (!out) return [];
  const active = [];
  const over = [];
  for (const line of out.split('\n')) {
    const [ref, sha] = line.trim().split(' ');
    if (!ref || !sha) continue;
    const msg = gitExec(repoDir, ['log', '-1', '--format=%B', sha], { env }).trim();
    try {
      const claim = JSON.parse(msg);
      const expMs = Date.parse(claim.expiresAt ?? '');
      if (strict && (!Number.isSafeInteger(claim.task) || ref !== claimRef(claim.task) || !claim.runId || !Number.isFinite(expMs))) {
        throw new Error('无法确认正在执行的任务，请检查任务记录');
      }
      const expired = claim.status !== 'quota_wait' && Number.isFinite(expMs) && expMs <= now;
      if (!expired) active.push({ ...claim, repo, sha, ref });
      else if (withHandedIn) over.push({ ...claim, repo, sha, ref });
    } catch (err) {
      if (strict) throw err;
      // ignore malformed ref
    }
  }
  if (over.length) {
    const waiting = await taskBranches(repoDir, '*', { sshKeyPath, remote }).catch(() => new Set());
    for (const c of over) if (waiting.has(`${Number(c.task)}-e${Number(c.epoch)}`)) active.push({ ...c, handedIn: true, expiresAt: null });
  }
  return active;
}

// The newest commit of a branch, asked without fetching anything. `claims`: followed by the tasks somebody has taken.
export async function readBranchTip({ url, branch, sshKeyPath = null, claims = false }) {
  const out = await runWithNetworkFallbackAsync(extra => gitExecAsync(
    os.tmpdir(), ['ls-remote', url, `refs/heads/${branch}`, ...(claims ? ['refs/claims/*'] : [])],
    { env: { ...sshEnv(sshKeyPath), ...extra }, timeoutMs: 20_000 }
  ), url);
  const refs = out.split('\n').map(l => l.trim().split(/\s+/));
  const tip = refs.find(r => r[1] === `refs/heads/${branch}`)?.[0] ?? '';
  // Names only: a claim is renewed all the time.
  return tip && claims ? [tip, ...refs.filter(r => r[1]?.startsWith('refs/claims/')).map(r => r[1].slice(12))].join(' ') : tip;
}

// Can this computer read `branch` of the repository? Returns the reason if not, or '' when it can or when offline.
export async function checkRepoReachable({ repo, url = null, branch = 'dev', sshKeyPath = null } = {}) {
  const remoteUrl = url || `https://github.com/${repo}.git`;
  try {
    const out = await runWithNetworkFallbackAsync(extra => gitExecAsync(
      os.tmpdir(),
      ['ls-remote', '--heads', remoteUrl, branch],
      { env: { ...sshEnv(sshKeyPath), ...extra }, timeoutMs: 12_000 }
    ), remoteUrl);
    return out.trim() ? '' : `${repo} 里没有 ${branch} 分支，勾上“顺便把项目准备好”就会建好它`;
  } catch (err) {
    return isOfflineError(err) ? '' : explainGitError(err, { repo, branch });
  }
}

// Plain-language reason for a failed git command. The raw text stays in audit.log.
export function explainGitError(err, { repo = '', branch = '', url = '' } = {}) {
  const raw = `${err?.stderr ?? ''} ${err?.message ?? err ?? ''}`.replace(/\s+/g, ' ').trim();
  const name = repo || '这个仓库';
  // The message does not always carry the address, so the caller says which project this is about.
  const store = parseStoreUrl(url)?.id ?? /(?:127\.0\.0\.1:\d+\/git\/|fleet:\/\/)([A-Za-z0-9._-]+)\//.exec(raw)?.[1];
  if (store) {
    if (/remote branch \S+ not found|couldn't find remote ref/i.test(raw)) return `${name} 里没有 ${branch || '目标'} 分支`;
    if (/not found|\b404\b/i.test(raw)) return `${storeName(store)} 上没有 ${name} 了，到项目设置里看看它存在哪`;
    if (isAuthError(err)) return `${storeName(store)} 不认这台电脑，到主电脑上点一次“同步到全部电脑”`;
    if (isOfflineError(err) || err?.killed) return `连不上存代码的电脑 ${storeName(store)}，它开着机、连着网就会自动恢复`;
  }
  if (/table header not found/i.test(raw)) return `${name} 的任务表 plan.md 读不懂：表头要是“| # | 任务 | 类型 | 状态 | 备注 |”，第一列写 #`;
  if (/remote branch \S+ not found|couldn't find remote ref (refs\/heads\/)?\S+/i.test(raw)) return `${name} 里没有 ${branch || '目标'} 分支`;
  if (/repository not found|does not exist|\b404\b/i.test(raw)) return `找不到仓库 ${name}，请核对名字，或确认登录的 GitHub 账号能看到它`;
  if (isAuthError(err)) return `GitHub 没登录，或当前账号没有 ${name} 的权限`;
  if (/plan\.md/.test(raw) && /exists on disk|does not exist|invalid object|path/i.test(raw)) return `${name} 的 ${branch || 'dev'} 分支里没有任务表 plan.md`;
  if (isOfflineError(err) || err?.killed) return '连不上 GitHub，过一会儿会自动重试';
  if (/without `?workflow`? scope/i.test(raw)) return 'GitHub 的登录权限不够：要能改自动检查文件。到右上角 GitHub 里退出，再重新登录一次就有了';
  if (/protected branch|protected ref|GH006/i.test(raw)) return `${name} 的 ${branch || 'dev'} 分支有保护，不能直接写入`;
  if (/non-fast-forward|fetch first|stale info|cannot lock ref/i.test(raw)) return '任务表刚被别人改过，请再试一次';
  if (!/^Command failed: git/i.test(String(err?.message ?? ''))) return String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 200);
  return `Git 操作没成功：${raw.replace(/^.*?(fatal|error): /i, '').slice(0, 160)}`;
}

// For writing down what an AI has already been paid to work out: a bad line must not throw the answer away.
export async function retryOffline(fn, waits = [5_000, 20_000, 60_000]) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= waits.length || !isOfflineError(err?.cause ?? err)) throw err;
      await new Promise(r => setTimeout(r, waits[i]));
    }
  }
}

// --- Persistent Offline Push Queue ---

// Every change to the file is read-change-write without waiting in between, so items added while
// another one is being pushed stay. An item is only taken off by its own id, after GitHub has it.
export const readQueue = file => {
  const q = readJsonSafe(file, []);
  return Array.isArray(q) ? q : [];
};
const sameItem = (a, b) => (a.id || b.id ? a.id === b.id : a.workspaceDir === b.workspaceDir && a.branch === b.branch && a.queuedAt === b.queuedAt);

// A second soloyard command can use the same file. The lock is only held for one read and one write.
function changeQueue(file, change) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
      let left = false;
      try { left = Date.now() - fs.statSync(lock).mtimeMs > 10_000; } catch { continue; } // just released
      if (left) fs.rmSync(lock, { force: true }); // its owner was killed
      else if (i > 1000) throw err;
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const next = change(readQueue(file));
    writeJsonAtomic(file, next);
    return next;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
const takeOff = (file, item) => changeQueue(file, queue => queue.filter(q => !sameItem(q, item)));

export function enqueuePush(queueFile, item) {
  // The same branch again is newer work: it replaces the old entry, under a new id.
  return changeQueue(queueFile, queue => [
    ...queue.filter(q => !(q.workspaceDir === item.workspaceDir && q.branch === item.branch)),
    { ...item, id: randomUUID(), queuedAt: formatUtcIso() },
  ]).length;
}

// Finished work that waited for the network may be late: the task can have gone to another run since.
// Its files stay on this computer; only the push is dropped.
async function deliveryIsCurrent(item) {
  if (!item.runId || !item.task) return true;
  const { claim } = await readClaim(item.workspaceDir, item.task, { sshKeyPath: item.sshKeyPath });
  return claim?.runId === item.runId;
}

// Someone deleted the files or the commit: waiting longer cannot bring them back, and the entry would stay forever.
// A drive that is not plugged in takes the folder above along with it; that one is worth waiting for.
function deliveryIsLost({ workspaceDir, sha }) {
  if (!fs.existsSync(workspaceDir)) return fs.existsSync(path.dirname(workspaceDir));
  if (!sha) return false;
  try {
    gitExec(workspaceDir, ['rev-parse', '--git-dir']);
  } catch { return false; }
  try {
    gitExec(workspaceDir, ['cat-file', '-e', `${sha}^{commit}`]);
    return false;
  } catch { return true; }
}

const draining = new Set();

export async function drainPushQueue(queueFile, { notNow = () => false } = {}) {
  const pushedItems = [];
  const staleItems = [];
  const done = () => ({ pushed: pushedItems.length, remaining: readQueue(queueFile).length, pushedItems, staleItems });
  if (draining.has(queueFile)) return done();
  draining.add(queueFile);
  try {
    for (const item of readQueue(queueFile)) {
      if (notNow(item)) continue;
      try {
        const lost = deliveryIsLost(item);
        const current = !lost && await deliveryIsCurrent(item);
        if (current) await pushTaskBranch(item);
        // The next task may reuse the branch name; this keeps the dropped work findable.
        else if (!lost && item.sha) gitExec(item.workspaceDir, ['update-ref', `refs/late/${item.runId}`, item.sha]);
        takeOff(queueFile, item);
        if (current) pushedItems.push(item);
        else staleItems.push(lost ? { ...item, lost } : item);
      } catch { /* stays in the list for the next round */ }
    }
  } finally {
    draining.delete(queueFile);
  }
  return done();
}
