let refreshSeq = 0;
let sseDebounceTimer = null;
let secondaryRefreshTimer = null;
const quotaAutoRefreshAt = new Map();
const quotaAutoRefreshInFlight = new Set();

function isNodeQuotaStale(nodeId, staleMs = 5 * 60_000) {
  const now = Date.now();
  const clis = typeof nodeClis === 'function' ? nodeClis(nodeId) : [];
  const acctClis = (typeof acctCache !== 'undefined' ? acctCache.get(nodeId)?.clis : null)
    ?? (nodeId === 'local' ? state.accounts?.clis : null)
    ?? (state.fleet?.nodes ?? []).find(n => (nodeId === 'local' ? n.isLocal : n.id === nodeId))?.accounts?.clis
    ?? [];
  for (const grp of acctClis) {
    const docCli = clis.find(c => c.name === grp.cli);
    if (docCli && (!docCli.installed || docCli.disabled)) continue;
    for (const a of grp.accounts ?? []) {
      if (a.enabled === false || !a.canReadQuota) continue;
      const updatedMs = Date.parse(a.quotaUpdatedAt ?? a.quota?.updatedAt ?? '');
      if (!Number.isFinite(updatedMs) || (now - updatedMs) >= staleMs) return true;
      const windows = a.quota?.windows ?? [];
      if (windows.some(w => w?.resetAt && Number.isFinite(Date.parse(w.resetAt)) && Date.parse(w.resetAt) <= now)) return true;
    }
  }
  return false;
}

function maybeRefreshStaleQuotas(nodeIds = null, { staleMs = 5 * 60_000, minGapMs = 2 * 60_000, force = false } = {}) {
  const targets = Array.isArray(nodeIds) && nodeIds.length
    ? nodeIds.filter(id => id && id !== 'ALL')
    : (typeof onlineNodeIds === 'function' ? onlineNodeIds() : ['local']);
  const now = Date.now();
  const toRun = targets.filter(id => {
    if (quotaAutoRefreshInFlight.has(id)) return false;
    if (!force && now - (quotaAutoRefreshAt.get(id) ?? 0) < minGapMs) return false;
    if (!force && !isNodeQuotaStale(id, staleMs)) return false;
    return true;
  });
  for (const id of toRun) {
    quotaAutoRefreshInFlight.add(id);
    quotaAutoRefreshAt.set(id, now);
    fetchWithTimeout(apiUrl('/api/accounts/refresh', id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 20_000)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data?.accounts?.clis) return;
        if (typeof acctCache !== 'undefined') acctCache.set(id, data.accounts);
        if (id === 'local') state.accounts = data.accounts;
        const fn = (state.fleet?.nodes ?? []).find(n => (id === 'local' ? n.isLocal : n.id === id));
        if (fn) fn.accounts = data.accounts;
        if (document.getElementById('accountsModal')?.open && typeof renderAccountsOverview === 'function') renderAccountsOverview();
        if (document.getElementById('acctModal')?.open && typeof renderAccountWindow === 'function') renderAccountWindow();
        render();
      })
      .catch(() => {})
      .finally(() => { quotaAutoRefreshInFlight.delete(id); });
  }
}

function scheduleSecondaryModalRefresh() {
  clearTimeout(secondaryRefreshTimer);
  secondaryRefreshTimer = setTimeout(() => {
    if (document.getElementById('statsModal')?.open && typeof activeStatsView !== 'undefined' && activeStatsView?.reload) {
      activeStatsView.reload(true);
    }
    if (document.getElementById('auditModal')?.open && typeof openAuditModal === 'function') {
      openAuditModal();
    }
  }, 2000);
}
let fleetFetchInFlight = false;
let fleetFetchAgain = false;
// A `fresh` request runs beside an ordinary one, so the answers can come back out of order.
let fleetAsked = 0;
let fleetShown = 0;

async function fetchFleetOverviewOnly({ fresh = false } = {}) {
  if (fleetFetchInFlight && !fresh) {
    fleetFetchAgain = true;
    return;
  }
  fleetFetchInFlight = true;
  const no = ++fleetAsked;
  try {
    const fleet = await fetchWithTimeout(`/api/fleet/overview${fresh ? '?fresh=1' : ''}`, {}, 15_000).then(r => r.json()).catch(() => null);
    if (fleet && no >= fleetShown) {
      fleetShown = no;
      state.fleet = fleet;
      if (typeof acctCache !== 'undefined') {
        for (const n of fleet.nodes ?? []) {
          if (n?.id && n.accounts?.clis) acctCache.set(n.id, n.accounts);
        }
      }
      if (state.activeNode === 'ALL') {
        state.tasks = withSentTasks(fleet.tasks ?? []);
      }
      render();
    }
  } finally {
    fleetFetchInFlight = false;
    if (fleetFetchAgain) {
      fleetFetchAgain = false;
      fetchFleetOverviewOnly();
    }
  }
}

