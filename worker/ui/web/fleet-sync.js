let refreshSeq = 0;
let sseDebounceTimer = null;
let secondaryRefreshTimer = null;
function scheduleSecondaryModalRefresh() {
  clearTimeout(secondaryRefreshTimer);
  secondaryRefreshTimer = setTimeout(() => {
    if (document.getElementById('statsModal')?.open && typeof activeStatsView !== 'undefined' && activeStatsView?.reload) {
      activeStatsView.reload();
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
    const fleet = await fetch(`/api/fleet/overview${fresh ? '?fresh=1' : ''}`).then(r => r.json()).catch(() => null);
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
    const r = await fetch(apiUrl('/api/node-snapshot', targetNode));
    if (r.ok) return await r.json();
    if (r.status !== 404) return null;
  } catch { /* fallback below */ }
  const [st, tk, dc, cfg] = await Promise.all([
    fetch(apiUrl('/api/status', targetNode)).then(r => r.json()).catch(() => null),
    fetch(apiUrl('/api/tasks', targetNode)).then(r => r.json()).catch(() => ({ tasks: [] })),
    fetch(apiUrl('/api/doctor', targetNode)).then(r => r.json()).catch(() => null),
    fetch(apiUrl('/api/config', targetNode)).then(r => r.json()).catch(() => null),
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
  const localCfgPromise = fetch('/api/config').then(r => r.json()).catch(() => null);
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
    fetch('/api/github/status').then(r => r.json()).catch(() => null).then(localGh => {
      if (!localGh) return;
      state.localGithub = localGh;
      if (state.activeNode === 'local' || state.activeNode === 'ALL') {
        state.github = localGh;
        render();
      }
    });
    if (state.activeNode !== 'local' && state.activeNode !== 'ALL') {
      fetch(apiUrl('/api/github/status')).then(r => r.json()).catch(() => null).then(gh => {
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
