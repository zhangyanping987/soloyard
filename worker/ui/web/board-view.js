function render() {
  document.body.classList.toggle('pro', state.pro);
  document.getElementById('btnModeSimple').classList.toggle('active', !state.pro);
  document.getElementById('btnModeSimple').setAttribute('aria-pressed', String(!state.pro));
  document.getElementById('btnModeDetail').classList.toggle('active', state.pro);
  document.getElementById('btnModeDetail').setAttribute('aria-pressed', String(state.pro));
  const siAll = (state.fleet?.nodes?.length ? state.fleet.nodes.map(n => n.signin ?? n.status?.signin) : [state.signin ?? state.status?.signin]).map(signinSummaryOf).filter(Boolean);
  const siTotal = siAll.reduce((a, x) => ({ eligible: a.eligible + Number(x.eligible), done: a.done + Number(x.done ?? 0), needLogin: a.needLogin + Number(x.needLogin ?? 0), failed: a.failed + Number(x.failed ?? 0), manual: a.manual + Number(x.manual ?? 0) }), { eligible: 0, done: 0, needLogin: 0, failed: 0, manual: 0 });
  const siMenuBtn = document.getElementById('btnSigninMenu');
  if (siMenuBtn) {
    const showSignin = Boolean(siAll.length > 0 || state.config?.optionalModules?.signin === true || state.config?.signin?.enabled === true);
    siMenuBtn.style.display = showSignin ? '' : 'none';
    siMenuBtn.textContent = siAll.length ? `每日${signinPillInfo(siTotal).text}` : '每日签到（没开）';
  }

  const badge = relayBadgeInfo();
  document.getElementById('relayDot').className = `dot ${badge.cls}`;
  document.getElementById('relayLabel').textContent = badge.text;

  const gh = state.github;
  if (gh?.loggedIn) {
    document.getElementById('ghDot').className = 'dot ok';
    document.getElementById('ghLabel').textContent = gh.username ? `@${gh.username}` : 'GitHub 已连';
  } else {
    // No nagging when no project needs it.
    const needed = usesGithub() !== false;
    document.getElementById('ghDot').className = needed ? 'dot warn' : 'dot';
    document.getElementById('ghLabel').textContent = needed ? '登录 GitHub' : 'GitHub';
  }

  const upBtn = document.getElementById('btnUpgrade');
  const upLabel = state.updateAvailable ? '发现新版本 · 更新' : '检查更新';
  upBtn.textContent = upLabel;
  upBtn.classList.toggle('warn-btn', state.updateAvailable);
  const upMenuBtn = document.getElementById('btnUpgradeMenu');
  if (upMenuBtn) upMenuBtn.textContent = upLabel;

  const isAll = state.activeNode === 'ALL' && hasPeers();
  const isRemote = state.activeNode !== 'local' && state.activeNode !== 'ALL';
  const showNodeBtns = !isAll;
  for (const id of ['btnNewTask', 'btnAgentSetup', 'btnStats', 'btnMemory']) document.getElementById(id).style.display = isLocalExecutiveNode() ? 'inline-flex' : 'none';
  const btnMem = document.getElementById('btnMemory');
  if (btnMem && typeof memoryOf === 'function') {
    const waitingTotal = fleetProjects().reduce((sum, p) => sum + Number(memoryOf(p.repo)?.waiting ?? 0), 0);
    btnMem.textContent = waitingTotal > 0 ? `项目记忆 (${waitingTotal})` : '项目记忆';
  }
  document.getElementById('btnGithub').style.display = showNodeBtns ? 'inline-flex' : 'none';
  document.getElementById('btnRelay').style.display = showNodeBtns ? 'inline-flex' : 'none';
  // Always keep "检查更新" visible even in ALL-node view or when already up to date.
  document.getElementById('btnUpgrade').style.display = 'inline-flex';
  for (const id of ['btnPause', 'btnPauseMenu']) document.getElementById(id).style.display = showNodeBtns ? 'inline-flex' : 'none';

  // Node switcher bar
  const nodeBar = document.getElementById('nodeBar');
  const peers = state.localConfig?.peers ?? [];
  if (peers.length > 0 || state.localConfig?.remoteAccess?.enabled) {
    nodeBar.style.display = 'flex';
    const localPc = state.localConfig?.pc ?? state.status?.pc ?? '本机';
    const fleetNodes = state.fleet?.nodes ?? [];
    const selectedRepo = state.repo !== 'ALL' ? state.repo : '';
    const nodeInRepo = id => {
      if (!selectedRepo) return null;
      if (id === 'local') {
        const localProjs = state.localConfig?.projects ?? fleetNodes.find(n => n.isLocal)?.projects ?? [];
        return localProjs.some(p => p.repo === selectedRepo);
      }
      const fn = fleetNodes.find(n => n.id === id);
      if (!fn) return null;
      return (fn.projects ?? []).some(p => p.repo === selectedRepo);
    };
    const projCls = id => {
      const hit = nodeInRepo(id);
      return hit === null ? '' : (hit ? ' node-in-proj' : ' node-out-proj');
    };
    const projTitle = id => {
      const hit = nodeInRepo(id);
      return hit === null ? '' : (hit ? ' title="参与当前选中项目"' : ' title="未参与当前选中项目"');
    };
    const pills = [];
    const swCls = id => (state.switchingTo === id ? ' switching' : '');
    if (peers.length > 0) {
      const onlineCnt = state.fleet?.counts?.nodesOnline ?? (peers.length + 1);
      const totalCnt = state.fleet?.counts?.nodesTotal ?? (peers.length + 1);
      pills.push(`<button type="button" class="sm ${state.activeNode === 'ALL' ? 'active' : ''}${swCls('ALL')}" data-switch-node="ALL">全部电脑 (${onlineCnt}/${totalCnt})</button>`);
    }
    pills.push(`<button type="button" class="sm ${state.activeNode === 'local' ? 'active' : ''}${projCls('local')}${swCls('local')}"${projTitle('local')} data-switch-node="local"><i class="dot ${cannotWork(fleetNodes.find(n => n.isLocal)) ? 'bad' : 'ok'}"></i>${esc(localPc)} (本机)</button>`);
    for (const p of peers) {
      const fn = fleetNodes.find(n => n.id === p.id);
      const stuck = cannotWork(fn);
      const dotCls = fn ? (stuck ? 'bad' : fn.pending || fn.status?.paused ? 'warn' : (fn.online ? 'ok' : 'bad')) : 'warn';
      pills.push(`<button type="button" class="sm ${state.activeNode === p.id ? 'active' : ''}${projCls(p.id)}${swCls(p.id)}"${projTitle(p.id)} data-switch-node="${esc(p.id)}"><i class="dot ${dotCls}"></i>${esc(p.name)}${fn && !fn.pending ? (!fn.online ? ' · 连不上' : stuck ? ' · 接不了活' : fn.status?.paused ? ' · 已暂停' : '') : ''}</button>`);
    }
    if (state.switchingTo) {
      pills.push(`<span class="hint node-switch-hint">正在同步 ${esc(nodeName(state.switchingTo))}...</span>`);
    }
    nodeBar.innerHTML = pills.join('');
    nodeBar.querySelectorAll('[data-switch-node]').forEach(btn => {
      btn.onclick = () => switchNode(btn.dataset.switchNode);
    });
  } else {
    nodeBar.style.display = 'none';
  }

  // Fleet overview cards
  const fleetStrip = document.getElementById('fleetStrip');
  if (isAll && state.fleet?.nodes?.length) {
    fleetStrip.style.display = 'grid';
    const versions = new Set(state.fleet.nodes.filter(n => n.online && n.version?.sha).map(n => n.version.sha));
    const mixedVersions = versions.size > 1;
    const newest = state.fleet.nodes.find(n => n.id === 'local')?.version?.sha;
    document.getElementById('fleetTitle').textContent = mixedVersions ? '电脑（有版本不一致，可一键更新）' : '电脑';
    fleetStrip.innerHTML = state.fleet.nodes.map(n => {
      const isPending = Boolean(n.pending && !n.online);
      const isStale = Boolean(n.online && n.stale);
      const stuck = cannotWork(n);
      const cls = n.online ? (stuck ? 'bad' : isStale || n.status?.paused ? 'warn' : 'ok') : isPending ? 'warn' : 'bad';
      const verFmt = fmtVersion(n.version);
      const ver = verFmt ? `版本 ${esc(verFmt)}` : '';
      const disk = n.doctor?.environment?.freeDiskGb != null ? `剩 ${esc(n.doctor.environment.freeDiskGb)}GB` : '';
      const rtt = Number.isFinite(n.rttMs) ? `${n.rttMs}ms` : '';
      const paused = Boolean(n.status?.paused);
      const doing = (n.status?.activeRuns ?? []).map(r => {
        const ids = Array.isArray(r.tasks) && r.tasks.length ? r.tasks : [r.task];
        const isRev = r.kind === 'review' || ids.some(id => state.tasks.some(t => t.repo === r.repo && t.id === id && t.status === 'review'));
        return `${isRev ? '在验收' : '正在做'} #${ids.map(esc).join('、#')}`;
      }).join('、') || (paused ? '不接新任务' : '空闲');
      const nodeClis = (n.doctor?.clis ?? []).filter(c => c.installed && !c.disabled);
      const lowDisk = Number(n.doctor?.environment?.freeDiskGb) < 15;
      const metaParts = [ver, disk, rtt].filter(Boolean).join(' · ');
      const si = n.online ? signinSummaryOf(n.signin ?? n.status?.signin) : null;
      const siPill = si && signinPillInfo(si);
      // Signing in is only worth a line here when it needs somebody.
      const siChip = siPill
        ? `<button type="button" class="sm ${['bad', 'warn'].includes(siPill.cls) ? 'warn-btn' : 'detail-only'}" data-open-node-signin="${esc(n.id)}">${siPill.text}</button>`
        : '';
      const cliChipsHtml = nodeClis.length && n.online ? `<div class="acct-grid">${acctTiles(n.id, nodeClis)}</div>` : '';
      const offlineLabel = n.disconnectKind === 'key_mismatch' ? '密钥不匹配' : n.disconnectKind === 'relay_timeout' ? '中继超时' : '离线';
      const pillCls = cls;
      const pillText = n.online ? (stuck ? '接不了活' : isStale ? '连接波动' : paused ? '已暂停' : '在线') : isPending ? '连接中' : offlineLabel;
      const lastSeenClock = n.lastSeenAt ? new Date(n.lastSeenAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      return `<div class="node-card ${n.online || isPending ? '' : 'offline'}"${n.online ? ` data-enter-node="${esc(n.id)}" style="cursor:pointer;" title="点击进入管理 ${esc(n.name)}"` : ''}>` +
        `<div class="node-card-head"><span><i class="dot ${cls}"></i> ${esc(n.name)}${n.isLocal ? ' <span class="hint">(本机)</span>' : ''}</span>` +
        `<span class="pill ${pillCls}">${pillText}</span></div>` +
        (n.online
          ? `<div class="hint">${stuck ? `电脑开着，但${esc(stuck.conclusion)}` : isStale ? `最近正常 ${esc(lastSeenClock || '刚刚')} · 正在重试` : doing}${lowDisk ? ` · <span style="color:var(--warn);">硬盘只${disk}</span>` : ''}</div>` + (metaParts ? `<div class="meta detail-only">${metaParts}</div>` : '')
          : `<div class="hint">${esc(isPending ? '正在连接' : (n.error || offlineLabel))}</div>`) +
        cliChipsHtml +
        (n.online
          ? `<div class="acct-actions">` +
            (n.doctor?.recommendedClis?.length ? `<button type="button" class="sm" data-clis-node="${esc(n.id)}" title="${esc(n.doctor.recommendedClis.map(r => r.label).join('、'))} 还缺命令行，装了才能自动接活">还能装 ${n.doctor.recommendedClis.length} 个 AI</button>` : '') +
            siChip +
            (mixedVersions && n.version?.sha !== newest ? `<button type="button" class="sm" data-upgrade-node="${esc(n.id)}">更新</button>` : '') +
            `<button type="button" class="sm ${paused ? 'primary' : 'detail-only'}" data-pause-node="${esc(n.id)}" data-pause-next="${paused ? '0' : '1'}">${paused ? '恢复接活' : '暂停'}</button>` +
            `</div>`
          : '') +
        `</div>`;
    }).join('');
    fleetStrip.querySelectorAll('[data-open-node-signin]').forEach(el => {
      el.onclick = e => {
        e.stopPropagation();
        openSigninPage();
      };
    });
    bindAcctTiles(fleetStrip);
    fleetStrip.querySelectorAll('[data-enter-node]').forEach(card => {
      card.onclick = e => {
        if (e.target.closest('button')) return;
        switchNode(card.dataset.enterNode);
      };
    });
    bindCliNodeButtons(fleetStrip);
    fleetStrip.querySelectorAll('[data-upgrade-node]').forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        openUpgradeModal(btn.dataset.upgradeNode);
      };
    });
    fleetStrip.querySelectorAll('[data-pause-node]').forEach(btn => {
      const asked = state.pausing.get(btn.dataset.pauseNode);
      if (asked !== undefined) {
        btn.disabled = true;
        btn.textContent = asked ? '正在暂停…' : '正在恢复…';
      }
      btn.onclick = e => {
        e.stopPropagation();
        setPaused(btn.dataset.pauseNode, btn.dataset.pauseNext === '1');
      };
    });
  } else {
    fleetStrip.style.display = 'none';
  }
  document.getElementById('fleetTitle').style.display = fleetStrip.style.display === 'none' ? 'none' : 'block';

  const st = isAll ? (state.fleet ? {
    pc: `${state.fleet.counts.nodesOnline}/${state.fleet.counts.nodesTotal} 在线`,
    counts: state.fleet.counts,
    triggerState: 'FLEET',
    alerts: state.fleet.alerts ?? [],
    conflicts: state.fleet.conflicts ?? [],
    paused: false,
  } : null) : state.status;
  if (st) {
    const statsEl = document.getElementById('stats');
    if (peers.length > 0 && !st.paused) {
      statsEl.innerHTML = '';
    } else {
      statsEl.innerHTML =
        `<span class="pill ${st.paused ? 'warn' : 'ok'}"><b>${esc(st.pc)}</b>${st.paused ? ' · 已暂停' : ''}</span>` +
        (st.paused && !isAll ? '<button type="button" class="sm primary" onclick="document.getElementById(\'btnPause\').click()">恢复接活</button>' : '');
    }
    if (!isAll) {
      const asked = state.pausing.get(state.activeNode);
      const label = asked === undefined ? (st.paused ? '恢复接活' : '暂停接活') : asked ? '正在暂停…' : '正在恢复…';
      for (const b of [document.getElementById('btnPause'), document.getElementById('btnPauseMenu'), statsEl.querySelector('button')]) {
        if (!b) continue;
        b.textContent = label;
        b.disabled = asked !== undefined;
      }
    }
  }
  // Compute live KPI counts from current state.tasks (filtered by project/node scope, NOT statusFilter)
  const kpiScopeActive = !isAll && hasPeers() && (state.config?.projects ?? []).some(p => (p.roles ?? []).length > 0) && state.nodeTaskScope === 'node';
  const liveTasksForKpi = state.tasks.filter(t => {
    if (state.repo !== 'ALL' && t.repo !== state.repo) return false;
    if (kpiScopeActive && !taskBelongsToNode(t)) return false;
    return true;
  });
  renderKpiStrip(st, liveTasksForKpi);

  const alertsEl = document.getElementById('alerts');
  // Only problems that stop work go on top; the rest is folded at the bottom of the page.
  const alertHtml = a =>
    `<div class="banner ${a.level === 'bad' ? 'bad' : ''}">
      <div>${a.nodeName ? `<span class="pill">${esc(a.nodeName)}</span> ` : ''}<b>${esc(a.conclusion)}</b> → ${esc(a.action)}</div>
      ${FleetHelp.buttons({ error: `${a.conclusion} → ${a.action}`, code: a.code, cli: a.cli, node: a.nodeId, repo: a.repo, where: '首页提醒' })}
      ${a.fixCommand ? `<button type="button" data-copy-cmd="${esc(a.fixCommand)}">复制修复命令</button>` : ''}
    </div>`;
  const allAlerts = [...(st?.alerts ?? [])];
  if (!isAll) allAlerts.push(...(state.fleet?.alerts ?? []).filter(a => a.code === 'webhook_duplicate' && a.nodeId === state.activeNode));
  const isMajor = a => a.level === 'bad' || ['cli_cooldown', 'node_offline', 'webhook_duplicate'].includes(a.code);
  alertsEl.innerHTML = allAlerts.filter(isMajor).map(alertHtml).join('');
  const minor = allAlerts.filter(a => !isMajor(a));
  const noticesEl = document.getElementById('notices');
  const noticesOpen = noticesEl.open;
  noticesEl.style.display = minor.length ? '' : 'none';
  noticesEl.innerHTML = `<summary>${minor.length} 条提醒（不影响干活）</summary>${minor.map(alertHtml).join('')}`;
  noticesEl.open = noticesOpen;
  document.querySelectorAll('#alerts [data-copy-cmd], #notices [data-copy-cmd]').forEach(btn => {
    btn.onclick = async () => {
      const ok = await copyCmd(btn.dataset.copyCmd);
      showToast(ok ? '已复制修复命令' : '复制失败，请手动复制', ok ? 'ok' : 'warn');
    };
  });
  renderActivity(isAll);
  renderInbox();

  const confEl = document.getElementById('conflicts');
  confEl.innerHTML = (st?.conflicts ?? []).map(c =>
    `<div class="banner"><div><b>可能撞车</b> ${esc(c.message)}：${esc(c.files.join(', '))}</div></div>`
  ).join('');

  const configuredProjects = isAll ? [] : (state.config?.projects ?? []);
  const obEl = document.getElementById('onboarding');
  if (isAll ? state.fleet?.nodes?.length && !fleetProjects().length : configuredProjects.length === 0) {
    obEl.style.display = 'flex';
    // The guide sets up this very computer; one that joined an existing group only needs a project to work on.
    const joined = !isAll && (isRemote || fleetProjects().length > 0);
    document.getElementById('obTitle').textContent = joined ? `${nodeName(state.activeNode)} 还没接项目` : '还没有加入项目';
    document.getElementById('obHint').textContent = !joined ? '跟着向导一步步来：选 AI 工具、选项目。项目放 GitHub（要登录）或存在自己电脑上都行，不确定的可以先跳过。'
      : isRemote ? '接上项目，它才会分到任务。' : '这台只派任务、不干活的话，不用接。';
    document.getElementById('obGuide').style.display = joined ? 'none' : '';
    document.getElementById('obAddFirst').textContent = joined ? '接一个项目' : '直接加入项目';
  } else {
    obEl.style.display = 'none';
  }

  const allRepos = (!isAll && configuredProjects.length > 0)
    ? [...new Set(configuredProjects.map(p => p.repo).filter(Boolean))]
    : [...new Set([
        ...configuredProjects.map(p => p.repo),
        ...state.tasks.map(t => t.repo).filter(Boolean),
      ])];
  if (!state.nodeLoading && state.repo !== 'ALL' && !allRepos.includes(state.repo)) state.repo = 'ALL';

  const hasWorkerRoles = !isAll && configuredProjects.some(p => (p.roles ?? []).length > 0);
  const stFilterLabels = { todo: '待做', running: '正在做', review: '待验收', blocked: '卡住' };
  const filtersEl = document.getElementById('filters');
  const filterChips = [];
  if (hasPeers() && !isAll) {
    filterChips.push(`<button type="button" class="sm active" id="btnClearNodeFilter">设备：${esc(nodeName(state.activeNode))} ✕</button>`);
    if (hasWorkerRoles) {
      filterChips.push(`<button type="button" class="sm ${state.nodeTaskScope === 'node' ? 'active' : ''}" id="btnToggleNodeScope" title="切换只看这台电脑相关任务，或查看项目全部任务">${state.nodeTaskScope === 'node' ? '仅看本机' : '看项目全部'}</button>`);
    }
  }
  if (state.repo !== 'ALL') {
    filterChips.push(`<button type="button" class="sm active" id="btnClearRepoFilter">项目：${esc(projectDisplayLabel(state.repo))} ✕</button>`);
  }
  if (state.statusFilter !== 'ALL') {
    filterChips.push(`<button type="button" class="sm active" id="btnClearStatusFilter">状态：${esc(stFilterLabels[state.statusFilter] || state.statusFilter)} ✕</button>`);
  }
  filtersEl.innerHTML = filterChips.length ? filterChips.join('') : `<span class="hint" style="font-weight:600;">任务看板</span>`;
  document.getElementById('btnClearNodeFilter')?.addEventListener('click', () => { switchNode('ALL'); });
  document.getElementById('btnToggleNodeScope')?.addEventListener('click', () => {
    state.nodeTaskScope = state.nodeTaskScope === 'node' ? 'all' : 'node';
    render();
  });
  document.getElementById('btnClearRepoFilter')?.addEventListener('click', () => { state.repo = 'ALL'; render(); });
  document.getElementById('btnClearStatusFilter')?.addEventListener('click', () => { state.statusFilter = 'ALL'; render(); });

  renderProjectBoard(isAll);
  renderReadyStrip();
  renderResourceStrip(isAll);

  const query = (state.search || '').trim().toLowerCase();
  const scopeFilterActive = !isAll && hasPeers() && hasWorkerRoles && state.nodeTaskScope === 'node';
  const preNodeTasks = state.tasks.filter(t => {
    if (state.repo !== 'ALL' && t.repo !== state.repo) return false;
    if (state.statusFilter !== 'ALL' && t.status !== state.statusFilter) return false;
    if (!query) return true;
    return [t.id, t.title, t.repo, t.doer, t.assignee, t.note]
      .some(v => String(v ?? '').toLowerCase().includes(query));
  });
  const baseTasks = scopeFilterActive ? preNodeTasks.filter(taskBelongsToNode) : preNodeTasks;
  const hiddenByNodeCount = scopeFilterActive ? Math.max(0, preNodeTasks.length - baseTasks.length) : 0;
  const doneCount = baseTasks.filter(t => ['done', 'cancelled'].includes(t.status)).length;
  const doneBtn = document.getElementById('btnShowDone');
  if (doneBtn) {
    doneBtn.textContent = state.showDone ? `隐藏已完成 (${doneCount})` : `已完成 (${doneCount})`;
    doneBtn.classList.toggle('active', state.showDone);
  }
  const filtered = state.showDone ? baseTasks : baseTasks.filter(t => t.status !== 'done');
  const allCols = [
    { key: 'todo', label: '待做', dot: 'primary' },
    { key: 'running', label: '正在做', dot: 'ok pulse' },
    { key: 'review', label: '待验收', dot: 'warn' },
    { key: 'blocked', label: '卡住', dot: 'bad' },
    ...(state.showDone ? [{ key: 'done', label: '已完成', dot: '' }] : []),
  ];
  const cols = state.statusFilter === 'ALL' ? allCols : allCols.filter(c => c.key === state.statusFilter);
  const boardEl = document.getElementById('board');
  // The columns scroll by themselves and are drawn anew with every update: stay where the reader was.
  const scrolled = new Map([...boardEl.querySelectorAll('[data-scroll]')].map(el => [el.dataset.scroll, el.scrollTop]));
  document.getElementById('btnViewBoard')?.classList.toggle('active', state.view !== 'list');
  document.getElementById('btnViewList')?.classList.toggle('active', state.view === 'list');
  document.getElementById('btnViewDeps')?.classList.toggle('active', state.view === 'deps');
  if (state.view === 'deps') renderDeps(boardEl, query ? new Set(baseTasks.map(t => `${t.repo}#${t.id}`)) : null);
  else if (state.view === 'list') {
    boardEl.className = '';
    const stLabel = { todo: ['待做', ''], running: ['正在做', 'ok'], review: ['待验收', 'warn'], blocked: ['卡住', 'bad'], done: ['已完成', 'ok'], cancelled: ['已放弃', ''] };
    boardEl.innerHTML = filtered.length
      ? `<div class="list-scroll" data-scroll="list"><table class="list-table"><thead><tr>${sortHead('id', '#')}${sortHead('status', '状态')}${sortHead('title', '标题')}${sortHead('project', '项目')}${sortHead('who', '谁做')}${sortHead('time', '进度时间')}<th>备注</th></tr></thead><tbody>${
          FleetPlain.sortTasks(filtered, state.sort, { project: t => projectDisplayLabel(t.repo), who: taskWho, time: FleetPlain.timeOf }).map(t => {
            const [sl, sc] = stLabel[t.status] ?? [t.status, ''];
            const hit = (st?.conflicts ?? []).some(c => c.repo === t.repo && c.tasks.includes(t.id));
            return `<tr data-task-repo="${esc(t.repo)}" data-task-id="${esc(t.id)}"${t.pendingId ? ' data-pending="1"' : ''}>` +
              `<td style="font-variant-numeric:tabular-nums;color:var(--muted);">${t.pendingId ? '…' : esc(t.id)}</td>` +
              `<td><span class="pill ${sc}">${esc(sl)}</span>${t.sending ? ' <span class="pill warn">提交中…</span>' : ''}</td>` +
              `<td><b data-no-i18n>${esc(t.title)}</b></td>` +
              `<td class="hint" title="${esc(t.repo)}">${esc(projectDisplayLabel(t.repo))}</td>` +
              `<td class="hint" title="${esc(t.doer || t.assignee || '')}">${esc(taskWho(t) || '谁有空谁做')}</td>` +
              `<td class="hint col-time">${timeHtml(t)}</td>` +
              `<td>${whyHtml(t)}<div class="meta" style="gap:4px;">${renderTaskScheduleChips(t)}${hit ? '<span class="pill warn">改同文件</span>' : ''}</div></td>` +
              `</tr>`;
          }).join('')
        }</tbody></table></div>`
      : `<div class="empty-state"><div>${query ? '没有匹配的任务' : hiddenByNodeCount > 0 ? '这台电脑暂无相关任务' : '暂无任务'}</div>${hiddenByNodeCount > 0 ? `<button type="button" class="sm" data-show-all-scope>看项目全部 (${hiddenByNodeCount})</button>` : fleetProjects().length && !query ? '<span class="hint">点右上角「派任务」，或者在负责人会话里说一声</span>' : ''}</div>`;
  } else {
    boardEl.className = `${cols.length === 1 ? 'board one-col' : cols.length === 5 ? 'board cols-5' : 'board'}${filtered.length ? ' has-tasks' : ''}`;
    boardEl.style.setProperty('--cols', `repeat(${cols.length}, minmax(0, 1fr))`);
    boardEl.innerHTML = cols.map(col => {
      const all = filtered.filter(t => t.status === col.key);
      const cut = col.key === 'done' && !state.doneAll && !query && all.length + filtered.filter(t => t.status === 'cancelled').length > DONE_SHOWN;
      const items = col.key === 'done' ? FleetPlain.latestFirst([...all, ...filtered.filter(t => t.status === 'cancelled')]).slice(0, cut ? DONE_SHOWN : undefined) : all;
      const emptyHtml = col.key === 'todo' && hiddenByNodeCount > 0
        ? `<div class="empty-state"><span>这台电脑暂无相关任务</span><button type="button" class="sm" data-show-all-scope>看项目全部 (${hiddenByNodeCount})</button></div>`
        : col.key === 'todo' && fleetProjects().length && !query
        ? `<div class="empty-state"><span>没有待做的任务</span>${isLocalExecutiveNode() ? '<button type="button" class="sm" data-new-task>派任务</button>' : ''}</div>`
        : `<div class="empty-state"><span>${query ? '没找到' : '没有'}</span></div>`;
      return `<div class="col ${items.length ? '' : 'col-empty'}"><h3><span class="col-title"><i class="dot ${col.dot}"></i>${col.label}</span><span class="col-count">${col.key === 'done' ? all.length + filtered.filter(t => t.status === 'cancelled').length : all.length}</span></h3><div class="col-body" data-scroll="${col.key}">${
        items.map(t => {
          const hit = (st?.conflicts ?? []).some(c => c.repo === t.repo && c.tasks.includes(t.id));
          const who = taskWho(t);
          const extra = [t.claim?.epoch ? `第 ${t.claim.epoch} 次` : '', t.claim?.runId].filter(Boolean).join(' · ');
          const liveRun = t.status === 'running' && t.claim?.status !== 'quota_wait' ? findActiveRunForTask(t.repo, t.id, t.claim?.runId) : null;
          const liveBadge = liveRun?.progress?.filesChanged
            ? `<span class="tag-chip ok detail-only" title="改了多少行">+${esc(liveRun.progress.insertions || 0)}/-${esc(liveRun.progress.deletions || 0)}</span>`
            : '';
          const notePreview = t.note
            ? String((FleetPlain.noteLines(t.note, { roles: projectRoles(t.repo), cliName: cliLabel }) || []).find(Boolean) ?? '').trim().slice(0, 90)
            : '';
          return `<div class="card st-${esc(t.status)}" data-task-repo="${esc(t.repo)}" data-task-id="${esc(t.id)}"${t.pendingId ? ' data-pending="1"' : ''}>
            ${state.repo === 'ALL' ? `<div class="card-proj-tag">${esc(projectDisplayLabel(t.repo))}</div>` : ''}
            <div class="card-title" data-no-i18n>${t.pendingId ? esc(t.title) : `#${t.id} ${esc(t.title)}`}</div>
            <div class="meta">
              ${t.sending ? '<span class="pill warn">提交中…</span>' : ''}
              ${t.status === 'cancelled' ? '<span class="pill">已放弃</span>' : ''}
              ${who ? `<span class="pill" title="${esc(t.doer || t.assignee)}">${esc(who)}</span>` : ''}
              ${liveBadge}
              ${renderTaskScheduleChips(t)}
              ${hit ? `<span class="pill warn">改同文件</span>` : ''}
            </div>
            ${timeHtml(t)}
            ${whyHtml(t)}
            ${notePreview ? `<div class="card-note detail-only">${esc(notePreview)}</div>` : ''}
            ${extra ? `<div class="meta detail-only">${esc(extra)}</div>` : ''}
          </div>`;
        }).join('') || emptyHtml
      }${cut ? `<button type="button" class="sm" data-done-all>再看更早的 ${all.length + filtered.filter(t => t.status === 'cancelled').length - items.length} 个</button>` : ''}</div></div>`;
    }).join('');
  }
  boardEl.querySelectorAll('[data-sort]').forEach(b => {
    b.onclick = () => {
      const key = b.dataset.sort;
      state.sort = state.sort.key !== key ? { key, dir: 'asc' } : state.sort.dir === 'asc' ? { key, dir: 'desc' } : {};
      try { localStorage.setItem('af_sort', JSON.stringify(state.sort)); } catch { /* private window */ }
      render();
      document.querySelector(`[data-sort="${key}"]`)?.focus();
    };
  });
  boardEl.querySelectorAll('[data-scroll]').forEach(el => { el.scrollTop = scrolled.get(el.dataset.scroll) ?? 0; });
  boardEl.querySelector('[data-done-all]')?.addEventListener('click', () => { state.doneAll = true; render(); });
  boardEl.querySelector('[data-new-task]')?.addEventListener('click', openNewTaskModal);
  boardEl.querySelector('[data-show-all-scope]')?.addEventListener('click', () => { state.nodeTaskScope = 'all'; render(); });
  boardEl.querySelectorAll('[data-task-repo]').forEach(card => {
    card.tabIndex = 0;
    card.onkeydown = e => { if (e.key === 'Enter' && e.target === card) card.click(); };
    card.onclick = () => {
      if (card.dataset.pending) return showToast('正在提交，稍等一下', 'warn');
      openTask(card.dataset.taskRepo, Number(card.dataset.taskId));
    };
  });

  const doc = state.doctor;
  const healthEl = document.getElementById('health');
  if (isAll) {
    // The computer cards above already show every AI, its quota and what needs doing.
    healthEl.style.display = 'none';
  } else if (doc) {
    healthEl.style.display = 'flex';
    const clis = (doc.clis ?? []).filter(c => c.installed && !c.disabled);
    const found = (doc.discoveredClis ?? []).length;
    const lack = (doc.recommendedClis ?? []).length;
    const addBtn = `<button type="button" class="sm ${found ? 'warn-btn' : ''}" onclick="openCliModal()">${found ? `发现 ${found} 个没接入的 AI` : lack ? `还能装 ${lack} 个 AI` : '安装、添加'}</button>`;
    const verFmt = fmtVersion(state.config?.version);
    const ver = verFmt ? `<span>版本 <b>${esc(verFmt)}</b></span>` : '';
    const sb = doc.environment?.sandbox;
    const sbBadge = sb
      ? (sb.osIsolated
          ? `<span title="AI 干活时看不到这台电脑上的其他文件"><i class="dot ok"></i>隔离运行</span>`
          : `<span title="AI 干活时能看到这台电脑上的其他文件，只是密钥不会给它"><i class="dot warn"></i>没有隔离</span>`)
      : '';
    const autoSt = state.config?.autoStart;
    let autoHtml = '';
    if (autoSt) {
      const en = Boolean(autoSt.enabled);
      const cls = en ? 'ok' : 'warn';
      const label = !autoSt.supported ? '开机自启：当前环境不支持' : en ? '开机自启：已开启' : '开机自启：未开启';
      const toggleBtn = autoSt.supported
        ? `<button class="sm" id="btnAutoStart" onclick="toggleAutoStart(${!en}, this)">${en ? '关闭自启' : '开启开机自启'}</button>`
        : '';
      const restartLabel = autoSt.runningUnderService ? '重启' : '转到后台运行';
      const restartBtn = state.config?.canRestart === false
        ? ''
        : `<button type="button" class="sm" id="btnRestart" onclick="restartService()">${restartLabel}</button>`;
      autoHtml = `<span class="detail-only" style="margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;">` +
        `<span><i class="dot ${cls}"></i>${esc(label)}</span>${toggleBtn}${restartBtn}</span>`;
    }
    const siSum = signinSummaryOf(state.signin ?? state.status?.signin);
    const signinBtnHtml = siSum ? `<button class="sm" id="btnSignin" onclick="openSigninPage()">${signinPillInfo(siSum).text}</button>` : '';
    healthEl.innerHTML =
      `<span><b>${esc(nodeName(state.activeNode))} 的 AI 和额度</b></span><span class="detail-only health-tech">剩 ${esc(doc.environment?.freeDiskGb ?? '?')}GB${ver}${sbBadge}</span>` +
      `${addBtn}${signinBtnHtml}${ghQuotaChip(realNode(state.activeNode))}${autoHtml}` +
      (clis.length ? `<div class="acct-grid" style="flex-basis:100%;">${acctTiles(state.activeNode, clis)}</div>` : '<span class="meta">没有可用的 AI 工具</span>');
    bindAcctTiles(healthEl);
    loadGhQuota();
  } else if (isRemote) {
    healthEl.style.display = 'flex';
    healthEl.innerHTML = `<span><b>${esc(nodeName(state.activeNode))}</b></span><span class="meta">正在读取...</span>`;
  }
  followDrawer();
}