function scheduleRefresh(opts = {}) {
  clearTimeout(sseDebounceTimer);
  sseDebounceTimer = setTimeout(() => {
    refresh(opts).catch(() => {});
  }, 350);
}

async function fetchNodeBundle(targetNode) {
  try {
    const r = await fetchWithTimeout(apiUrl('/api/node-snapshot', targetNode), {}, 15_000);
    if (r.ok) return await r.json();
    if (r.status !== 404) return null;
  } catch { /* fallback below */ }
  const [st, tk, dc, cfg] = await Promise.all([
    fetchWithTimeout(apiUrl('/api/status', targetNode), {}, 15_000).then(r => r.json()).catch(() => null),
    fetchWithTimeout(apiUrl('/api/tasks', targetNode), {}, 15_000).then(r => r.json()).catch(() => ({ tasks: [] })),
    fetchWithTimeout(apiUrl('/api/doctor', targetNode), {}, 15_000).then(r => r.json()).catch(() => null),
    fetchWithTimeout(apiUrl('/api/config', targetNode), {}, 15_000).then(r => r.json()).catch(() => null),
  ]);
  return { status: st, tasks: tk?.tasks ?? [], doctor: dc, config: cfg, signin: st?.signin ?? null, accounts: st?.accounts ?? null };
}

async function refresh({ includeGithub = false, fresh = false } = {}) {
  // Don't let background polls race with an active synchronized node switch.
  if (state.switchingTo && !fresh) return;
  const seq = ++refreshSeq;
  const targetNode = state.activeNode;
  const isRemote = targetNode !== 'local' && targetNode !== 'ALL';

  // Step 1: Fetch local config & active node snapshot in parallel (never serial!).
  const localCfgPromise = fetchWithTimeout('/api/config', {}, 12_000).then(r => r.json()).catch(() => null);
  const activeBundlePromise = isRemote
    ? fetchNodeBundle(targetNode)
    : fetchNodeBundle('local');

  const [localCfg, activeBundle] = await Promise.all([localCfgPromise, activeBundlePromise]);
  if (seq !== refreshSeq) return;
  if (localCfg) state.localConfig = localCfg;
  const peersCount = state.localConfig?.peers?.length ?? 0;
  // Auto-open the interactive Setup Wizard on fresh unconfigured installs.
  if (
    state.localConfig &&
    state.activeNode === 'local' &&
    peersCount === 0 &&
    (state.localConfig.projects?.length ?? 0) === 0 &&
    !location.search.includes('board=1')
  ) {
    let seen = false;
    try { seen = localStorage.getItem('af_guide_seen_v1') === '1'; } catch { /* ignore */ }
    if (!seen) {
      location.replace('/guide');
      return;
    }
  }
  if (!autoSelectedAllOnce && peersCount > 0) {
    autoSelectedAllOnce = true;
    state.activeNode = 'ALL';
  }
  if (state.activeNode !== 'local' && state.activeNode !== 'ALL') {
    const stillExists = (state.localConfig?.peers ?? []).some(p => p.id === state.activeNode);
    if (!stillExists) state.activeNode = peersCount > 0 ? 'ALL' : 'local';
  }

  if (activeBundle && !isRemote && (state.activeNode === 'local' || state.activeNode === 'ALL')) {
    if (activeBundle.status) state.status = activeBundle.status;
    if (activeBundle.doctor) state.doctor = activeBundle.doctor;
    if (activeBundle.config) state.config = activeBundle.config;
    if (activeBundle.signin !== undefined) state.signin = activeBundle.signin;
    if (activeBundle.accounts !== undefined) {
      state.accounts = activeBundle.accounts;
      if (typeof acctCache !== 'undefined' && activeBundle.accounts?.clis) acctCache.set('local', activeBundle.accounts);
    }
    if (state.activeNode === 'local' || !state.fleet) {
      state.tasks = withSentTasks(activeBundle.tasks ?? []);
    }
    render();
  } else if (activeBundle && isRemote && state.activeNode === targetNode) {
    if (activeBundle.status) state.status = activeBundle.status;
    state.tasks = withSentTasks(activeBundle.tasks ?? []);
    if (activeBundle.doctor) state.doctor = activeBundle.doctor;
    if (activeBundle.config) state.config = activeBundle.config;
    if (activeBundle.signin !== undefined) state.signin = activeBundle.signin;
    if (activeBundle.accounts !== undefined) {
      state.accounts = activeBundle.accounts;
      if (typeof acctCache !== 'undefined' && activeBundle.accounts?.clis) acctCache.set(targetNode, activeBundle.accounts);
    }
    render();
  }

  // Step 2: Non-blocking GitHub status (fixes ALL-view skip bug)
  if (includeGithub) {
    fetchWithTimeout('/api/github/status', {}, 15_000).then(r => r.json()).catch(() => null).then(localGh => {
      if (!localGh) return;
      state.localGithub = localGh;
      if (state.activeNode === 'local' || state.activeNode === 'ALL') {
        state.github = localGh;
        render();
      }
    });
    if (state.activeNode !== 'local' && state.activeNode !== 'ALL') {
      fetchWithTimeout(apiUrl('/api/github/status'), {}, 15_000).then(r => r.json()).catch(() => null).then(gh => {
        if (gh && seq === refreshSeq) { state.github = gh; render(); }
      });
    }
  }

  loadAdvice().then(watchAdvice);

  // Step 3: Non-blocking fleet overview (SWR-cached on backend, 4-in-1 /api/node-snapshot)
  if (peersCount > 0) {
    if (fresh) {
      await fetchFleetOverviewOnly({ fresh: true });
    } else {
      fetchFleetOverviewOnly({ fresh: false });
    }
  } else {
    state.fleet = null;
  }
  maybeRefreshStaleQuotas();
}

