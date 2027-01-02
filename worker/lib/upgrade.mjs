// Shared safe upgrade & version-check helper used by both CLI (`soloyard upgrade`)
// and Control UI (`/api/control/upgrade`).
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshInstalledSkills } from './agent-setup.mjs';
import { explainGitError, gitExec, gitExecAsync, runWithNetworkFallbackAsync } from './git-engine.mjs';
import { findBinary, removeTempDir } from './platform.mjs';

const AUTH_ERR_RE = /could not read Username|Authentication failed|terminal prompts disabled|invalid username or password|\b401\b|\b403\b/i;

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 24, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = err.stdout ?? stdout;
        err.stderr = err.stderr ?? stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

function tryRefreshSkills(repoRoot) {
  try {
    return refreshInstalledSkills({ repoRoot });
  } catch {
    return [];
  }
}

async function fetchOrigin(repoRoot, branch) {
  let remoteUrl = '';
  try {
    remoteUrl = gitExec(repoRoot, ['remote', 'get-url', 'origin']).trim();
  } catch { /* ignore */ }
  await fetchRef(repoRoot, 'origin', branch, { remoteUrl, failed: '没更新成', args: [] });
}

// Uses the way to GitHub that works here, and the gh sign-in for a private repository.
export async function fetchRef(repoRoot, remote, ref, { remoteUrl = remote, failed = '没下载成', args = ['--depth', '1'], timeoutMs = 12_000 } = {}) {
  try {
    await runWithNetworkFallbackAsync(extra => gitExecAsync(
      repoRoot,
      ['fetch', '-q', ...args, remote, ref],
      { env: extra, timeoutMs }
    ), remoteUrl);
  } catch (err) {
    const msg = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
    const ghBin = findBinary(['gh']);
    if (ghBin && AUTH_ERR_RE.test(msg)) {
      const helper = `!${JSON.stringify(ghBin)} auth git-credential`;
      await runWithNetworkFallbackAsync(extra => gitExecAsync(
        repoRoot,
        ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'fetch', '-q', ...args, remote, ref],
        { env: extra, timeoutMs }
      ), remoteUrl);
      return;
    }
    throw new Error(`${failed}：${explainGitError(err, { repo: remoteUrl.replace(/^https:\/\/([^@/]*@)?github\.com\/|\.git$/g, ''), branch: ref })}`, { cause: err });
  }
}

export function listMjsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

export function readPackageVersion(repoRoot) {
  if (!repoRoot) return null;
  try {
    const pkgPath = path.join(repoRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const v = typeof raw?.version === 'string' ? raw.version.trim() : '';
    return v || null;
  } catch {
    return null;
  }
}

async function readRefPackageVersion(repoRoot, ref) {
  if (!repoRoot || !ref) return null;
  try {
    const txt = await execFileAsync('git', ['-C', repoRoot, 'show', `${ref}:package.json`]);
    const raw = JSON.parse(txt);
    const v = typeof raw?.version === 'string' ? raw.version.trim() : '';
    return v || null;
  } catch {
    return null;
  }
}

export function getRepoVersion(repoRoot) {
  const appVersion = readPackageVersion(repoRoot);
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
    return { isGit: false, branch: null, sha: null, appVersion };
  }
  try {
    const branch = execFileSync('git', ['-C', repoRoot, 'branch', '--show-current'], { encoding: 'utf8' }).trim() || 'main';
    const sha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
    return { isGit: true, branch, sha, appVersion };
  } catch {
    return { isGit: false, branch: null, sha: null, appVersion };
  }
}

