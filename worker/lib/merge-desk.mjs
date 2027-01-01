// Watches for finished work and merges it on this computer, when the project asks for that (`mergeBy: "computer"` in its
// policy) or when GitHub was meant to do it and does not start, e.g. because the month's free minutes are used up.
import path from 'node:path';
import { hasMergeWorkflow, readPolicy } from './project-ready.mjs';
import { ensureMirror, gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';
import { resolveActiveGithubToken } from './github-auth.mjs';
import { listFinishedWork, mergeFinishedWork } from './local-merge.mjs';
import { resolveEffectiveNodeRole } from './config-store.mjs';
import { parseStoreUrl } from './code-link.mjs';
import { CLI_SANDBOX_STATE_MAP, sanitizeEnv, spawnProcess, wrapSandbox } from './platform.mjs';
import { withoutAiKeys } from './plugins.mjs';
import { scrubKeys } from './feedback.mjs';

const MIN = 60_000;
const OFTEN = 25_000;
const SELDOM = 2 * MIN;
const shortName = repo => repo.split('/').pop();

// What became of the check that GitHub should have run for this commit: running | not_started | none | ended | unknown
export async function githubRunState({ repo, sha, dataDir, fetchFn = fetch, findToken = resolveActiveGithubToken }) {
  const login = await findToken({ dataDir });
  if (!login?.token) return 'unknown';
  const get = async p => {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/actions/${p}`, {
      headers: { Authorization: `Bearer ${login.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'agent-fleet' },
      signal: AbortSignal.timeout(12_000),
    });
    return res.status === 200 ? res.json() : null;
  };
  const found = await get(`runs?head_sha=${sha}&per_page=10`);
  if (!Array.isArray(found?.workflow_runs)) return 'unknown';
  const run = found.workflow_runs.find(r => /merge-task\.yml/.test(r.path ?? ''));
  if (!run) return 'none';
  if (run.status !== 'completed') return 'running';
  if (run.conclusion === 'startup_failure') return 'not_started';
  if (run.conclusion !== 'failure') return 'ended';
  const jobs = (await get(`runs/${run.id}/jobs`))?.jobs;
  if (!Array.isArray(jobs)) return 'unknown';
  // Without minutes left the jobs "fail" within seconds and never get a machine or a single step.
  return jobs.every(j => ['failure', 'skipped', 'cancelled'].includes(j.conclusion) && !j.steps?.length) ? 'not_started' : 'ended';
}

export class MergeDesk {
  constructor(runner, { runState = githubRunState, now = () => Date.now() } = {}) {
    Object.assign(this, { runner, runState, now });
    this.lastLook = new Map(); // repo -> ms
    this.waiting = new Map(); // repo -> Map(branch@sha -> { since, why })
    this.notBefore = new Map(); // branch@sha -> ms, for work whose tests cannot run here right now
    this.tookOver = new Map(); // repo -> ms
    this.by = new Map(); // repo -> { onGithub, computer }: who merges it, '' when GitHub does
    this.busy = null;
  }

  start(everyMs = 30_000) {
    this.timer = setInterval(() => this.check().catch(() => {}), everyMs);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.stopTests?.(); }

  _projects() {
    const { projects = [], mergeFor = [] } = this.runner.config;
    return [...projects, ...mergeFor.filter(m => !projects.some(p => p.repo === m.repo))];
  }

  // merge: it is this computer's job. backup: GitHub's, and this one steps in. watch: another computer's.
  _duty(project, mirror) {
    const { config } = this.runner;
    const branch = project.branch ?? 'dev';
    const policy = readPolicy(mirror, branch);
    const main = resolveEffectiveNodeRole(config) !== 'worker';
    if (!policy || project.ownMerging === true) return { duty: 'none' };
    if (policy.mergeBy === 'computer') return { duty: policy.mergeComputer === config.pc ? 'merge' : main ? 'watch' : 'none', policy };
    if (!(policy.mergeComputer ? policy.mergeComputer === config.pc : main)) return { duty: 'none' };
    return { duty: hasMergeWorkflow(mirror, branch, 'merge-task.yml') ? 'backup' : 'none', policy };
  }

