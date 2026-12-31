// The basic tools every computer needs before an AI can work on it.
// Downloads are pinned: official release, fixed version, fixed SHA-256, unpacked to ~/.local/bin without admin rights.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeGithubWaysAsync } from './git-engine.mjs';
import { findBinary, hasBwrap, IS_WIN } from './platform.mjs';

const GH = 'https://github.com';
export const BASE_TOOLS = [
  { id: 'git', label: 'Git', why: '拿代码、交成果' },
  {
    id: 'git-lfs', label: 'Git LFS', why: '下载项目里的图片、模型等大文件', source: 'git-lfs 官方发布页',
    files: {
      'linux-x64': [`${GH}/git-lfs/git-lfs/releases/download/v3.8.1/git-lfs-linux-amd64-v3.8.1.tar.gz`, 5917265, 'e72cf723a4a660438862282e8aecf3885fc8123e88bfcad534cf6b941a354b75'],
      'linux-arm64': [`${GH}/git-lfs/git-lfs/releases/download/v3.8.1/git-lfs-linux-arm64-v3.8.1.tar.gz`, 5350198, '67895dd77b63329796bc5efdd47b57f218e1f7b98717ebaf936a8238dbcaec0f'],
      'win32-x64': [`${GH}/git-lfs/git-lfs/releases/download/v3.8.1/git-lfs-windows-amd64-v3.8.1.zip`, 5870805, '5bb771c12b3dacc535e912d0270a010c209d4da2e63819c5918e3547c2defed9'],
    },
  },
  {
    id: 'gh', label: 'GitHub 命令行', why: '登录 GitHub、看检查结果', source: 'GitHub 官方发布页',
    files: {
      'linux-x64': [`${GH}/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz`, 15257291, '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e'],
      'linux-arm64': [`${GH}/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.tar.gz`, 13866349, '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02'],
      'win32-x64': [`${GH}/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.zip`, 15420133, 'fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7'],
    },
  },
  {
    id: 'rg', label: 'ripgrep', why: '让 AI 更快找代码，少花额度', source: 'ripgrep 官方发布页', optional: true,
    files: {
      'linux-x64': [`${GH}/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz`, 2230229, '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0'],
      'linux-arm64': [`${GH}/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz`, 1988157, '374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110'],
      'win32-x64': [`${GH}/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip`, 1782487, 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931'],
    },
  },
  { id: 'bwrap', label: '文件隔离（bubblewrap）', why: 'AI 干活时看不到别的文件', only: 'linux', check: hasBwrap },
];

const MANUAL = {
  git: { linux: 'sudo apt install -y git', darwin: 'brew install git', win32: 'winget install --id Git.Git -e' },
  'git-lfs': { linux: 'sudo apt install -y git-lfs', darwin: 'brew install git-lfs', win32: 'winget install --id GitHub.GitLFS -e' },
  gh: { linux: 'sudo apt install -y gh', darwin: 'brew install gh', win32: 'winget install --id GitHub.cli -e' },
  rg: { linux: 'sudo apt install -y ripgrep', darwin: 'brew install ripgrep', win32: 'winget install --id BurntSushi.ripgrep.MSVC -e' },
  bwrap: { linux: 'sudo apt install -y bubblewrap' },
};

// Installed before the program was renamed: give it the new command as well. The old one goes on working.
export function addNewCommand(dir = localBinDir()) {
  const [from, to] = ['agent-fleet', 'soloyard'].map(n => path.join(dir, IS_WIN ? `${n}.cmd` : n));
  try {
    if (!fs.existsSync(from)) return false;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    return true;
  } catch { return false; }
}

export const localBinDir = () => process.env.AGENT_FLEET_BIN_DIR || path.join(os.homedir(), '.local', 'bin');

const run = (cmd, args, timeout = 60_000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1 << 22 }, (err, out, stderr) => {
    if (err) reject(new Error(String(stderr || err.message).trim().split(/\r?\n/).pop().slice(0, 200)));
    else resolve(String(out));
  });
});

