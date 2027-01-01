// What a task changed in the project, for the console: merged work from the project's branch, refused work from where it is kept.
import { ENVELOPE_FILENAME } from './envelope.mjs';
import { gitExec, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';

const MAX_FILES = 80;
const MAX_LINES = 600;
// Our own bookkeeping is not what anybody wants to look at.
const LIST = [`:(exclude)${ENVELOPE_FILENAME}`, ':(exclude)plan.md', ':(exclude)docs/tasks/done.md'];

// Refused work is kept on GitHub as blocked/<task>-<run>. Gives a local name for the newest one.
export async function fetchSubmitted(mirror, id, { sshKeyPath = null } = {}) {
  const env = { ...sshEnv(sshKeyPath), GIT_LFS_SKIP_SMUDGE: '1' };
  const remote = gitExec(mirror, ['remote', 'get-url', 'origin']).trim();
  const net = args => runWithNetworkFallbackAsync(extra => gitExecAsync(mirror, args, { env: { ...env, ...extra } }), remote);
  const refs = await net(['ls-remote', 'origin', `refs/heads/blocked/${id}-*`]);
  const last = refs.trim().split('\n').filter(Boolean).map(l => l.split('\t')[1])
    .sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop())).pop();
  if (!last) return '';
  await net(['fetch', '-q', 'origin', `+${last}:refs/fleet/submitted-${id}`]);
  return `refs/fleet/submitted-${id}`;
}

export function parseDiff(text) {
  const files = [];
  let file = null;
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { path: line.replace(/^diff --git "?a\/.*? "?b\//, '').replace(/"$/, ''), kind: 'changed', added: 0, removed: 0, lines: [] };
      inHunk = false;
      files.push(file);
    } else if (!file) {
      continue;
    } else if (!inHunk && line.startsWith('new file')) file.kind = 'added';
    else if (!inHunk && line.startsWith('deleted file')) file.kind = 'deleted';
    else if (!inHunk && line.startsWith('rename to ')) Object.assign(file, { kind: 'renamed', path: line.slice(10) });
    else if (!inHunk && /^(Binary files|GIT binary patch)/.test(line)) file.binary = true;
    else if (!inHunk && line.startsWith('+++ ')) { if (line !== '+++ /dev/null') file.path = line.slice(4).replace(/^"?b\//, '').replace(/["\t]+$/, ''); }
    else if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      [oldNo, newNo, inHunk] = [Number(m?.[1]), Number(m?.[2]), true];
      if (file.lines.length < MAX_LINES) file.lines.push({ t: '@' });
    } else if (inHunk && /^[ +-]/.test(line)) {
      const t = line[0];
      if (t === '+') file.added += 1;
      if (t === '-') file.removed += 1;
      if (file.lines.length < MAX_LINES) file.lines.push({ t, n: t === '-' ? oldNo : newNo, s: line.slice(1, 400) });
      else file.cut = true;
      if (t !== '+') oldNo += 1;
      if (t !== '-') newNo += 1;
    }
  }
  return files;
}

export async function taskChanges(mirror, { id, branch = 'dev', sshKeyPath = null, status = '' } = {}) {
  const tip = `refs/remotes/origin/${branch}`;
  const diff = (from, to) => gitExecAsync(mirror, ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-M', from, to, '--', '.', ...LIST]);
  // A merge holds everything of a round, also what the AI committed by itself. Work handed in by hand has no merge.
  const mine = subject => subject?.startsWith(`task(${id}):`) || (subject?.startsWith(`Merge task/${id}-`) && subject.includes(`(task #${id})`));
  const find = async (...how) => (await gitExecAsync(mirror, ['log', tip, ...how, '-F', `--grep=task(${id}):`, `--grep=(task #${id})`, '--format=%H%x09%s', '-n', '20'])).split('\n')
    .map(l => l.split('\t')).filter(([, subject]) => mine(subject)).map(([sha]) => sha).slice(0, 5);
  let commits = await find('--first-parent');
  if (!commits.length) commits = await find();
  let text = '';
  let merged = true;
  // Refused/open work that is newer than what got in is the round people are asking about.
  // Completed tasks are already merged into origin/<branch>, so skip the slow remote fetchSubmitted call.
  const time = async ref => Number(await gitExecAsync(mirror, ['log', '-1', '--format=%ct', ref]));
  let ref = '';
  if (!(commits.length && status === 'done')) {
    try { ref = await fetchSubmitted(mirror, id, { sshKeyPath }); } catch (err) { if (!commits.length) throw err; }
  }
  if (ref && commits.length && await time(ref) <= await time(commits[0])) ref = '';
  if (ref) {
    merged = false;
    text = await diff((await gitExecAsync(mirror, ['merge-base', tip, ref])).trim(), ref);
  } else {
    if (!commits.length) return { files: [], merged: false, rounds: 0 };
    for (const sha of commits) {
      text = await diff(`${sha}^1`, sha);
      // Sent back and done again: the newest delivery is the one to look at.
      if (text.trim()) break;
    }
  }
  const files = parseDiff(text);
  return { files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES), merged, rounds: commits.length };
}