const NEED_NAMES = { 'ram:high': '大内存', gpu: '显卡', comfyui: 'ComfyUI', unity: 'Unity', lfs: '大文件支持' };

function taskBelongsToNode(t) {
  const pc = String(state.status?.pc || state.config?.pc || nodeName(state.activeNode) || '').trim().toLowerCase();
  const nodeProj = (state.config?.projects ?? []).find(p => p.repo === t.repo);
  if (!nodeProj) return false;
  const nodeRoles = nodeProj.roles ?? [];
  if (nodeRoles.length === 0) return true; // observe-only / commander node
  if ((state.status?.activeRuns ?? []).some(r => r.repo === t.repo && (Number(r.task) === Number(t.id) || (Array.isArray(r.tasks) && r.tasks.includes(t.id))))) return true;
  if (t.targetPc) return String(t.targetPc).trim().toLowerCase() === pc;
  const parseAt = val => {
    const s = String(val ?? '').trim();
    if (!s) return { role: '', pc: '' };
    const idx = s.lastIndexOf('@');
    if (idx === -1) return { role: s, pc: '' };
    return { role: s.slice(0, idx).trim(), pc: s.slice(idx + 1).trim().toLowerCase() };
  };
  if (t.assignee) {
    const a = parseAt(t.assignee);
    if (a.pc && pc && a.pc !== pc) return false;
    if (a.pc && pc && a.pc === pc) return true;
    if (a.role && FleetPlain.hasRole(a.role, nodeRoles)) return true;
    return false;
  }
  const claimPc = String(t.claim?.pc ?? '').trim().toLowerCase();
  if (claimPc && pc) return claimPc === pc;
  const lastPc = String(t.lastRun?.pc ?? '').trim().toLowerCase();
  if (lastPc && pc && t.status !== 'todo') return lastPc === pc;
  if (t.doer) {
    const d = parseAt(t.doer);
    if (d.pc && pc && d.pc === pc) return true;
    if (d.pc && pc && d.pc !== pc) return false;
    if (d.role && FleetPlain.hasRole(d.role, nodeRoles)) return true;
  }
  if (t.claim?.role && FleetPlain.hasRole(t.claim.role, nodeRoles)) return true;
  if (t.status === 'todo' && !t.assignee && !t.targetPc && !t.doer) {
    return nodeRoles.some(r => !r.onlyNamed);
  }
  return false;
}