window.AgentFleetUI = {
  esc,
  showToast,
  copyCmd,
  refresh,
  getDoctor: () => state.doctor,
};

refresh({ includeGithub: true }).finally(() => { showSigninPage(); FleetHelp.connect({
  go: goTo,
  notify: msg => showToast(msg),
  whereAmI: () => {
    const dlg = [...document.querySelectorAll('dialog[open]:not(#helpModal)')].pop();
    return { node: state.activeNode === 'ALL' ? 'local' : state.activeNode, where: dlg?.querySelector('.modal-head strong')?.textContent.trim() || (signinPageOpen() ? '每日签到' : '控制台首页') };
  },
}); });
setInterval(() => refresh(), 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refresh();
    maybeRefreshStaleQuotas();
  }
});
try {
  const es = new EventSource('/api/events');
  es.addEventListener('update', evt => {
    let payload = null;
    try { payload = JSON.parse(evt?.data || 'null'); } catch { /* ignore */ }
    if (payload?.type === 'fleet_updated') {
      fetchFleetOverviewOnly({ fresh: false });
      scheduleSecondaryModalRefresh();
      return;
    }
    if (payload?.type === 'memory_updated' && payload.repo && payload.counts) {
      if (typeof applyMemoryCounts === 'function') applyMemoryCounts(payload.repo, payload.counts);
      if (
        document.getElementById('memoryModal')?.open
        && typeof activeMemoryView !== 'undefined'
        && activeMemoryView?.repo === payload.repo
        && payload.pendingSync === false
      ) {
        activeMemoryView.reload();
      }
      render();
      scheduleSecondaryModalRefresh();
      return;
    }
    if (payload?.type === 'signin_updated' && payload.signin) {
      if (state.fleet?.nodes?.length) {
        const localNode = state.fleet.nodes.find(n => n.isLocal);
        if (localNode) localNode.signin = payload.signin;
      }
      if (state.activeNode === 'local' || state.activeNode === 'ALL') {
        state.signin = payload.signin;
        setSigninData('local', payload.signin);
        renderSigninPage();
        render();
      }
      return;
    }
    if (payload?.type === 'accounts_updated' && payload.accounts) {
      if (state.fleet?.nodes?.length) {
        const localNode = state.fleet.nodes.find(n => n.isLocal);
        if (localNode) localNode.accounts = payload.accounts;
      }
      if (state.activeNode === 'local' || state.activeNode === 'ALL') {
        state.accounts = payload.accounts;
        if (payload.accounts?.clis) acctCache.set('local', payload.accounts);
        if (document.getElementById('accountsModal').open) renderAccountsOverview();
        if (document.getElementById('acctModal')?.open && typeof renderAccountWindow === 'function') renderAccountWindow();
        render();
      }
      return;
    }
    if (payload?.type === 'doctor' && payload.report) {
      if (state.activeNode === 'local' || state.activeNode === 'ALL') {
        state.doctor = payload.report;
        if (document.getElementById('cliModal')?.open) renderCliModalList();
        render();
      }
      return;
    }
    if (payload?.type === 'run_progress' && payload.runId && payload.progress) {
      const runs = state.status?.activeRuns;
      let matchedRun = null;
      if (Array.isArray(runs)) {
        matchedRun = runs.find(r => r && r.runId === payload.runId) ?? null;
        if (matchedRun) matchedRun.progress = payload.progress;
      }
      const drawer = document.getElementById('drawer');
      const dRun = document.getElementById('dRun');
      if (
        drawer?.open
        && drawer.dataset.repo === payload.repo
        && Number(drawer.dataset.taskId) === Number(payload.task)
        && dRun?.querySelector('[data-live-progress]')
      ) {
        const wasOpen = Boolean(dRun.querySelector('details')?.open);
        dRun.innerHTML = renderLiveProgressHtml(matchedRun || { progress: payload.progress });
        if (wasOpen) {
          const det = dRun.querySelector('details');
          if (det) det.open = true;
        }
      }
      return;
    }
    if (payload?.type === 'auth_updated') {
      refresh({ includeGithub: true });
      return;
    }
    scheduleRefresh();
    scheduleSecondaryModalRefresh();
  });
} catch {}