export async function checkForUpdate(repoRoot) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`${repoRoot || '当前目录'} 不是 Git 仓库，无法检查更新`);
  }
  const branch = (await execFileAsync('git', ['-C', repoRoot, 'branch', '--show-current'])).trim() || 'main';
  await fetchOrigin(repoRoot, branch);
  const headFull = (await execFileAsync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'])).trim();
  const targetFull = (await execFileAsync('git', ['-C', repoRoot, 'rev-parse', `origin/${branch}`])).trim();
  const upToDate = headFull === targetFull;
  const currentVersion = readPackageVersion(repoRoot);
  const latestVersion = upToDate
    ? currentVersion
    : ((await readRefPackageVersion(repoRoot, `origin/${branch}`)) || currentVersion);
  let commits = [];
  let behindCount = 0;
  if (!upToDate) {
    const countRaw = (await execFileAsync('git', ['-C', repoRoot, 'rev-list', '--count', `HEAD..origin/${branch}`])).trim();
    behindCount = Number(countRaw) || 0;
    const logRaw = (await execFileAsync('git', ['-C', repoRoot, 'log', '--oneline', `HEAD..origin/${branch}`, '-n', '10'])).trim();
    commits = logRaw ? logRaw.split('\n').filter(Boolean) : [];
  }
  return {
    ok: true,
    upToDate,
    branch,
    currentSha: headFull.slice(0, 7),
    latestSha: targetFull.slice(0, 7),
    currentVersion,
    latestVersion,
    behindCount,
    commits,
  };
}

export async function applyUpgrade(repoRoot, { cfgPath = null, dryRun = false } = {}) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`${repoRoot || '当前目录'} 不是 Git 仓库，无法自动升级`);
  }
  const dirty = (await execFileAsync('git', ['-C', repoRoot, 'status', '--porcelain', '--untracked-files=no'])).trim();
  if (dirty) {
    throw new Error('当前安装目录有未提交改动，已中止自动升级');
  }
  const branch = (await execFileAsync('git', ['-C', repoRoot, 'branch', '--show-current'])).trim() || 'main';
  await fetchOrigin(repoRoot, branch);
  const head = (await execFileAsync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'])).trim();
  const target = (await execFileAsync('git', ['-C', repoRoot, 'rev-parse', `origin/${branch}`])).trim();
  const currentVersion = readPackageVersion(repoRoot);
  if (head === target) {
    const skillsRefreshed = dryRun ? [] : tryRefreshSkills(repoRoot);
    return {
      ok: true,
      upToDate: true,
      branch,
      currentSha: head.slice(0, 7),
      currentVersion,
      upgradedVersion: currentVersion,
      dryRun,
      needsRestart: false,
      skillsRefreshed,
    };
  }

  let checkedFiles = 0;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-upgrade-'));
  try {
    await execFileAsync('git', ['-C', repoRoot, 'worktree', 'add', '--detach', tmpDir, target]);
    const files = listMjsFiles(tmpDir);
    checkedFiles = files.length;
    const toCheck = [...files];
    const webDir = path.join(tmpDir, 'worker', 'ui', 'web');
    if (fs.existsSync(webDir)) {
      for (const ent of fs.readdirSync(webDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith('.js')) {
          toCheck.push(path.join(webDir, ent.name));
        }
      }
    }
    const concurrency = Math.min(8, Math.max(2, os.cpus().length || 2));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, toCheck.length) }, async () => {
      while (cursor < toCheck.length) {
        const idx = cursor++;
        await execFileAsync(process.execPath, ['--check', toCheck[idx]]);
      }
    });
    await Promise.all(workers);
    const docArgs = [path.join(tmpDir, 'bin', 'agent-fleet.mjs'), 'doctor', '--json'];
    if (cfgPath && fs.existsSync(cfgPath)) docArgs.push('--config', cfgPath);
    await execFileAsync(process.execPath, docArgs);
  } finally {
    try { await execFileAsync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', tmpDir]); } catch { /* ignore */ }
    removeTempDir(tmpDir);
  }

  if (dryRun) {
    const upgradedVersion = (await readRefPackageVersion(repoRoot, target)) || currentVersion;
    return {
      ok: true,
      upToDate: false,
      branch,
      currentSha: head.slice(0, 7),
      upgradedTo: target.slice(0, 7),
      currentVersion,
      upgradedVersion,
      checkedFiles,
      dryRun: true,
      needsRestart: false,
      skillsRefreshed: [],
    };
  }

  await execFileAsync('git', ['-C', repoRoot, 'merge', '--ff-only', target]);
  const upgradedVersion = readPackageVersion(repoRoot) || currentVersion;
  const skillsRefreshed = tryRefreshSkills(repoRoot);
  return {
    ok: true,
    upToDate: false,
    branch,
    currentSha: head.slice(0, 7),
    upgradedTo: target.slice(0, 7),
    currentVersion,
    upgradedVersion,
    checkedFiles,
    dryRun: false,
    needsRestart: true,
    skillsRefreshed,
  };
}