// Why a task waits, needs somebody or is stuck: one line on the card itself.
// Who takes a task is a matter of all the computers, whichever one the page is showing.
function rawNodes() {
  if (state.fleet?.nodes?.length && (state.activeNode === 'ALL' || hasPeers())) return state.fleet.nodes;
  // Without the others' answers, nobody can be called missing.
  return [{ id: state.activeNode, name: nodeName(state.activeNode), online: true, status: state.status, doctor: state.doctor, projects: state.config?.projects, pending: hasPeers() || !state.config?.projects }];
}

function whyNodes(t) {
  const fleet = rawNodes() === state.fleet?.nodes;
  return rawNodes().map(n => ({
    pc: n.status?.pc || n.name || n.id, online: n.online !== false, pending: n.pending, paused: n.status?.paused, runs: n.status?.activeRuns,
    capabilities: n.status?.capabilities, slots: n.status?.slots, clis: n.doctor?.clis,
    roles: (n.projects ?? []).find(p => p.repo === t.repo)?.roles ?? [],
    alerts: fleet ? (state.fleet.alerts ?? []).filter(a => a.nodeId === n.id) : state.status?.alerts,
  }));
}

function taskWhy(t) {
  return FleetPlain.why(t, {
    tasks: state.tasks.filter(x => x.repo === t.repo),
    nodes: whyNodes(t),
    roles: projectRoles(t.repo), cliName: cliLabel, reviewer: hasReviewer(t), sequential: state.config?.schedulePolicy?.mode === 'sequential',
    merging: rawNodes().flatMap(n => n.projects ?? []).find(p => p.repo === t.repo && p.merging)?.merging,
  });
}

