// Tests and merges finished work on this computer. The same rules as templates/merge-task.yml, which does it on GitHub:
// the policy and the task list come from the target branch, and one push both merges and gives the task's claim back.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { evaluateMergeGate, heldByRules } from '../../templates/merge-gate.mjs';
import { applyVerifyResult, claimIsFor, markBlocked, planRefusal, targetMoved, updatePlanRow } from '../../templates/merge-finish.mjs';
import { ENVELOPE_FILENAME, withoutLocalPaths } from './envelope.mjs';
import { scrubKeys } from './feedback.mjs';
import { gitExecAsync, readClaim, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { removeTempDir } from './platform.mjs';

const POLICY = '.agent-fleet/policy.json';
const TASK_BRANCH = /^task\/\d+-e\d+$/;
const ID = ['-c', 'user.name=agent-fleet-merger[bot]', '-c', 'user.email=agent-fleet-merger[bot]@users.noreply.github.com'];
const REFUSED = /\[(remote )?rejected\]|stale info|non-fast-forward|fetch first|atomic push failed|failed to update ref|cannot lock ref/i;
const errText = err => `${err?.stderr ?? ''} ${err?.message ?? ''}`;

const net = (mirror, args, { url, sshKeyPath = null, cwd = mirror, timeoutMs = 120_000 }) => runWithNetworkFallbackAsync(
  extra => gitExecAsync(cwd, args, { env: { ...sshEnv(sshKeyPath), ...extra, GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs }), url);

// Finished work that waits to be merged: [{ branch, sha }]. A branch whose task nobody holds is only a leftover.
export async function listFinishedWork(mirror, { url, sshKeyPath = null }) {
  const out = await net(mirror, ['ls-remote', 'origin', 'refs/heads/task/*', 'refs/claims/*'], { url, sshKeyPath, timeoutMs: 30_000 });
  const held = new Set([...out.matchAll(/\trefs\/claims\/(\d+)$/gm)].map(m => m[1]));
  return out.split('\n').map(l => /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(l.trim())).filter(m => m && TASK_BRANCH.test(m[2]) && held.has(/\d+/.exec(m[2])[0]))
    .map(([, sha, branch]) => ({ branch, sha }));
}

// The end of what the tests printed, fit for the repository's history.
function testTail(raw, folders) {
  const text = withoutLocalPaths(scrubKeys(String(raw ?? '').replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '')), folders)
    .replaceAll(os.homedir(), '~').replace(/(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^\s/\\:]+/g, '~')
    // Other code looks these up in commit messages.
    .replace(/task\(/g, 'task (').replace(/\[run:/g, '[run ');
  return text.split(/\r?\n|\r/).map(line => line.replace(/[\u0000-\u001f\u007f]/g, ' ').trimEnd()).filter(Boolean).slice(-8).join('\n').slice(-600);
}

// Kept with the merge, where the reviewer on another computer can read it (review-executor.mjs).
export const TESTS_LINE = {
  passed: '合并前测试：已跑过并通过',
  skipped: '合并前测试：没有重跑（没配置测试命令，或设置为只看本地结果）',
  outdated: '合并前测试：通过过一次，之后别人的改动先合并了，合在一起没有再测',
};

// `runTests({ dir, command })` answers { code, timedOut } or { cannot: 'why' } when this computer lacks what the tests need.
// `mine()` says whether merging is still this computer's job, by the target branch as last fetched.
// Resolves to { result, task, why }: merged | blocked | sent_back | late | gone | cannot_test | again (nothing was written; start over
// with the project's new rules). Throws when GitHub is out of reach.
export async function mergeFinishedWork({
  mirror, url, target, branch, sha, workRoot, runTests, sshKeyPath = null, hmacSecret = '', id = Date.now(), onStep = () => {}, mine = () => true, pc = '',
}) {
  const at = { url, sshKeyPath };
  fs.mkdirSync(workRoot, { recursive: true });
  // The project's own Git hooks must not run here.
  const git = (cwd, ...args) => gitExecAsync(cwd, ['-c', `core.hooksPath=${path.join(workRoot, 'no-hooks')}`, ...ID, ...args], { env: { GIT_LFS_SKIP_SMUDGE: '1' } });
  const ref = `refs/fleet/merge/${branch}`;
  const targetRef = `refs/remotes/origin/${target}`;
  const fetchTarget = async () => {
    await net(mirror, ['fetch', '-q', 'origin', `+refs/heads/${target}:${targetRef}`], at);
    return (await git(mirror, 'rev-parse', targetRef)).trim();
  };
  const show = async (rev, file) => { try { return await git(mirror, 'show', `${rev}:${file}`); } catch { return null; } };
  let trees = 0;
  const inTree = async (rev, fn) => {
    const dir = path.join(workRoot, `${id}-${trees += 1}`);
    await git(mirror, 'worktree', 'add', '-q', '--detach', dir, rev);
    try { return await fn(dir); } finally {
      await git(mirror, 'worktree', 'remove', '--force', dir).catch(() => {});
      removeTempDir(dir);
      await git(mirror, 'worktree', 'prune').catch(() => {});
    }
  };
  const dropBranch = () => net(mirror, ['push', '-q', `--force-with-lease=refs/heads/${branch}:${sha}`, 'origin', `:refs/heads/${branch}`], at).catch(() => {});
  // A second copy under another name first: a redo may need the branch name itself.
  const putAside = async name => {
    await net(mirror, ['push', '-q', 'origin', `${sha}:refs/heads/${name}`], at);
    await dropBranch();
  };

  try {
    try {
      await net(mirror, ['fetch', '-q', 'origin', `+refs/heads/${branch}:${ref}`], at);
    } catch (err) {
      if (/couldn't find remote ref/i.test(errText(err))) return { result: 'gone' };
      throw err;
    }
    if ((await git(mirror, 'rev-parse', ref)).trim() !== sha) return { result: 'gone' };
    let base = await fetchTarget();

    let envelope;
    let policy;
    try { envelope = JSON.parse(await show(sha, ENVELOPE_FILENAME)); } catch { envelope = null; }
    const rules = await show(base, POLICY);
    try { policy = JSON.parse(rules); } catch { policy = null; }
    const again = task => ({ result: 'again', task, why: '项目的合并规则刚改过，按新规则重新来' });
    if (!mine()) return again(Number(/\d+/.exec(branch)[0]));
    if (!policy) return { result: 'cannot_test', task: Number(/\d+/.exec(branch)[0]), why: `${POLICY} 读不出来` };
    if (!envelope || !Number.isSafeInteger(Number(envelope.task))) {
      await putAside(`late/${branch.slice(5)}-${id}`);
      return { result: 'late', task: Number(/\d+/.exec(branch)[0]), why: '没有交接单' };
    }
    const task = Number(envelope.task);
    if (policy.requireEnvelopeSignature === true && !hmacSecret) return { result: 'cannot_test', task, why: '项目要求核对签名，但这台电脑没有核对用的密钥' };
    const claimRef = `refs/claims/${task}`;
    // Asked again before every write: while the tests ran, the task can have gone to another run.
    const claimNow = async () => {
      const c = await readClaim(mirror, task, { sshKeyPath });
      return { sha: c.sha, claim: c.claim, ours: Boolean(c.exists) && claimIsFor(c.claim, envelope) };
    };
    const first = await claimNow();
    const late = async (why = '任务已经换人做了') => {
      const merged = await git(mirror, 'merge-base', '--is-ancestor', sha, await fetchTarget()).then(() => true, () => false);
      if (merged) { await dropBranch(); return { result: 'gone', task }; } // GitHub was faster
      await putAside(`late/${task}-${id}`);
      return { result: 'late', task, why };
    };

    const changes = (await git(mirror, 'diff', '--no-renames', '--name-status', `${base}...${sha}`)).trim().split('\n').filter(Boolean)
      .map(l => { const [st, file] = l.split('\t'); return { status: st[0], path: file }; });
    const diffBytes = await git(mirror, 'diff', `${base}...${sha}`).then(t => Buffer.byteLength(t), () => Infinity);
    const gate = evaluateMergeGate({ envelope, policy, currentClaim: first.claim, branchName: branch, changes, diffBytes, hmacSecret, targetBranch: target });
    if (!gate.ok && !gate.trusted) return await late(gate.reasons.slice(0, 3).join('；'));
    if (!gate.ok) envelope = heldByRules(envelope, gate);

    let proof = null; // { command, tail } of the last test run that passed
    // What gets tested is what would be merged: this work together with everything merged before it.
    const verify = async () => {
      if (!['done', 'partial'].includes(envelope.status)) return null;
      const command = policy.verifyMode === 'ci_lint_plus_local_attest' ? [] : (policy.testCommand ?? []).map(String);
      const out = await inTree(sha, async dir => {
        try { await git(dir, 'merge', '-q', '--no-edit', base); } catch { return { result: 'success', tests: 'conflict' }; }
        if (!command.length) return { result: 'success', tests: 'skipped' };
        onStep('testing', task);
        const r = await runTests({ dir, command });
        if (r.cannot) return r;
        const tail = testTail(r.tail, [dir]);
        if (r.code === 0) proof = { command: command.join(' '), tail };
        return r.code === 0 ? { result: 'success', tests: 'passed' } : { result: r.timedOut ? 'cancelled' : 'failure', tail };
      });
      if (!out.cannot) envelope = applyVerifyResult(envelope, { ...out, policy, where: '合并前' });
      return out;
    };
    const tested = await verify();
    if (tested?.cannot) return { result: 'cannot_test', task, why: tested.cannot };

    const about = () => {
      const line = TESTS_LINE[envelope.ciTests];
      if (!line) return [];
      const ran = envelope.ciTests === 'skipped' || !proof ? [] : [`命令：${testTail(proof.command, [])}`, ...(proof.tail ? ['输出末尾：', proof.tail] : [])];
      return ['-m', [line, ...(pc ? [`电脑：${pc}`] : []), ...ran].join('\n')];
    };

    let sentBack = false;
    // Writes the task's row; `code` brings the work along. False when somebody else was faster, to be tried again.
    const write = async (clean, claimSha, kept = '') => inTree(base, async dir => {
      if (clean) {
        try {
          await git(dir, 'merge', '-q', '--no-ff', clean, '-m', `Merge ${branch} (task #${task}) [auto-merge]`, ...about());
        } catch { return 'conflict'; }
      }
      const planFile = path.join(dir, 'plan.md');
      const row = fs.existsSync(planFile) ? updatePlanRow(fs.readFileSync(planFile, 'utf8'), envelope) : { changed: false };
      sentBack = Boolean(row.sentBack);
      if (row.changed) {
        fs.writeFileSync(planFile, row.text);
        await git(dir, 'add', 'plan.md');
        await git(dir, 'commit', '-q', '-m', `docs(plan): ${row.sentBack ? `send task #${task} back` : `mark task #${task} ${clean ? 'complete' : 'blocked'}`} [auto-merge]`);
      }
      const refs = [...(clean || row.changed ? [`HEAD:refs/heads/${target}`] : []), ...(claimSha ? [`:${claimRef}`] : []), ...(kept ? [`${sha}:refs/heads/${kept}`] : [])];
      if (!refs.length) return true;
      try {
        await net(mirror, ['-c', `core.hooksPath=${path.join(workRoot, 'no-hooks')}`, 'push', '-q', '--atomic', ...(claimSha ? [`--force-with-lease=${claimRef}:${claimSha}`] : []), 'origin', ...refs], { ...at, cwd: dir });
        return true;
      } catch (err) {
        if (REFUSED.test(errText(err))) return false;
        throw err;
      }
    });

    let clean = '';
    let retests = 0;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const held = first.sha ? await claimNow() : { sha: null };
      if (first.sha && !held.ours) return await late();
      const before = base;
      base = await fetchTarget();
      // Other tests, other limits or another computer: what was found out by the old rules says nothing any more.
      if (await show(base, POLICY) !== rules || !mine()) return again(task);
      if (['done', 'partial'].includes(envelope.status)) {
        const why = planRefusal(await show(base, 'plan.md') ?? '', envelope);
        if (why) envelope = markBlocked(envelope, why);
        else if (before !== base && (await git(mirror, 'diff', '--name-only', before, base, '--', '.', ':(exclude)plan.md')).trim()) {
          // Others merged meanwhile: test the two together, but not for ever.
          if ((retests += 1) <= 3) {
            const retested = await verify();
            if (retested?.cannot) return { result: 'cannot_test', task, why: retested.cannot };
          } else envelope = targetMoved(envelope, policy);
        }
      }
      if (['done', 'partial'].includes(envelope.status)) {
        clean ||= await inTree(sha, async dir => {
          await git(dir, 'rm', '-q', '-f', ENVELOPE_FILENAME);
          await git(dir, 'commit', '-q', '-m', `chore: strip handover envelope for task #${task} [auto-merge]`);
          return (await git(dir, 'rev-parse', 'HEAD')).trim();
        });
        const done = await write(clean, held.sha);
        if (done === true) {
          await dropBranch();
          return { result: 'merged', task, tests: envelope.ciTests };
        }
        if (done === 'conflict') envelope = markBlocked(envelope, '和别人刚合并的改动冲突，没有合并');
      }
      if (envelope.status === 'blocked' || !['done', 'partial'].includes(envelope.status)) {
        // The copy goes in the same push: when that is refused, the rules may have changed and the work is still to be tested.
        if (await write('', held.sha, `blocked/${task}-${id}`) === true) {
          await dropBranch();
          return sentBack ? { result: 'sent_back', task, why: envelope.retry.why } : { result: 'blocked', task, why: envelope.headline };
        }
      }
      await new Promise(r => setTimeout(r, 500 * attempt));
    }
    throw new Error(`task #${task}: could not write to ${target} after 8 attempts`);
  } finally {
    await git(mirror, 'update-ref', '-d', ref).catch(() => {});
  }
}
