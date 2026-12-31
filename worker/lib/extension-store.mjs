// Optional parts a person can add and remove with a button. Each lives in its own repository.
// The exact commit is written down here, so what gets installed is what was looked at together with this version:
// whatever is pushed to that repository later changes nothing until a new version of the program names it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENSIONS_DIR, MARKER, extensionError, extensionVersion, runningVersion } from './extensions.mjs';
import { gitExecAsync } from './git-engine.mjs';
import { fetchRef } from './upgrade.mjs';

export const CATALOG = Object.freeze([
  {
    id: 'signin',
    label: '每日签到',
    about: '把各个 AI 软件的每日签到放在一页：WorkBuddy 能自动签，别的到点提醒你自己点',
    risk: 'WorkBuddy 用你在它命令行里的登录自动签。平台可能把自动签到当成刷积分，扣掉积分或限制账号。只签自己的账号，数量别多',
    repo: 'https://github.com/zhangyanping987/soloyard-signin',
    commit: '3e7d280e0bc469eee1506f4d43d7b890704b4fcc',
    files: ['plugins.mjs', 'service.mjs', 'routes.mjs', 'view.js'],
  },
]);

let busy = false;

export function listExtensions({ catalog = CATALOG, root = EXTENSIONS_DIR } = {}) {
  return catalog.map(x => {
    const here = extensionVersion(x.id, root);
    return {
      id: x.id, label: x.label, about: x.about, risk: x.risk, repo: x.repo, commit: x.commit,
      state: !here ? 'none' : here === 'own' ? 'own' : here === x.commit ? 'installed' : 'old',
      needsRestart: here !== runningVersion(x.id),
      error: extensionError(x.id),
    };
  });
}

const checkSyntax = file => new Promise((resolve, reject) => {
  execFile(process.execPath, ['--check', file], { windowsHide: true }, err => (err ? reject(new Error('下载到的文件不完整')) : resolve()));
});

function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(ent => {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) return filesIn(full);
    if (!ent.isFile()) throw new Error('里面有不该有的链接文件');
    return [full];
  });
}

const drop = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

function known(id, catalog) {
  const x = catalog.find(e => e.id === id);
  if (!x) throw new Error('没有这个功能');
  return x;
}

async function alone(root, fn) {
  if (busy) throw new Error('正在装或卸另一个，等它弄完');
  busy = true;
  try {
    fs.mkdirSync(root, { recursive: true });
    // Left over from a computer that was switched off halfway.
    for (const n of fs.readdirSync(root)) if (n.startsWith('.tmp-')) drop(path.join(root, n));
    return await fn(fs.mkdtempSync(path.join(root, '.tmp-')));
  } finally {
    busy = false;
    try {
      for (const n of fs.readdirSync(root)) if (n.startsWith('.tmp-')) drop(path.join(root, n));
      if (!fs.readdirSync(root).length) fs.rmdirSync(root);
    } catch { /* cleared next time */ }
  }
}

// `seen` is the commit that was on screen when the person agreed.
export async function installExtension(id, { seen = '', catalog = CATALOG, root = EXTENSIONS_DIR, fetch = fetchRef } = {}) {
  const x = known(id, catalog);
  if (seen !== x.commit) throw new Error('内容变了，刷新后重新看一遍再装');
  if (extensionVersion(id, root) === 'own') throw new Error('这个功能是跟着程序来的，不用另外装');
  return alone(root, async tmp => {
    const fresh = path.join(tmp, 'new');
    fs.mkdirSync(fresh);
    await gitExecAsync(fresh, ['init', '-q']);
    await fetch(fresh, x.repo, x.commit);
    await gitExecAsync(fresh, ['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', 'FETCH_HEAD']);
    if ((await gitExecAsync(fresh, ['rev-parse', 'HEAD'])).trim() !== x.commit) throw new Error('下载到的内容和这一版要的不一样，没有装');
    drop(path.join(fresh, '.git'));
    const files = filesIn(fresh);
    if (x.files.some(f => !fs.existsSync(path.join(fresh, f)))) throw new Error('下载到的文件不完整');
    await Promise.all(files.filter(f => /\.m?js$/.test(f)).map(checkSyntax));
    fs.writeFileSync(path.join(fresh, MARKER), `${JSON.stringify({ commit: x.commit, repo: x.repo })}\n`);
    const dir = path.join(root, id);
    const old = path.join(tmp, 'old');
    if (fs.existsSync(dir)) fs.renameSync(dir, old);
    try { fs.renameSync(fresh, dir); } catch (err) {
      if (fs.existsSync(old)) fs.renameSync(old, dir);
      throw err;
    }
  });
}

export async function removeExtension(id, { catalog = CATALOG, root = EXTENSIONS_DIR } = {}) {
  known(id, catalog);
  const here = extensionVersion(id, root);
  if (!here) return;
  if (here === 'own') throw new Error('这个功能是跟着程序来的，不能在这里卸载');
  await alone(root, async tmp => { fs.renameSync(path.join(root, id), path.join(tmp, 'old')); });
}