export function checkBaseEnv({ tools = BASE_TOOLS, platform = process.platform, arch = process.arch, find = findBinary } = {}) {
  const items = tools.filter(t => !t.only || t.only === platform).map(t => {
    const ok = t.check ? Boolean(t.check()) : Boolean(find(t.id));
    const file = t.files?.[`${platform}-${arch}`];
    return {
      id: t.id, label: t.label, why: t.why, ok, optional: Boolean(t.optional),
      ...(ok ? {} : {
        auto: Boolean(file),
        ...(file ? { sizeMb: Math.max(1, Math.round(file[1] / 1e6)), source: t.source } : { command: MANUAL[t.id]?.[platform] ?? '' }),
      }),
    };
  });
  return { ok: items.every(i => i.ok || i.optional), items, missing: items.filter(i => !i.ok).map(i => i.id) };
}

// curl can be pointed at another GitHub address when the usual one hangs; the checksum is what makes the file trusted.
async function download(url, dest) {
  const curl = findBinary('curl');
  if (!curl) {
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    return;
  }
  const args = ['-fsSL', '--connect-timeout', '8', '--max-time', '180', '-o', dest];
  try {
    await run(curl, [...args, url], 190_000);
  } catch (err) {
    const way = (await probeGithubWaysAsync(4000).catch(() => [])).find(Boolean);
    if (!way) throw err;
    await run(curl, [...args, '--resolve', `github.com:443:${way}`, url], 190_000);
  }
}

function findFile(dir, name) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isFile() && ent.name === name) return full;
    const sub = ent.isDirectory() ? findFile(full, name) : null;
    if (sub) return sub;
  }
  return null;
}

async function installTool(tool, [url, , sha256], { binDir, fetchFile }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-env-'));
  try {
    const archive = path.join(tmp, path.basename(url));
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    await fetchFile(url, archive);
    const got = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (got !== sha256) throw new Error('下载的文件和官方校验值对不上，没有安装');
    // Windows ships bsdtar, which also reads zip; Git's GNU tar on PATH does not.
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await run(IS_WIN && fs.existsSync(sysTar) ? sysTar : 'tar', ['-xf', archive, '-C', out]);
    const exe = IS_WIN ? `${tool.id}.exe` : tool.id;
    const found = findFile(out, exe);
    if (!found) throw new Error('下载的文件里没找到程序');
    fs.mkdirSync(binDir, { recursive: true });
    const dest = path.join(binDir, exe);
    const staged = `${dest}.new-${process.pid}`;
    fs.copyFileSync(found, staged);
    fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, dest);
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function installBaseEnv({
  tools = BASE_TOOLS, platform = process.platform, arch = process.arch, find = findBinary,
  binDir = localBinDir(), fetchFile = download, setupLfs = true, ids = null, onLog = () => {},
} = {}) {
  const before = checkBaseEnv({ tools, platform, arch, find });
  const wanted = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map(String)) : null;
  const installed = [];
  const failed = [];
  for (const item of before.items.filter(i => !i.ok && i.auto && (!wanted || wanted.has(i.id)))) {
    const tool = tools.find(t => t.id === item.id);
    onLog(`正在装 ${item.label}（约 ${item.sizeMb}MB，${item.source}）...`);
    try {
      const dest = await installTool(tool, tool.files[`${platform}-${arch}`], { binDir, fetchFile });
      // Git only fetches the real files once its LFS filter is registered for this user.
      if (item.id === 'git-lfs' && setupLfs) await run(dest, ['install', '--skip-repo']);
      installed.push(item.id);
    } catch (err) {
      failed.push({ id: item.id, label: item.label, error: err?.message ?? '没装上', command: MANUAL[item.id]?.[platform] ?? '' });
    }
  }
  return { installed, failed, ...checkBaseEnv({ tools, platform, arch, find }) };
}

export function formatBaseEnv(report) {
  return report.items.map(i => {
    if (i.ok) return `  ✓ ${i.label}`;
    const how = i.auto ? `能自动装，约 ${i.sizeMb}MB：soloyard env install` : (i.command ? `要手动装：${i.command}` : '要手动装');
    return `  ✗ ${i.label}：${i.why}。${how}`;
  }).join('\n');
}