function whyHtml(t) {
  const w = t.sending ? { tone: '', text: '正在提交…' } : taskWhy(t);
  if (!w) return '';
  // The press goes on to the card, which opens the task with the way out on top.
  const fix = w.fix && isLocalExecutiveNode() ? '<button type="button" class="sm primary card-fix">去解决</button>' : '';
  return `<div class="card-why ${w.tone}" title="${esc(w.text)}"><span>${esc(w.text)}</span></div>${fix}`;
}

const DONE_SHOWN = 8;

const elapsedText = (verb, since) => {
  const span = FleetPlain.spanText(Date.now() - since);
  return Date.now() - since < 1000 || !span ? '刚刚' : `${verb} ${span}`;
};

// When it was handed out, started or came back, and how long that is or took. The step it is at, while running.
function timeHtml(t) {
  const line = FleetPlain.timeLine(t);
  const run = t.status === 'running' && !t.phase && t.claim?.status !== 'quota_wait' ? findActiveRunForTask(t.repo, t.id, t.claim?.runId) : null;
  const step = run?.progress?.label || run?.progress?.phase;
  const parts = [];
  if (line) {
    parts.push(`<span data-no-i18n>${esc(FleetPlain.clock(line.at))}</span> <span>${line.word}</span>`);
    if (line.since) parts.push(`<span data-since="${line.since}" data-verb="${line.verb}">${esc(elapsedText(line.verb, line.since))}</span>`);
    else if (line.used) parts.push(`<span>${esc(`用时 ${FleetPlain.spanText(line.used)}`)}</span>`);
  }
  if (step) parts.push(`<span>${esc(step)}</span>`);
  return parts.length ? `<div class="card-time">${parts.join(' · ')}</div>` : '';
}

