// GitHub Issues TaskSource — maps labeled GitHub Issues (`agent-ready`) to the same task model.
import { execFileSync } from 'node:child_process';

export function normalizeIssues(issues, { activeClaims = [], repo = '' } = {}) {
  const claimByTask = new Map(activeClaims.filter(c => !repo || !c.repo || c.repo === repo).map(c => [Number(c.task), c]));
  const tasks = (issues ?? []).map(issue => {
    const id = Number(issue.number);
    const labels = (issue.labels ?? []).map(l => (typeof l === 'string' ? l : l.name));
    const roleLabel = labels.find(l => l.startsWith('role:'))?.slice(5) ?? null;
    const claim = claimByTask.get(id) ?? null;
    let status = issue.state === 'closed' ? 'done' : 'todo';
    if (labels.includes('agent-blocked')) status = 'blocked';
    if (labels.includes('agent-review')) status = 'review';
    if (claim) status = 'running';
    return {
      id,
      repo,
      title: String(issue.title ?? ''),
      source: 'github-issue',
      rawState: issue.state ?? 'open',
      status,
      note: String(issue.body ?? '').slice(0, 4000),
      assignee: roleLabel,
      doer: claim ? `${claim.role}@${claim.pc}` : '',
      parallelGroup: labels.find(l => l.startsWith('parallel:'))?.slice(9) ?? null,
      waits: [],
      inPerson: labels.includes('manual-only'),
      startedAt: claim?.leasedAt ?? null,
      finishedAt: issue.closed_at ?? null,
      claim,
      isStaleRunning: false,
      url: issue.html_url ?? '',
    };
  });
  return { ok: true, paused: false, tasks };
}

export function createGithubIssuesSource({ label = 'agent-ready' } = {}) {
  return {
    name: 'github-issues',
    fetchViaGh(repo) {
      const out = execFileSync(
        'gh',
        ['api', `repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=50`],
        { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return JSON.parse(out);
    },
    parse(issues, ctx) {
      return normalizeIssues(issues, ctx);
    },
    pickNext(parsed, role) {
      const names = [role.id, ...(role.aliases ?? [])];
      const task = parsed.tasks.find(t => {
        if (t.status !== 'todo' || t.inPerson) return false;
        if (!t.assignee) return !role.onlyNamed;
        return names.includes(t.assignee);
      });
      return task ? { task, reason: 'ready' } : { task: null, reason: 'no_eligible_issue' };
    },
    specPath(taskId) {
      return `issue#${Number(taskId)}`;
    },
  };
}
