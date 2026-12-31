// A project can name one command that gets its folder ready before an AI starts, such as `npm ci`.
// It runs again only when the command or the lists of dependencies change: the folder is kept between tasks.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitExec } from './git-engine.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const LISTS = [
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'requirements.txt', 'pyproject.toml', 'uv.lock', 'poetry.lock',
  'go.sum', 'Cargo.lock', 'Gemfile.lock', 'composer.lock',
];

function stampOf(workspaceDir, command) {
  const h = crypto.createHash('sha256').update(JSON.stringify(command));
  for (const f of LISTS) {
    try { h.update(`\n${f}\n`).update(fs.readFileSync(path.join(workspaceDir, f))); } catch { /* not in this project */ }
  }
  // A folder made anew has lost what was installed in it.
  try { h.update(String(fs.statSync(path.join(workspaceDir, '.git')).birthtimeMs)); } catch { /* same as missing */ }
  return h.digest('hex');
}

// Folders git does not follow: what a setup command installs, such as node_modules/.
function looseFolders(workspaceDir, ignored) {
  try {
    return gitExec(workspaceDir, ['ls-files', '-z', '--others', '--exclude-standard', '--directory', ...(ignored ? ['--ignored'] : [])])
      .split('\0').filter(f => f.endsWith('/'));
  } catch { return []; }
}

// Installed folders are not the AI's work. Without this, a project whose .gitignore does not name them would get them committed.
function keepOutOfCommits(workspaceDir, folders) {
  if (!folders.length) return;
  const file = path.resolve(workspaceDir, gitExec(workspaceDir, ['rev-parse', '--git-path', 'info/exclude']).trim());
  let now = '';
  try { now = fs.readFileSync(file, 'utf8'); } catch { /* git makes it only sometimes */ }
  const lines = folders.map(f => `/${f.replace(/[\\*?[\]!# ]/g, '\\$&')}`).filter(l => !now.split('\n').includes(l));
  if (!lines.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${now && !now.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`);
}

// `run` starts the command and resolves to { code, stdout, stderr, timedOut }.
export async function setupWorkspace({ dataDir, workspaceDir, command, run }) {
  if (!Array.isArray(command) || !command.length) return { ran: false, ok: true };
  const file = path.join(dataDir, 'workspace-setup.json');
  const last = readJsonSafe(file, {})?.[workspaceDir];
  if (last?.stamp === stampOf(workspaceDir, command) && last.made.every(f => fs.existsSync(path.join(workspaceDir, f)))) return { ran: false, ok: true };
  const before = new Set([...looseFolders(workspaceDir, false), ...looseFolders(workspaceDir, true)]);
  const res = await run(command);
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  const fresh = looseFolders(workspaceDir, false).filter(f => !before.has(f));
  keepOutOfCommits(workspaceDir, fresh);
  if (res.code !== 0 || res.timedOut) return { ran: true, ok: false, timedOut: Boolean(res.timedOut), output, tail: output.slice(-600) };
  const made = [...new Set([...fresh, ...looseFolders(workspaceDir, true).filter(f => !before.has(f)), ...(last?.made ?? [])])].filter(f => fs.existsSync(path.join(workspaceDir, f)));
  writeJsonAtomic(file, { ...readJsonSafe(file, {}), [workspaceDir]: { stamp: stampOf(workspaceDir, command), made } });
  return { ran: true, ok: true, output };
}