// Only the words that count up change; the page is not drawn anew, and nothing happens while it is out of sight.
setInterval(() => {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('[data-since]')) {
    const text = elapsedText(el.dataset.verb, Number(el.dataset.since));
    if (el.dataset.shown !== text) el.textContent = el.dataset.shown = text;
  }
}, 20_000);

function renderTaskScheduleChips(t) {
  const chips = [];
  if (Array.isArray(t.needs) && t.needs.length) {
    chips.push(`<span class="tag-chip detail-only" title="电脑要有这些">需要 ${esc(t.needs.map(n => NEED_NAMES[n] ?? n).join('、'))}</span>`);
  }
  if (t.slots && typeof t.slots === 'object' && Object.keys(t.slots).length) {
    const label = Object.entries(t.slots).map(([k, v]) => (Number(v) === 1 ? k : `${k}:${v}`)).join(',');
    chips.push(`<span class="tag-chip warn detail-only" title="很吃性能，同一台电脑一次只做一个">${esc(label === 'heavy' ? '重活' : `占用 ${label}`)}</span>`);
  }
  if (t.targetPc) chips.push(`<span class="tag-chip" title="只在这台电脑上做">只在 ${esc(t.targetPc)}</span>`);
  if (t.parallelGroup) chips.push(`<span class="tag-chip detail-only" title="同组的可以一起做">可同时做${t.parallelGroup === 'A' ? '' : ` ${esc(t.parallelGroup)}`}</span>`);
  return chips.join('');
}

