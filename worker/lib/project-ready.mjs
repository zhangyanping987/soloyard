// What a project needs before AI can work in it: the branch the results go to, the task list, and the workflow that
// checks and merges finished work. Without the workflow nothing an AI does ever arrives, so the console offers to add it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureGitIdentity, explainGitError, gitExec, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { detectTestCommand, setupRepo } from './setup-repo.mjs';
import { cloneFiles, EMPTY_PLAN } from './tasks-cli.mjs';

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates');
const LOOK_AT = ['plan.md', 'README.md', 'package.json', 'package-lock.json', '.agent-fleet/', '.github/', 'docs/tasks/'];

// Any workflow that listens to the task branches counts: a project may merge in its own way.
const TASK_BRANCHES = String.raw`(^|[^A-Za-z0-9_./-])(refs/heads/)?task/([*'"]|$)`;

// The project's rules as its working branch has them; null without any.
export function readPolicy(mirrorPath, branch) {
  try { return JSON.parse(gitExec(mirrorPath, ['show', `refs/remotes/origin/${branch}:.agent-fleet/policy.json`])); } catch { return null; }
}

export function hasMergeWorkflow(mirrorPath, branch, file = '') {
  try {
    return Boolean(gitExec(mirrorPath, ['grep', '-l', '-E', TASK_BRANCHES, `refs/remotes/origin/${branch}`, '--', `.github/workflows${file ? `/${file}` : ''}`]).trim());
  } catch (err) {
    // 1 means nothing found and 128 a missing branch; anything else says nothing about the project.
    return ![1, 128].includes(err?.status ?? err?.code);
  }
}

async function prepareOnce({ repo, remoteUrl, branch, env, needsPlan, replace, mergeBy, computer, prefer }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-prepare-'));
  const net = (args, timeoutMs = 60_000) => runWithNetworkFallbackAsync(extra => gitExecAsync(dir, args, { env: { ...env, ...extra, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs }), remoteUrl);
  try {
    const heads = (await net(['ls-remote', '--symref', remoteUrl, 'HEAD', 'refs/heads/*'], 20_000)).split('\n');
    const names = heads.map(l => l.match(/^[0-9a-f]{40,64}\trefs\/heads\/(.+)$/)?.[1]).filter(Boolean);
    const main = heads.map(l => l.match(/^ref: refs\/heads\/(\S+)\tHEAD$/)?.[1]).find(Boolean);
    const isNew = !names.includes(branch);
    const from = isNew ? names.find(n => n === main) ?? names[0] : branch;
    if (from) {
      await runWithNetworkFallbackAsync(extra => cloneFiles({ remoteUrl, branch: from, env: { ...env, ...extra }, dir, files: LOOK_AT }), remoteUrl);
      if (isNew) gitExec(dir, ['checkout', '-q', '-b', branch]);
    } else {
      gitExec(dir, ['init', '-q']);
      gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
      gitExec(dir, ['remote', 'add', 'origin', remoteUrl]);
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${repo.split('/').pop()}\n`);
    }
    ensureGitIdentity(dir);
    if (needsPlan && !fs.existsSync(path.join(dir, 'plan.md'))) fs.writeFileSync(path.join(dir, 'plan.md'), EMPTY_PLAN);
    // A project that already merges into this branch keeps its way: its own workflow, or one installed by an earlier version.
    const flows = path.join(dir, '.github', 'workflows');
    const listens = (fs.existsSync(flows) ? fs.readdirSync(flows) : []).map(f => ({ f, text: fs.readFileSync(path.join(flows, f), 'utf8') }))
      .filter(({ text }) => text.split('\n').some(l => new RegExp(TASK_BRANCHES).test(l)));
    const own = listens.some(({ f }) => f !== 'merge-task.yml');
    const ours = listens.find(({ f }) => f === 'merge-task.yml');
    let setup = null;
    let kept = own;
    if (!own) {
      try {
        setup = setupRepo(dir, { templatesDir: TEMPLATES, branch, testCommand: detectTestCommand(dir), force: replace, mergeBy, computer, prefer });
      } catch (err) {
        if (err.code !== 'files_differ' || mergeBy === 'computer' || ours?.text.match(/^ {2}TARGET_BRANCH: *['"]?([^'"\s]+)/m)?.[1] !== branch) throw err;
        kept = true;
      }
    }
    gitExec(dir, ['add', '-A', '--sparse', '.']);
    const files = gitExec(dir, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
    if (files.length) gitExec(dir, ['commit', '-q', '-m', 'Set up Soloyard: task list, checks and merging']);
    // An empty repository gets its main branch too, so that the working branch does not become the public face.
    const targets = [...(files.length || isNew ? [`HEAD:refs/heads/${branch}`] : []), ...(!from && branch !== 'main' ? ['HEAD:refs/heads/main'] : [])];
    if (targets.length) await net(['push', '-q', 'origin', ...targets.reverse()]);
    return {
      branch, newBranch: isNew, files, testCommand: setup?.policy?.testCommand ?? [],
      mergeBy: setup?.policy?.mergeBy ?? 'github', mergeComputer: setup?.policy?.mergeComputer ?? '', ...(kept ? { kept } : {}),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function prepareProject({ repo, url = null, branch = 'dev', sshKeyPath = null, taskSource = 'markdown-plan', replace = false, mergeBy = '', computer = '', prefer = 'computer' }) {
  const opts = { repo, branch, remoteUrl: url || `https://github.com/${repo}.git`, env: sshEnv(sshKeyPath), replace, mergeBy, computer, prefer, needsPlan: taskSource === 'markdown-plan' };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prepareOnce(opts);
    } catch (err) {
      if (err.code === 'files_differ') {
        throw Object.assign(new Error(`${repo} 里已经有同名的文件，和要加的不一样：${err.files.map(f => f.split('/').pop()).join('、')}`), { code: err.code, files: err.files });
      }
      const raw = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (attempt < 3 && /non-fast-forward|fetch first|cannot lock ref/i.test(raw)) continue;
      throw new Error(explainGitError(err, { repo, branch, url: opts.remoteUrl }), { cause: err });
    }
  }
}
