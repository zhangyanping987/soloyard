// Programs left open in a role's working folder. They keep the folder from being moved aside (Windows refuses),
// so the next task cannot start. Closing someone's program loses what was not saved: when in doubt, leave it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIST_TIMEOUT_MS = 8_000;
// Never closed, whatever folder they show: the desktop itself and the system.
const NEVER = new Set(['explorer.exe', 'dwm.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe', 'services.exe', 'svchost.exe', 'lsass.exe',
  'sihost.exe', 'finder', 'dock', 'windowserver', 'loginwindow', 'launchd', 'init', 'systemd', 'sshd', 'gnome-shell', 'plasmashell']);

const norm = (p, win) => {
  const s = win ? String(p).replace(/\\/g, '/').toLowerCase() : String(p);
  return s.replace(/\/+$/, '');
};

// Whether `file` is `dir` or lies below it. Whole folder names only: `x-dev-1` is not inside `x-dev-10`.
export function isInside(dir, file, { win = process.platform === 'win32' } = {}) {
  const d = norm(dir, win);
  const f = norm(file, win);
  // A parent hop can leave the workspace, especially through a symlink.
  if (f.split('/').includes('..')) return false;
  return Boolean(d && f) && (f === d || f.startsWith(`${d}/`));
}

// One Windows command line into its arguments, quotes removed.
export const splitCommandLine = line => (String(line ?? '').match(/(?:"[^"]*"?|[^\s"])+/g) ?? []).map(a => a.replace(/"/g, ''));

// Only an argument that *is* a path in the folder counts, not one that merely mentions it in its text.
const argInside = (dir, arg, opts) => isInside(dir, arg, opts) || (arg.includes('=') && isInside(dir, arg.slice(arg.indexOf('=') + 1), opts));

// A folder this wide would take in half the computer.
export function folderTooWide(dir, home = os.homedir()) {
  const full = path.resolve(dir);
  return full === path.parse(full).root || isInside(full, path.resolve(home)) || full.split(path.sep).filter(Boolean).length < 2;
}

// Which of the listed programs are open in one of `dirs`. With `windows` ([[from, to], …]), only the ones a run
// itself can have started: begun inside one of them, and nobody's own.
export function programsAmong(list, dirs, { win = process.platform === 'win32', windows = null, self = process.pid, skip = [] } = {}) {
  const byPid = new Map(list.map(p => [p.pid, p]));
  const mine = new Set([...skip, self]);
  for (let p = byPid.get(self); p?.ppid && !mine.has(p.ppid); p = byPid.get(p.ppid)) mine.add(p.ppid);
  const opts = { win };
  // Whether a person opened it, or something a person opened did: typed into a terminal, or started from the desktop.
  const personal = p => {
    for (let q = p, seen = new Set(); q && !mine.has(q.pid) && !seen.has(q.pid); q = byPid.get(q.ppid)) {
      seen.add(q.pid);
      if (q.tty || String(byPid.get(q.ppid)?.name ?? '').toLowerCase() === 'explorer.exe') return true;
    }
    return false;
  };
  return list.filter(p => {
    if (!(p.pid > 4) || mine.has(p.pid) || NEVER.has(String(p.name ?? '').toLowerCase())) return false;
    if (windows) {
      if (!p.startedAt || !windows.some(([from, to]) => p.startedAt >= from && p.startedAt <= to)) return false;
      if (personal(p)) return false;
    }
    return dirs.some(dir => (p.exe && isInside(dir, p.exe, opts))
      || (p.cwd && isInside(dir, p.cwd, opts))
      || (p.args ?? []).some(a => argInside(dir, a, opts)));
  }).map(p => ({ pid: p.pid, name: p.name, startedAt: p.startedAt ?? 0 }));
}

// What the PowerShell listing below prints.
export function parseWindowsList(text) {
  let rows;
  try { rows = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return []; }
  return (Array.isArray(rows) ? rows : [rows]).filter(r => Number.isInteger(r?.ProcessId)).map(r => ({
    pid: r.ProcessId,
    ppid: r.ParentProcessId,
    name: r.Name ?? '',
    exe: r.ExecutablePath ?? '',
    args: splitCommandLine(r.CommandLine),
    startedAt: Date.parse(r.Started ?? '') || 0,
  }));
}

const WINDOWS_LIST = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,'
  + '@{n="Started";e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString("o")}}} | ConvertTo-Json -Compress';

// The listing command itself is returned as `lister`, so that it is never taken for a program in the folder.
const run = (cmd, args) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { timeout: LIST_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
    (err, stdout) => (err && !stdout ? reject(err) : resolve({ stdout, lister: child.pid })));
});