function describeEvent(e) {
  const task = e.task ? `#${esc(e.task)}${e.title ? ` ${esc(stripTitlePrefix(e.title, e.task))}` : ''}` : '';
  const who = e.role ? `${esc(roleLabel(e.role, e.repo))}（${esc(cliLabel(e.cli))}）` : '';
  switch (e.event) {
    case 'run_start': return { text: `${who} ${e.continued ? '接着原来的会话做' : '开始做'} ${task}` };
    case 'run_end': return e.status === 'asked' ? { text: `${who} 做 ${task} 时有事要问` } : e.status === 'done' || e.status === 'partial'
      ? { text: `${who} 交回 ${task}，等着测试合并` }
      : { bad: true, text: `${who} 没做成 ${task}（${esc({ blocked: '遇到阻塞', env_error: '登录、额度或环境有问题', aborted: '中途停了', quota_wait: '等额度恢复' }[e.status] || e.status)}）` };
    case 'review_start': return { text: `AI 开始${e.question ? '回答提问' : '验收'} ${task}` };
    case 'review_skipped': return { text: `${task} 已经有人验收过，AI 这次的结论没有写入${e.note ? `：${esc(e.note)}` : ''}` };
    case 'review_error': return { text: `AI 验收或回答没做成 ${task}：${esc(e.error || '')}`, bad: true };
    case 'task_review': return { text: `${{ accept: '验收通过', redo: e.wasBlocked ? '重新派出去' : '打回返工', answer: '回答了提问，接着做', escalate: '负责人拿不准，交给总经理', user: '要你定' }[e.verdict] ?? '验收'} ${task}` };
    case 'task_edit': return { text: `${{ drop: '不做了', restore: '放回待做', reassign: '换人做', unwait: '不再干等' }[e.verdict] ?? '改了'} ${task}` };
    case 'sent_back': return { text: `${task} 没合进去，系统让它接着改${e.note ? `：${esc(e.note)}` : ''}` };
    case 'intervene': return { text: `让 ${who} 接手 ${task}` };
    case 'dispatch_error': return { bad: true, text: `${task} 没能开工：${esc(e.error || '')}` };
    default: return { bad: true, text: `读不到任务表：${esc(e.error || '')}` };
  }
}

// Session titles start with `<project><task id> `; the project is shown separately here.
function stripTitlePrefix(title, taskId) {
  const m = new RegExp(`^\\S*${Number(taskId)} (.*)$`).exec(String(title));
  return m ? m[1] : String(title);
}

function fmtEventTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = fmtShortTime(iso);
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function renderActivity(isAll) {
  const el = document.getElementById('activity');
  const events = (isAll
    ? (state.fleet?.nodes ?? []).flatMap(n => (n.status?.recentEvents ?? []).map(e => ({ ...e, nodeName: n.name || n.id })))
    : (state.status?.recentEvents ?? []))
    .filter(e => state.repo === 'ALL' || e.repo === state.repo)
    .sort((x, y) => String(y.ts).localeCompare(String(x.ts)))
    .slice(0, 6);
  el.style.display = 'flex';
  el.innerHTML = `<h2 class="section-title" style="margin:0;">最近动态</h2>` + (events.length
    ? events.map(e => {
        const d = describeEvent(e);
        const where = [e.repo ? projectDisplayLabel(e.repo) : '', e.nodeName].filter(Boolean).map(esc).join(' · ');
        return `<div class="activity-row ${d.bad ? 'bad' : ''}"><time>${esc(fmtEventTime(e.ts))}</time><div><span>${d.text}</span> <span class="hint">${where}</span></div></div>`;
      }).join('')
    : `<div class="hint">暂无最近动态</div>`);
}