  // One at a time: tests can be heavy. A call that comes in between is answered by one more round.
  check(repo = null, { now = false } = {}) {
    if (now) for (const p of this._projects()) if (!repo || p.repo === repo) this.lastLook.delete(p.repo);
    if (this.busy) { this.again = this.again || now; return this.busy; }
    this.busy = (async () => {
      do {
        this.again = false;
        for (const p of this._projects()) await this._look(p).catch(err => this._failed(p.repo, err));
      } while (this.again);
    })().finally(() => { this.busy = null; });
    return this.busy;
  }

  _failed(repo, err) {
    const why = String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200);
    for (const w of this.waiting.get(repo)?.values() ?? []) w.why = why;
    if (this.waiting.get(repo)?.size) this.runner._writeAudit({ event: 'merge_error', repo, error: why });
  }

  async _look(project) {
    const { runner } = this;
    const { repo } = project;
    const branch = project.branch ?? 'dev';
    const url = runner._repoUrl(project);
    if (runner.waitsForUnlock(project, url)) return;
    const at = { url, sshKeyPath: project.sshKeyPath ?? null };
    const mirror = await ensureMirror(runner.mirrorsDir, repo, url, at);
    const refresh = () => runWithNetworkFallbackAsync(extra => gitExecAsync(mirror, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { env: { ...sshEnv(at.sshKeyPath), ...extra } }), url);
    if (!runner.config.projects?.includes(project) && !readPolicy(mirror, branch)) await refresh();
    let { duty, policy } = this._duty(project, mirror);
    this.by.set(repo, { onGithub: !parseStoreUrl(url), computer: policy?.mergeBy === 'computer' ? policy.mergeComputer ?? '' : '' });
    if (duty === 'none') { this.waiting.delete(repo); return; }
    if (this.now() - (this.lastLook.get(repo) ?? 0) < (duty === 'merge' ? OFTEN : SELDOM)) return;
    this.lastLook.set(repo, this.now());

    const work = await listFinishedWork(mirror, at);
    const before = this.waiting.get(repo);
    const waiting = new Map(work.map(w => [`${w.branch}@${w.sha}`, before?.get(`${w.branch}@${w.sha}`) ?? { since: this.now() }]));
    this.waiting.set(repo, waiting);
    if (!work.length) return;
    await refresh(); // whose job it is can have changed
    const fresh = this._duty(project, mirror);
    duty = fresh.duty;
    if (!['merge', 'backup'].includes(duty)) return;

    for (const w of work) {
      const key = `${w.branch}@${w.sha}`;
      const seen = waiting.get(key);
      if (this.now() < (this.notBefore.get(key) ?? 0)) continue;
      if (duty === 'backup') {
        const waited = this.now() - seen.since;
        if (waited < 1.5 * MIN) continue;
        const state = await this.runState({ repo, sha: w.sha, dataDir: runner.dataDir });
        if (state !== 'not_started' && !(state === 'none' && waited > 10 * MIN)) continue;
        seen.stopped = state === 'not_started';
      }
      const done = await this._merge({ project, mirror, at, branch, work: w, key, seen, by: duty });
      if (done && seen.stopped) this.tookOver.set(repo, this.now());
    }
  }

  async _merge({ project, mirror, at, branch, work, key, seen, by }) {
    const { runner } = this;
    const hmacSecret = process.env.ENVELOPE_HMAC_SECRET || runner.config.envelopeHmacSecret || '';
    let tail = '';
    let out;
    try {
      out = await mergeFinishedWork({
        ...at, mirror, pc: runner.config.pc, target: branch, branch: work.branch, sha: work.sha, hmacSecret,
        mine: () => this._duty(project, mirror).duty === by,
        workRoot: path.join(runner.dataDir, 'merging'), runTests: async t => { const r = await this._runTests(t); tail = r.tail ?? ''; return r; },
      });
    } catch (err) {
      seen.why = String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200);
      runner._writeAudit({ event: 'merge_error', repo: project.repo, branch: work.branch, error: seen.why });
      return;
    }
    runner._writeAudit({ event: 'local_merge', repo: project.repo, branch: work.branch, by, ...out, ...(out.result === 'merged' ? {} : { tail }) });
    if (out.result === 'sent_back') runner._writeAudit({ event: 'sent_back', repo: project.repo, task: out.task, note: out.why });
    if (out.result === 'again') { this.lastLook.delete(project.repo); return; }
    if (out.result === 'cannot_test') {
      Object.assign(seen, { cannot: out.why, task: out.task });
      this.notBefore.set(key, this.now() + 10 * MIN);
      return;
    }
    this.waiting.get(project.repo)?.delete(key);
    this.notBefore.delete(key);
    if (runner.config.projects?.some(p => p.repo === project.repo)) runner.evaluateRepo(project.repo).catch(() => {});
    return true;
  }

  // The tests are the project's own code, changed by an AI: the same isolation as an AI gets, and no keys.
  async _runTests({ dir, command }) {
    const { config } = this.runner;
    const test = wrapSandbox(command[0], command.slice(1), {
      workdir: dir, useBwrap: config.useBwrap !== false, sandboxBackend: config.sandboxBackend ?? 'auto', containerConfig: config.containerSandbox ?? null,
      sharedCaches: config.sharedCaches ?? null, extraConfigDirs: config.sandboxExtraConfigDirs ?? [], extraShareDirs: config.sandboxExtraShareDirs ?? [],
      disabledClis: Object.keys(CLI_SANDBOX_STATE_MAP), // no AI runs here, so none of their sign-ins is needed
      hideDirs: config.sandboxHideDirs ?? [],
    });
    let r;
    try {
      r = await spawnProcess(test.cmd, test.args, {
        cwd: dir, env: withoutAiKeys(sanitizeEnv(process.env, { sharedCaches: config.sharedCaches ?? null })), timeoutMs: 20 * MIN,
        onSpawn: (_pid, stop) => { this.stopTests = stop; },
      });
    } finally { this.stopTests = null; }
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
    // 127 is a shell that does not find a program; that says nothing about the work.
    if (r.code === 127 || /ENOENT/.test(r.stderr?.slice(-300) ?? '') && r.code < 0) {
      return { cannot: `没有找到跑测试要用的程序（${command.join(' ').slice(0, 80)}）` };
    }
    return { code: r.code, timedOut: Boolean(r.timedOut), tail: scrubKeys(text.slice(-1200)) };
  }

  alerts() {
    const out = [];
    for (const [repo, at] of this.tookOver) {
      if (this.now() - at > 24 * 60 * MIN) continue;
      out.push({
        level: 'warn', code: 'github_not_running', repo,
        conclusion: `GitHub 现在不跑自动检查（多半是这个月的免费额度用完了），${shortName(repo)} 先由这台电脑测试并合并`,
        action: '什么都不用做，这台电脑开着就行。想以后都用这台电脑合并，点“改由这台电脑合并”，不花 GitHub 的额度',
      });
    }
    for (const [repo, waiting] of this.waiting) {
      const { onGithub = true, computer = '' } = this.by.get(repo) ?? {};
      const list = [...waiting.values()];
      const stuck = list.find(w => w.cannot);
      if (stuck) {
        out.push({
          level: 'bad', code: 'merge_cannot_test', repo, task: stuck.task,
          conclusion: `${shortName(repo)} 的 #${stuck.task} 做完了，但这台电脑跑不了它的测试，还没合并`,
          action: `${stuck.cannot}。装好以后会自动再试${onGithub ? '，也可以在项目设置里改由 GitHub 合并' : ''}`,
        });
        continue;
      }
      const old = list.filter(w => this.now() - w.since > 30 * MIN);
      if (!old.length) continue;
      const why = old.find(w => w.why)?.why;
      out.push({
        level: 'warn', code: 'merge_waiting', repo,
        conclusion: `${shortName(repo)} 有 ${old.length} 份做完的活，等了半小时还没合并`,
        action: `${why ? `最近一次没合成：${why}。` : ''}${!computer ? '负责合并的电脑可能关着，或者 GitHub 那边没通过；可以改由这台电脑合并'
          : computer === this.runner.config.pc ? '看看这台电脑跑测试要用的东西齐不齐' : `看看 ${computer} 是不是关机或断网了；也可以改由这台电脑合并`}`,
      });
    }
    return out;
  }
}
