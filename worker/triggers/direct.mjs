// Looks at every project's working branch once a minute (modes `direct` and `poll-etag`), without a relay server.
// It asks Git, not the GitHub API: the same sign-in as for the work itself, so private projects count too, and no API quota.
export class BranchPollTrigger {
  constructor({ mode = 'direct', projects = () => [], pollIntervalMs = 60_000, fullCheckMs = 5 * 60_000, readTip, onChange, onResync, onStateChange }) {
    this.mode = mode;
    this.projects = projects;
    this.pollIntervalMs = pollIntervalMs;
    this.fullCheckMs = fullCheckMs;
    this.readTip = readTip;
    this.onChange = onChange;
    this.onResync = onResync;
    this.onStateChange = onStateChange;
    this.tips = new Map();
    this.lastFull = Date.now();
    this.timer = null;
    this.stopped = false;
    this.state = 'POLL_ACTIVE';
  }

  async _checkProject(project) {
    const key = `${project.repo}#${project.branch ?? 'dev'}`;
    try {
      const tip = await this.readTip(project);
      if (!tip || this.stopped || this.tips.get(key) === tip) return;
      await this.onChange?.({ repo: project.repo, sha: tip, before: this.tips.get(key) ?? null, seq: 0 });
      this.tips.set(key, tip); // only now: a check that failed is repeated the next time
    } catch { /* offline: next time */ }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const p of this.projects()) {
        if (this.stopped) return;
        await this._checkProject(p);
      }
      // Some things change without a commit: a computer that dropped out, a quota that is back.
      if (Date.now() - this.lastFull >= this.fullCheckMs) {
        this.lastFull = Date.now();
        try { await this.onResync?.({ reason: 'patrol' }); } catch { /* next time */ }
      }
    } finally { this.ticking = false; }
  }

  start() {
    this.stopped = false;
    this.onStateChange?.(this.state);
    this.tick();
    this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
}