function renderProjectBoard(isAll) {
  const el = document.getElementById('projectBoard');
  if (!el) return;
  const configuredProjects = isAll ? [] : (state.config?.projects ?? []);
  const nodeProjects = isAll
    ? (state.fleet?.nodes ?? []).flatMap(n => (n.projects ?? []).map(p => ({ ...p, nodeName: n.name || n.id })))
    : [];
  const repoSet = (!isAll && configuredProjects.length > 0)
    ? new Set(configuredProjects.map(p => p.repo).filter(Boolean))
    : new Set([
        ...configuredProjects.map(p => p.repo),
        ...nodeProjects.map(p => p.repo),
        ...state.tasks.map(t => t.repo),
      ].filter(Boolean));
  const repos = [...repoSet];
  document.body.classList.toggle('no-projects', repos.length === 0);
  if (repos.length === 0) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const activeRuns = isAll
    ? (state.fleet?.nodes ?? []).flatMap(n => (n.status?.activeRuns ?? []).map(r => ({ ...r, nodeName: n.name || n.id })))
    : (state.status?.activeRuns ?? []);

  el.style.display = 'grid';
  el.innerHTML = repos.map(repo => {
    const localCfg = configuredProjects.find(p => p.repo === repo);
    const meta = getProjectMeta(repo);
    const displayTitle = meta?.displayName || (repo.split('/').pop() || repo);
    const projRoles = isAll
      ? nodeProjects.filter(p => p.repo === repo).flatMap(p => (p.roles ?? []).map(r => ({ ...r, nodeName: p.nodeName })))
      : (localCfg?.roles ?? []);
    const isObserveOnly = Boolean(localCfg && projRoles.length === 0);
    const modeBadge = localCfg || (isAll && nodesWith(repo).length && !projRoles.length)
      ? (isObserveOnly || !projRoles.length ? '<span class="pill">只看进度</span>' : `<span class="pill ok">${projRoles.length} 个岗位</span>`)
      : (projRoles.length ? `<span class="pill ok">${projRoles.length} 个岗位</span>` : '<span class="pill">没有岗位</span>');

    const projTasks = state.tasks.filter(t => t.repo === repo);
    const runningCnt = projTasks.filter(t => t.status === 'running').length;
    const reviewCnt = projTasks.filter(t => t.status === 'review').length;
    const blockedCnt = projTasks.filter(t => t.status === 'blocked').length;
    const todoCnt = projTasks.filter(t => t.status === 'todo').length;
    const simplePills = [
      runningCnt ? `<span class="pill ok">正在做 ${runningCnt}</span>` : '',
      reviewCnt ? `<span class="pill warn">待验收 ${reviewCnt}</span>` : '',
      blockedCnt ? `<span class="pill bad">卡住 ${blockedCnt}</span>` : '',
      todoCnt ? `<span class="pill">待做 ${todoCnt}</span>` : '',
    ].filter(Boolean);
    const simpleSummaryHtml = `<div class="meta simple-only">${simplePills.length ? simplePills.join('') : '<span class="hint">空闲</span>'}</div>`;
    const holders = isAll
      ? (state.fleet?.nodes ?? []).filter(n => (n.projects ?? []).some(p => p.repo === repo && p.roles?.length))
        .map(n => ({ name: n.name || n.id, away: n.online === false && !n.pending, paused: Boolean(n.status?.paused) }))
      : projRoles.length ? [{ name: state.status?.pc || nodeName(state.activeNode), away: false, paused: Boolean(state.status?.paused) }] : [];
    const stalled = todoCnt ? FleetPlain.nobodyFree(holders) : '';
    const runsHere = activeRuns.filter(r => r.repo === repo);
    const activeRoleSet = new Set(runsHere.map(r => r.role).filter(Boolean));
    const peopleChips = [];
    for (const r of runsHere) {
      const tag = r.nodeName ? ` · ${esc(r.nodeName)}` : '';
      peopleChips.push(`<span class="person-chip running" title="正在执行 #${esc(r.task)}"><i class="dot ok pulse" style="width:6px;height:6px;"></i>#${esc(r.task)} ${esc(roleLabel(r.role, repo))}（${esc(cliLabel(r.cli))}${tag}）</span>`);
    }
    const seenLabels = new Set();
    for (const r of projRoles) {
      const lbl = `${r.id}(${r.cli})`;
      if (activeRoleSet.has(r.id) || seenLabels.has(lbl)) continue;
      seenLabels.add(lbl);
      const tag = r.nodeName ? ` · ${r.nodeName}` : '';
      peopleChips.push(`<span class="person-chip" title="岗位 ${esc(r.id)}">${esc(roleLabel(r.id, repo))}（${esc(cliLabel(r.cli))}${esc(tag)}）</span>`);
    }
    for (const t of projTasks) {
      if (!['todo', 'running'].includes(t.status)) continue;
      const who = String(t.assignee || t.doer || '').split('@')[0].trim();
      if (!who || activeRoleSet.has(who) || seenLabels.has(who) || FleetPlain.hasRole(who, projRoles)) continue;
      seenLabels.add(who);
      peopleChips.push(`<span class="person-chip muted" title="任务点名要它做，但没有电脑设了这个岗位">${esc(roleLabel(who, repo))} · 没有电脑接</span>`);
    }
    if (peopleChips.length === 0) {
      peopleChips.push('<span class="person-chip muted">还没有电脑接这个项目</span>');
    }

    const sel = state.repo === repo ? 'selected' : '';
    return `<div class="proj-card ${sel}" data-card-repo="${esc(repo)}" tabindex="0" role="button" aria-pressed="${Boolean(sel)}" title="点一下只看这个项目的任务">` +
      `<div class="proj-card-head">` +
        `<div><div class="proj-card-title">${esc(displayTitle)}</div><div class="proj-card-sub detail-only">${esc(repo)}</div></div>` +
        `<div class="proj-card-actions">${modeBadge}` +
        (isLocalExecutiveNode() ? `<button type="button" class="sm detail-only" data-copy-lead="${esc(repo)}" title="贴给一个 AI 会话，它就是这个项目的负责人">复制负责人开场白</button>` : '') +
        (memoryOf(repo)?.waiting && isLocalExecutiveNode() ? `<button type="button" class="sm warn-btn" data-card-memory="${esc(repo)}" title="验收时 AI 觉得以后也要照着做的事，你点头才算数">${memoryOf(repo).waiting} 条记忆待确认</button>` : '') +
        (localCfg || (isAll && nodesWith(repo).length) ? `<button type="button" class="sm" data-card-manage="${esc(repo)}">${projRoles.length ? '设置' : '安排 AI 来做'}</button>` : '') +
        `</div>` +
      `</div>` +
      `${simpleSummaryHtml}` +
      (stalled ? `<div class="hint card-stalled">${esc(stalled)}</div>` : '') +
      `<div class="proj-people detail-only">${peopleChips.join('')}</div>` +
    `</div>`;
  }).join('');

  el.querySelectorAll('[data-card-repo]').forEach(card => {
    card.onclick = e => {
      if (e.target.closest('button')) return;
      const target = card.dataset.cardRepo;
      state.repo = state.repo === target ? 'ALL' : target;
      render();
    };
  });
  el.querySelectorAll('[data-copy-lead]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      const repo = btn.dataset.copyLead;
      const ok = await copyCmd(buildLeadPrompt(repo));
      showToast(ok ? `已复制「${projectDisplayLabel(repo)} | 负责人」开场白` : '复制失败', ok ? 'ok' : 'warn');
    };
  });
  el.querySelectorAll('[data-card-memory]').forEach(btn => {
    btn.onclick = e => { e.stopPropagation(); openMemoryModal(btn.dataset.cardMemory); };
  });
  el.querySelectorAll('[data-card-manage]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      const repo = btn.dataset.cardManage;
      const ids = nodesWith(repo);
      openProjectModal(repo, state.activeNode === 'ALL' ? (ids.find(id => nodeProject(id, repo)?.roles?.length) ?? ids[0]) : null);
    };
  });
}

function renderReadyStrip() {
  const el = document.getElementById('readyStrip');
  if (!el) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem('af_ready_dismissed') === '1'; } catch { /* ignore */ }
  if (dismissed || !state.localConfig) {
    el.style.display = 'none';
    return;
  }
  const ghOk = Boolean(state.localGithub?.loggedIn || state.github?.loggedIn);
  const allClis = [
    ...(state.doctor?.clis ?? []),
    ...(state.fleet?.nodes ?? []).flatMap(n => n.doctor?.clis ?? []),
  ];
  const cliOk = allClis.some(c => c.installed && !c.disabled);
  const projOk = fleetProjects().length > 0;
  const needGh = usesGithub() !== false;
  const steps = [needGh ? ghOk : null, cliOk, projOk].filter(ok => ok !== null);
  const doneCnt = steps.filter(Boolean).length;
  if (doneCnt >= steps.length) {
    el.style.display = 'none';
    return;
  }
  const chip = (ok, label, id) => ok
    ? `<span class="pill ok">✓ ${label}</span>`
    : `<button type="button" class="sm" data-ready-go="${id}">待完成：${label}</button>`;
  el.style.display = 'flex';
  el.innerHTML =
    `<div class="ready-items"><b>快速就绪 ${doneCnt}/${steps.length}</b>` +
      (needGh ? chip(ghOk, projOk ? '登录 GitHub' : '登录 GitHub（项目存在自己电脑上可不登）', 'gh') : '') +
      chip(cliOk, '准备 1 个可用 AI', 'cli') +
      chip(projOk, '加入 1 个项目', 'proj') +
    `</div>` +
    `<div style="display:flex;gap:6px;align-items:center;">` +
      `<button type="button" class="sm primary" data-ready-go="wizard">打开向导</button>` +
      `<button type="button" class="close-x" aria-label="收起就绪清单" data-ready-go="dismiss">✕</button>` +
    `</div>`;
  el.querySelectorAll('[data-ready-go]').forEach(btn => {
    btn.onclick = () => {
      const go = btn.dataset.readyGo;
      if (go === 'gh') document.getElementById('btnGithub')?.click();
      else if (go === 'cli') openCliModal();
      else if (go === 'proj') openProjectModal(null);
      else if (go === 'wizard') location.href = '/guide';
      else if (go === 'dismiss') {
        try { localStorage.setItem('af_ready_dismissed', '1'); } catch { /* ignore */ }
        el.style.display = 'none';
      }
    };
  });
}