const link = file => { try { return fs.readlinkSync(file).replace(/ \(deleted\)$/, ''); } catch { return ''; } };

function linuxList() {
  const uptime = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  const boot = Date.now() - uptime * 1000;
  return fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)).flatMap(n => {
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
      // The name sits in brackets and may hold spaces; the numbers start after it.
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (rest[0] === 'Z') return [];
      const exe = link(`/proc/${n}/exe`);
      return [{
        pid: Number(n),
        ppid: Number(rest[1]),
        tty: Number(rest[4]) !== 0,
        name: exe ? path.basename(exe) : stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
        exe,
        cwd: link(`/proc/${n}/cwd`),
        args: fs.readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').filter(Boolean),
        // Linux counts in hundredths of a second since the computer started.
        startedAt: Math.round(boot + Number(rest[19]) * 10),
      }];
    } catch {
      return []; // gone meanwhile
    }
  });
}

async function macList() {
  const { stdout, lister } = await run('ps', ['-axo', 'pid=,ppid=,tty=,lstart=,command=']);
  const cwds = new Map();
  let pid = 0;
  const open = await run('lsof', ['-a', '-d', 'cwd', '-Fpn']).catch(() => ({ stdout: '' }));
  for (const line of open.stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n') cwds.set(pid, line.slice(1));
  }
  const list = stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) return [];
    const args = m[5].split(' ');
    return [{ pid: Number(m[1]), ppid: Number(m[2]), tty: !m[3].startsWith('?'), name: path.basename(args[0]), exe: args[0], cwd: cwds.get(Number(m[1])) ?? '', args, startedAt: Date.parse(m[4]) || 0 }];
  });
  return { list, skip: [lister] };
}

// null when the computer cannot be asked; callers then go on as if nothing was found.
export async function listProcesses() {
  try {
    if (process.platform === 'linux') return { list: linuxList(), skip: [] };
    if (process.platform === 'darwin') return await macList();
    if (process.platform !== 'win32') return null;
    const { stdout, lister } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST]);
    return { list: parseWindowsList(stdout), skip: [lister] };
  } catch {
    return null;
  }
}

export async function programsIn(dir, { windows = null, listFn = listProcesses } = {}) {
  if (!dir || folderTooWide(dir)) return [];
  // Check both the configured path and its target before looking at any processes.
  let real;
  try {
    real = fs.realpathSync.native(dir);
    if (folderTooWide(real, fs.realpathSync.native(os.homedir()))) return [];
  } catch {
    // An unresolved folder is not enough evidence to close a program.
    return [];
  }
  const all = await listFn();
  if (!all) return [];
  return programsAmong(all.list, [...new Set([dir, real])], { windows, skip: all.skip });
}

// The same program still running: process numbers are reused, so the start time has to fit too.
export const sameProgram = (a, b) => a.pid === b.pid && Math.abs((a.startedAt ?? 0) - (b.startedAt ?? 0)) < 1500;

export async function stillRunning(programs, { listFn = listProcesses } = {}) {
  const all = await listFn();
  return all ? programs.filter(p => all.list.some(q => sameProgram(p, q))) : [];
}

// Closes exactly these, not what they started: that may be someone's own. Returns the ones that are gone.
export async function closePrograms(programs, { listFn = listProcesses, graceMs = 2_000 } = {}) {
  const signal = (list, how) => { for (const p of list) { try { process.kill(p.pid, how); } catch { /* gone, or not ours to close */ } } };
  if (!programs.length) return [];
  const found = await stillRunning(programs, { listFn });
  if (!found.length) return [];
  signal(found, 'SIGTERM');
  await new Promise(resolve => setTimeout(resolve, graceMs));
  let left = await stillRunning(found, { listFn });
  if (left.length) {
    signal(left, 'SIGKILL');
    await new Promise(resolve => setTimeout(resolve, 200));
    left = await stillRunning(left, { listFn });
  }
  return found.filter(p => !left.includes(p));
}

export const inUseText = programs => `它的工作文件夹被 ${[...new Set(programs.map(p => p.name))].join('、')} 占着，关掉才能开工`;
