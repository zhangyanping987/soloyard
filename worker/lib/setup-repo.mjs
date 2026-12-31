// Sets a project up for merging finished work. Nothing is written until every file has been looked at:
// a file the project made or changed itself stops the whole install unless `force` is given.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitExec } from './git-engine.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const POLICY = '.agent-fleet/policy.json';
const RECORD = '.agent-fleet/installed.json';
const FILES = [
  ['merge-task.yml', '.github/workflows/merge-task.yml'],
  ['merge-gate.mjs', '.github/scripts/merge-gate.mjs'],
  ['merge-finish.mjs', '.github/scripts/merge-finish.mjs'],
];

// Git on Windows may check files out with other line ends; that is not a change.
const plain = text => text.replace(/\r\n/g, '\n');
const digest = text => createHash('sha256').update(plain(text)).digest('hex');

function branchExists(dir, branch) {
  return [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].some(ref => {
    try { gitExec(dir, ['rev-parse', '--verify', '--quiet', ref]); return true; } catch { return false; }
  });
}

function currentBranch(dir) {
  try { return gitExec(dir, ['symbolic-ref', '--short', 'HEAD']).trim(); } catch { return ''; }
}

// `dev` when the project has it, otherwise the branch it is on (a project with only `main` merges into `main`).
export function chooseTargetBranch(dir, { wanted = '', configured = '' } = {}) {
  const here = currentBranch(dir);
  const usable = b => branchExists(dir, b) || b === here;
  const asked = wanted || configured;
  if (asked) {
    // It goes into a workflow file and shell commands.
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(asked) || asked.includes('..')) throw new Error(`分支名不能用：${asked}`);
    if (usable(asked)) return asked;
    throw new Error(wanted
      ? `这个项目没有 ${wanted} 分支，先建好它，或换一个分支`
      : `${POLICY} 里写的是合并到 ${configured}，但这个项目没有这个分支。先建好它，或加上 --branch <分支> 指定`);
  }
  if (branchExists(dir, 'dev')) return 'dev';
  if (here) return here;
  throw new Error('认不出要合并到哪个分支，请加上 --branch <分支>');
}

export function detectTestCommand(dir) {
  const pkg = readJsonSafe(path.join(dir, 'package.json'), null);
  const script = String(pkg?.scripts?.test ?? '');
  if (!script || /no test specified/.test(script)) return [];
  const hasDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
  if (!hasDeps) return ['npm', 'test'];
  const lock = fs.existsSync(path.join(dir, 'package-lock.json'));
  return ['bash', '-c', `${lock ? 'npm ci' : 'npm install'} && npm test`];
}

// `mergeBy`: "computer" merges on `computer` and needs no files on GitHub; "github" uses GitHub Actions. Left out, a project
// keeps its way, and a new one gets the computer: that costs nothing.
export function setupRepo(dir, { templatesDir, branch: wanted = '', force = false, testCommand = [], mergeBy: asked = '', computer = '', prefer = 'computer' }) {
  const at = rel => path.join(dir, ...rel.split('/'));
  const oldPolicy = fs.existsSync(at(POLICY)) ? readJsonSafe(at(POLICY), null) : undefined;
  if (oldPolicy === null) throw new Error(`${POLICY} 读不出来，先改好它`);
  const branch = chooseTargetBranch(dir, { wanted, configured: oldPolicy?.targetBranch ?? '' });
  const record = readJsonSafe(at(RECORD), {})?.files ?? {};
  const mergeBy = asked || oldPolicy?.mergeBy || (computer && !fs.existsSync(at(FILES[0][1])) ? prefer : 'github');
  const byComputer = mergeBy === 'computer';
  const mergeComputer = (asked && computer) || oldPolicy?.mergeComputer || computer;
  if (byComputer && !mergeComputer) throw new Error('还不知道由哪台电脑合并');

  const plan = FILES.map(([name, rel]) => {
    let next = plain(fs.readFileSync(path.join(templatesDir, name), 'utf8'));
    if (name === 'merge-task.yml') next = next.replace(/^( {2}TARGET_BRANCH: ).*$/m, `$1'${branch}'`);
    const old = fs.existsSync(at(rel)) ? fs.readFileSync(at(rel), 'utf8') : null;
    // Left in place, the workflow would go on using up minutes.
    if (byComputer) next = null;
    const same = next === null ? old === null : old !== null && plain(old) === next;
    return { rel, next, old, same, foreign: old !== null && !same && record[rel] !== digest(old) };
  });
  const foreign = plan.filter(f => f.foreign).map(f => f.rel);
  if (foreign.length && !force) {
    const err = new Error(`这些文件已经有了，而且内容不一样，什么都没有改：\n${foreign.map(f => `  - ${f}`).join('\n')}\n先看看里面有没有自己的改动。确定要换，就在命令后面加 --force，旧文件会先备份`);
    throw Object.assign(err, { code: 'files_differ', files: foreign });
  }

  let backupDir = null;
  if (foreign.length) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupDir = path.resolve(dir, gitExec(dir, ['rev-parse', '--git-path', `agent-fleet-backup/${stamp}`]).trim());
    for (const f of plan.filter(x => x.foreign)) {
      const to = path.join(backupDir, ...f.rel.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.old);
    }
  }
  for (const f of plan.filter(x => !x.same)) {
    if (f.next === null) { fs.rmSync(at(f.rel)); continue; }
    fs.mkdirSync(path.dirname(at(f.rel)), { recursive: true });
    fs.writeFileSync(at(f.rel), f.next);
  }
  let policy = oldPolicy;
  // A project that has tests keeps needing them, even if the command is emptied by mistake later.
  if (!policy) policy = { ...readJsonSafe(path.join(templatesDir, 'policy.json'), {}), testCommand, ...(testCommand.length ? { requireTests: true } : {}) };
  const who = asked || byComputer || !oldPolicy || policy.mergeBy ? { mergeBy, ...(mergeComputer ? { mergeComputer } : {}) } : {};
  if (!oldPolicy || policy.targetBranch !== branch || Object.keys(who).some(k => policy[k] !== who[k])) {
    policy = { ...policy, ...who, targetBranch: branch };
    fs.mkdirSync(path.dirname(at(POLICY)), { recursive: true });
    writeJsonAtomic(at(POLICY), policy);
  }
  const files = Object.fromEntries(plan.filter(f => f.next !== null).map(f => [f.rel, digest(f.next)]));
  if (JSON.stringify(readJsonSafe(at(RECORD), {})?.files) !== JSON.stringify(files)) writeJsonAtomic(at(RECORD), { files });
  // The policy is the owner's; tests added later are only pointed out.
  const unusedTests = policy.testCommand?.length || !testCommand.length ? [] : testCommand;
  return { branch, policy, backupDir, unusedTests, changed: plan.filter(f => !f.same).map(f => f.rel) };
}