function renderKpiStrip(st, liveTasks = null) {
  const el = document.getElementById('kpiStrip');
  if (!el) return;
  if (!st && !liveTasks) {
    el.innerHTML = '';
    return;
  }
  const c = Array.isArray(liveTasks)
    ? {
        todo: liveTasks.filter(t => t.status === 'todo').length,
        running: liveTasks.filter(t => t.status === 'running').length,
        review: liveTasks.filter(t => t.status === 'review').length,
        blocked: liveTasks.filter(t => t.status === 'blocked').length,
      }
    : (st?.counts || {});
  const trouble = (st?.alerts ?? []).some(a => a.level === 'bad' || a.code === 'node_offline');
  const card = (key, label, accent, dot, sub) => {
    const n = c[key] ?? 0;
    return `<div class="kpi-card ${n > 0 ? accent : ''} ${state.statusFilter === key ? 'active' : ''}" data-kpi-filter="${key}" tabindex="0" role="button" aria-pressed="${state.statusFilter === key}">` +
      `<div class="kpi-label"><span>${label}</span><i class="dot ${n > 0 ? dot : ''}"></i></div>` +
      `<div class="kpi-val">${n}</div><div class="kpi-sub">${sub(n)}</div></div>`;
  };
  // The board already shows these four numbers on its columns; narrow screens and the list need them.
  el.classList.toggle('dup', state.view !== 'list' && state.statusFilter === 'ALL');
  el.innerHTML =
    card('todo', '待做', '', 'primary', n => (n ? '排队中' : '没有排队的')) +
    card('running', '正在做', 'accent-ok', 'ok pulse', n => (n ? '点一下只看这些' : '空闲')) +
    card('review', '待验收', 'accent-warn', 'warn', n => (n ? '点一下开始验收' : '没有要验收的')) +
    card('blocked', '卡住', 'accent-bad', 'bad', n => (n ? '点一下看原因' : trouble ? '先看上面的提醒' : '没有卡住的'));
  el.querySelectorAll('[data-kpi-filter]').forEach(card => {
    card.onclick = () => {
      const f = card.dataset.kpiFilter;
      state.statusFilter = state.statusFilter === f ? 'ALL' : f;
      render();
    };
  });
}

function renderResourceStrip(isAll) {
  const el = document.getElementById('resourceStrip');
  if (!el) return;
  const meterHtml = (label, cur, max) => {
    const safeMax = Math.max(0, Number(max ?? 0));
    if (safeMax === 0 && cur === 0) return '';
    const pct = safeMax > 0 ? Math.min(100, Math.round((cur / safeMax) * 100)) : 100;
    const cls = pct >= 100 ? 'bad' : pct >= 70 ? 'warn' : '';
    return `<span class="meter-wrap"><span class="hint">${esc(label)}</span><span class="meter"><span class="meter-fill ${cls}" style="width:${pct}%"></span></span><b>${cur}/${safeMax}</b></span>`;
  };
  if (isAll && state.fleet?.nodes?.length) {
    const nodes = state.fleet.nodes;
    const onlineNodes = nodes.filter(n => n.online);
    const runs = onlineNodes.flatMap(n => (n.status?.activeRuns ?? []).map(r => ({ ...r, nodeName: n.name || n.id })));
    const used = { total: runs.length, heavy: 0, gpu: 0 };
    const capTotal = { total: 0, heavy: 0, gpu: 0 };
    const scoreAgg = new Map();
    for (const n of onlineNodes) {
      const s = n.status?.slots || {};
      capTotal.total += Number(s.total ?? 2);
      capTotal.heavy += Number(s.heavy ?? 1);
      capTotal.gpu += Number(s.gpu ?? 0);
      for (const [cli, info] of Object.entries(n.cliScores ?? n.status?.cliScores ?? {})) {
        if (!info || !Number.isFinite(Number(info.score)) || Number(info.judged ?? 0) <= 0) continue;
        const prev = scoreAgg.get(cli) ?? { sum: 0, n: 0 };
        prev.sum += Number(info.score);
        prev.n += 1;
        scoreAgg.set(cli, prev);
      }
    }
    for (const r of runs) {
      used.heavy += Number(r.slots?.heavy ?? 0);
      used.gpu += Number(r.slots?.gpu ?? 0);
    }
    const disks = onlineNodes.map(n => Number(n.doctor?.environment?.freeDiskGb)).filter(Number.isFinite);
    const diskText = disks.length ? ` · 最低剩 ${Math.min(...disks)}GB` : '';
    const scorePills = [...scoreAgg.entries()]
      .sort((a, b) => (b[1].sum / b[1].n) - (a[1].sum / a[1].n))
      .slice(0, 4)
      .map(([cli, v]) => `<span class="tag-chip">${esc(cliLabel(cli))} ${Math.round((v.sum / v.n) * 100)}分</span>`)
      .join('');
    const runChips = runs.map(r =>
      `<button type="button" class="active-run-chip" data-open-run="${esc(r.repo)}" data-open-task="${esc(r.task)}" title="点击查看任务 #${esc(r.task)} 详情">` +
      `<i class="dot ok pulse" style="width:6px;height:6px;"></i>#${esc(r.task)} · ${esc(r.nodeName)} (${esc(cliLabel(r.cli))})</button>`
    ).join('');
    el.style.display = 'flex';
    el.innerHTML =
      `<div class="res-group"><span class="res-label">集群</span><span>在线 ${onlineNodes.length}/${nodes.length}${esc(diskText)}</span></div>` +
      `<div class="res-group"><span class="res-label">总并发</span>` +
        `${meterHtml('任务', used.total, capTotal.total)}` +
        `${meterHtml('重活', used.heavy, capTotal.heavy)}` +
        `${meterHtml('显卡', used.gpu, capTotal.gpu)}` +
      `</div>` +
      (scorePills ? `<div class="res-group detail-only"><span class="res-label">AI 评分</span>${scorePills}</div>` : '') +
      (runChips ? `<div class="res-group"><span class="res-label">正在做</span>${runChips}</div>` : '');
    el.querySelectorAll('[data-open-run]').forEach(btn => {
      btn.onclick = () => openTask(btn.dataset.openRun, Number(btn.dataset.openTask));
    });
    return;
  }
  if (isAll || !state.doctor) {
    el.style.display = 'none';
    return;
  }
  const env = state.doctor.environment || {};
  const caps = state.doctor.capabilities || state.status?.capabilities || [];
  const slots = state.status?.slots || state.config?.slots || { total: 2 };
  const runs = state.status?.activeRuns || [];
  const used = { total: runs.length, heavy: 0, gpu: 0 };
  for (const r of runs) {
    used.heavy += Number(r.slots?.heavy ?? 0);
    used.gpu += Number(r.slots?.gpu ?? 0);
  }
  const hwBits = [
    env.runtimeEnv || env.platform,
    env.memGb ? `${env.memGb}GB` : '',
    env.gpu || '',
  ].filter(Boolean).join(' · ');
  const capPills = caps.map(c => `<span class="tag-chip">${esc(c)}</span>`).join('');
  const runChips = runs.map(r =>
    `<button type="button" class="active-run-chip" data-open-run="${esc(r.repo)}" data-open-task="${esc(r.task)}" title="点击查看任务 #${esc(r.task)} 详情">` +
    `<i class="dot ok pulse" style="width:6px;height:6px;"></i>#${esc(r.task)} · ${esc(r.role)} (${esc(r.cli)})</button>`
  ).join('');
  el.style.display = 'flex';
  el.innerHTML =
    `<div class="res-group"><span class="res-label">硬件</span><span>${esc(hwBits || '未知')}</span></div>` +
    `<div class="res-group"><span class="res-label">同时能做</span>` +
      `${meterHtml('任务', used.total, slots.total ?? 2)}` +
      `${meterHtml('重活', used.heavy, slots.heavy ?? 1)}` +
      `${meterHtml('显卡', used.gpu, slots.gpu ?? 0)}` +
    `</div>` +
    (caps.length ? `<div class="res-group detail-only"><span class="res-label">能力</span>${capPills}</div>` : '') +
    (runChips ? `<div class="res-group"><span class="res-label">正在做</span>${runChips}</div>` : '');
  el.querySelectorAll('[data-open-run]').forEach(btn => {
    btn.onclick = () => openTask(btn.dataset.openRun, Number(btn.dataset.openTask));
  });
}

function fmtShortTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch { return ''; }
}
