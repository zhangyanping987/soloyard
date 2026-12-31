function closeSettingsThen(fn) {
  const rm = document.getElementById('relayModal');
  if (rm?.open) rm.close();
  fn();
}
document.getElementById('btnAddProject').onclick = () => openProjectModal(null);
document.getElementById('obAddFirst').onclick = () => openProjectModal(null);
document.getElementById('btnPeers').onclick = openPeersModal;
document.getElementById('btnTopClis').onclick = () => closeSettingsThen(openCliModal);
document.getElementById('btnAccountsMenu').onclick = () => openAccountsModal();
document.getElementById('btnFeedback').onclick = () => closeSettingsThen(() => FleetHelp.open());
document.getElementById('btnStats').onclick = openStatsModal;
document.getElementById('btnMemory').onclick = () => openMemoryModal();
document.getElementById('btnTransfer').onclick = () => closeSettingsThen(() => openTransferModal());
document.getElementById('btnAudit').onclick = () => closeSettingsThen(openAuditModal);
document.getElementById('btnGc').onclick = () => runMaintenanceGc();
document.getElementById('btnOpenWizard').onclick = () => { location.href = '/guide'; };
document.getElementById('btnOpenGuide').onclick = () => { window.open('/guide#manual', '_blank', 'noopener'); };
const moreBtn = document.getElementById('btnMoreMenu');
const morePop = document.getElementById('moreMenuPop');
if (moreBtn && morePop) {
  moreBtn.onclick = e => {
    e.stopPropagation();
    const open = morePop.classList.toggle('open');
    moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  morePop.addEventListener('click', e => {
    if (e.target.closest('button')) {
      morePop.classList.remove('open');
      moreBtn.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('#moreMenuWrap')) {
      morePop.classList.remove('open');
      moreBtn.setAttribute('aria-expanded', 'false');
    }
  });
}
// Simple shows projects, tasks and what needs you; detailed adds computers, activity and technical data.
function setMode(pro) {
  state.pro = pro;
  try { localStorage.setItem('af_mode', pro ? 'detail' : 'simple'); } catch { /* private window */ }
  render();
}
document.getElementById('btnModeSimple').onclick = () => setMode(false);
document.getElementById('btnModeDetail').onclick = () => setMode(true);

// --- Theme Switcher (auto / dark / light) ---
function applyTheme(mode) {
  state.theme = mode;
  try { localStorage.setItem('af_theme', mode); } catch { /* ignore */ }
  if (mode === 'dark' || mode === 'light') document.documentElement.dataset.theme = mode;
  else document.documentElement.removeAttribute('data-theme');
  const btn = document.getElementById('btnTheme');
  if (btn) {
    btn.textContent = mode === 'dark' ? '主题：夜间' : mode === 'light' ? '主题：浅色' : '主题：自动';
    btn.title = `当前主题：${mode === 'dark' ? '夜间' : mode === 'light' ? '浅色' : '跟随系统'}（点击切换）`;
  }
}
applyTheme(state.theme);
document.getElementById('btnTheme').onclick = () => {
  const order = ['auto', 'dark', 'light'];
  applyTheme(order[(order.indexOf(state.theme) + 1) % order.length]);
};

// --- Task Search & Kanban / List View Toggle ---
document.getElementById('taskSearch').addEventListener('input', e => {
  state.search = e.target.value;
  render();
});
function setViewMode(mode) {
  state.view = ['list', 'deps'].includes(mode) ? mode : 'board';
  try { localStorage.setItem('af_view', state.view); } catch { /* ignore */ }
  render();
}
document.getElementById('btnViewBoard').onclick = () => setViewMode('board');
document.getElementById('btnViewList').onclick = () => setViewMode('list');
document.getElementById('btnViewDeps').onclick = () => setViewMode('deps');
document.getElementById('btnShowDone')?.addEventListener('click', () => {
  state.showDone = !state.showDone;
  try { localStorage.setItem('af_show_done', state.showDone ? '1' : '0'); } catch { /* ignore */ }
  render();
});

// --- External AI Agent Setup Modal (MCP + Skill) ---
let cachedAgentSnippet = '';
async function openAgentModal() {
  showBoxError('agError', '');
  const sumEl = document.getElementById('agSummary');
  const snipEl = document.getElementById('agSnippet');
  const pickerEl = document.getElementById('agClientPicker');
  sumEl.innerHTML = '<span class="hint">正在找这台电脑上的 AI 软件...</span>';
  if (pickerEl) pickerEl.innerHTML = '';
  snipEl.textContent = '';
  document.getElementById('agentModal').showModal();
  try {
    const data = await fetch('/api/agent-setup').then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!data.ok) return showBoxError('agError', data.data.error || '读取失败');
    cachedAgentSnippet = JSON.stringify(data.data.mcpSnippet, null, 2);
    snipEl.textContent = cachedAgentSnippet;
    const clients = Array.isArray(data.data.clients) ? data.data.clients : [];
    if (pickerEl && clients.length) {
      pickerEl.innerHTML = clients.map(c => {
        const disabled = !c.detected;
        const checked = c.detected;
        return `<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;${disabled ? 'opacity:0.5;' : 'cursor:pointer;'}">` +
          `<input type="checkbox" data-ag-client="${esc(c.id)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''} style="width:auto;" />${esc(c.id)}${c.mcpConfigured ? ' ✓' : ''}</label>`;
      }).join('');
    }
    sumEl.innerHTML = clients.some(c => c.detected) ? '' : '<div class="banner"><div>没找到能自动接入的 AI 软件，可以在下面手动接入。</div></div>';
  } catch (err) {
    showBoxError('agError', err.message);
  }
}
document.getElementById('btnAgentSetup').onclick = () => closeSettingsThen(openAgentModal);
document.getElementById('agCopyGmPromptBtn').onclick = async () => {
  const ok = await copyCmd(GM_PROMPT);
  showToast(ok ? '已复制，贴给一个 AI 会话，它就是总经理' : '复制失败', ok ? 'ok' : 'warn');
};
document.getElementById('agCopySnippet').onclick = async () => {
  const ok = await copyCmd(cachedAgentSnippet);
  showToast(ok ? '已复制配置' : '复制失败', ok ? 'ok' : 'warn');
};
document.getElementById('agInstallBtn').onclick = async () => {
  showBoxError('agError', '');
  const btn = document.getElementById('agInstallBtn');
  const picked = [...document.querySelectorAll('#agClientPicker input[data-ag-client]:checked')].map(el => el.dataset.agClient);
  btn.disabled = true;
  btn.textContent = '接入中...';
  try {
    const res = await fetch('/api/agent-setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: picked.length ? picked : 'auto', dryRun: false }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('agError', res.data.error || '接入失败');
    const names = [...new Set([...(res.data.skillsInstalled || []), ...(res.data.mcpConfigured || [])].map(x => x.client))];
    showToast(names.length ? `已接入：${names.join('、')}，重开这些软件后生效` : '没有接入任何软件', names.length ? 'ok' : 'warn');
    document.getElementById('agentModal').close();
  } catch (err) {
    showBoxError('agError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '接入选中的软件';
  }
};

// --- Command Palette (Ctrl+K / ⌘K) ---
let cmdItems = [];
let cmdActiveIdx = 0;
function buildCmdItems() {
  // The same entries as the header and the “⋯” menu, plus places to jump to.
  const buttons = [...document.querySelectorAll('#btnNewTask, #btnPeers, #moreMenuPop [role=menuitem]')]
    .filter(b => b.style.display !== 'none')
    .map(b => ({ label: b.textContent.trim(), hint: '', run: () => b.click() }));
  const projects = fleetProjects().map(p => ({ label: projectDisplayLabel(p.repo), hint: '项目', run: () => { state.repo = p.repo; render(); } }));
  const nodes = hasPeers()
    ? [{ id: 'ALL', name: '全部电脑' }, { id: 'local', name: state.localConfig?.pc || '本机' }, ...state.localConfig.peers]
      .map(p => ({ label: p.name || p.id, hint: '电脑', run: () => switchNode(p.id) }))
    : [];
  const other = [
    { label: '设置 · 设备管理', hint: '设置', run: () => openRelayModal('devices') },
    { label: '设置 · AI 软件与模型', hint: '设置', run: () => openRelayModal('models') },
    { label: '设置 · 岗位与分工', hint: '设置', run: () => openRelayModal('roles') },
    { label: '设置 · 任务调度', hint: '设置', run: () => openRelayModal('schedule') },
    { label: '设置 · 验收与自动化', hint: '设置', run: () => openRelayModal('review') },
    { label: '设置 · 通知与汇报', hint: '设置', run: () => openRelayModal('notify') },
    { label: '设置 · 安全与权限', hint: '设置', run: () => openRelayModal('security') },
    { label: '排障：任务卡住怎么办', hint: 'FAQ', run: () => window.open('/guide#sec-faq', '_blank', 'noopener') },
    { label: '排障：电脑离线或波动', hint: 'FAQ', run: () => window.open('/guide#sec-faq', '_blank', 'noopener') },
    { label: '排障：额度刷新与切换', hint: 'FAQ', run: () => openAccountsModal() },
    { label: '排障：预算与死循环熔断', hint: 'FAQ', run: () => openRelayModal('guard') },
    { label: state.pro ? '切到简略' : '切到详细', hint: '显示', run: () => setMode(!state.pro) },
    { label: '帮助和快捷键', hint: '?', run: openHelp },
  ];
  return [...buttons, ...other, ...projects, ...nodes];
}
function renderCmdList() {
  const q = (document.getElementById('cmdInput').value || '').trim().toLowerCase();
  // Tasks only show up once something is typed; there can be hundreds of them.
  const tasks = q ? state.tasks.map(t => ({ label: `#${t.id} ${t.title}`, hint: projectDisplayLabel(t.repo), run: () => openTask(t.repo, t.id) })) : [];
  cmdItems = [...buildCmdItems(), ...tasks].filter(it => !q || it.label.toLowerCase().includes(q) || it.hint.toLowerCase().includes(q)).slice(0, 60);
  if (cmdActiveIdx >= cmdItems.length) cmdActiveIdx = 0;
  const el = document.getElementById('cmdList');
  el.innerHTML = cmdItems.length
    ? cmdItems.map((it, idx) => `<div class="cmd-item ${idx === cmdActiveIdx ? 'selected' : ''}" data-cmd-idx="${idx}"><span>${esc(it.label)}</span>${it.hint ? `<span class="kbd">${esc(it.hint)}</span>` : ''}</div>`).join('')
    : '<div class="hint" style="padding:14px;text-align:center;">没找到</div>';
  el.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  el.querySelectorAll('[data-cmd-idx]').forEach(row => {
    row.onclick = () => {
      const it = cmdItems[Number(row.dataset.cmdIdx)];
      document.getElementById('cmdModal').close();
      it?.run?.();
    };
  });
}
function openHelp() {
  const keys = [['Ctrl K', '搜功能、任务、项目、电脑'], ['N', '派任务'], ['/', '搜任务'], ['D', '切换简略和详细'], ['V', '切换看板和列表'], ['R', '刷新'], ['Ctrl 回车', '在“派任务”里直接派出去']];
  openAsk({
    title: '怎么用',
    okText: '看完整手册',
    cancelText: '知道了',
    html: '<ol class="help-steps"><li><b>派任务</b>：点右上角“派任务”，写做什么、怎样算做好。</li>' +
      '<li><b>等着</b>：电脑上的 AI 会自己接活、检查、合并，不用守着。</li>' +
      '<li><b>处理找你的事</b>：都在首页最上面的“要你处理”。那里空着，就没有要你做的。</li></ol>' +
      '<p class="hint"><b>简略</b>只看任务和找你的事；<b>详细</b>再加上每台电脑、最近动态和技术信息。</p>' +
      `<details ${state.pro ? 'open' : ''}><summary>快捷键</summary><div class="key-list">${keys.map(([k, v]) => `<span class="kbd">${k}</span><span>${v}</span>`).join('')}</div></details>`,
    onOk: () => { location.href = '/guide#manual'; },
  });
}
document.getElementById('btnHelp').onclick = openHelp;

function openCmdPalette() {
  const dlg = document.getElementById('cmdModal');
  const inp = document.getElementById('cmdInput');
  inp.value = '';
  cmdActiveIdx = 0;
  renderCmdList();
  if (!dlg.open) dlg.showModal();
  setTimeout(() => inp.focus(), 20);
}
document.getElementById('cmdInput').addEventListener('input', () => { cmdActiveIdx = 0; renderCmdList(); });
document.getElementById('cmdInput').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { e.preventDefault(); if (cmdItems.length) cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length; renderCmdList(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); if (cmdItems.length) cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length; renderCmdList(); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    const it = cmdItems[cmdActiveIdx];
    document.getElementById('cmdModal').close();
    it?.run?.();
  }
});
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    const dlg = document.getElementById('cmdModal');
    if (dlg.open) dlg.close();
    else openCmdPalette();
    return;
  }
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && document.getElementById('newTaskModal').open) {
    e.preventDefault();
    document.getElementById('ntSubmit').click();
    return;
  }
  const onCard = e.target.closest?.('[data-card-repo], [data-kpi-filter]');
  if (onCard && onCard === e.target && ['Enter', ' '].includes(e.key)) { e.preventDefault(); onCard.click(); return; }
  if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (e.key === '/') { e.preventDefault(); document.getElementById('taskSearch').focus(); }
  else if (e.key === '?') { e.preventDefault(); openHelp(); }
  else if (e.key.toLowerCase() === 'd') { e.preventDefault(); setMode(!state.pro); }
  else if (e.key.toLowerCase() === 'v') { e.preventDefault(); setViewMode(state.view === 'list' ? 'board' : 'list'); }
  else if (e.key.toLowerCase() === 'n') { e.preventDefault(); openNewTaskModal(); }
  else if (e.key.toLowerCase() === 'r') { e.preventDefault(); document.getElementById('btnResync').click(); }
});

// Clicking beside a dialog closes it, unless something has been filled in.
document.querySelectorAll('dialog').forEach(dlg => {
  let dirty = false;
  let pressedOutside = false;
  const outside = e => {
    const b = dlg.getBoundingClientRect();
    return e.target === dlg && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom);
  };
  const keep = () => {
    if (dirty) showToast('填的内容还没保存；不要了就点右上角 ✕', 'warn');
    return dirty;
  };
  dlg.addEventListener('input', e => { if (!['cmdInput', 'ghRepoSearch'].includes(e.target.id) && !e.target.closest('#cliList, #accountsList')) dirty = true; });
  dlg.addEventListener('close', () => { dirty = false; });
  dlg.addEventListener('cancel', e => { if (e.target === dlg && keep()) e.preventDefault(); });
  dlg.addEventListener('mousedown', e => { pressedOutside = outside(e); });
  dlg.addEventListener('click', e => { if (pressedOutside && outside(e) && !keep()) dlg.close(); });
});
document.getElementById('githubModal').addEventListener('close', () => {
  stopGhPoll();
  closePendingAuthPopup();
});
document.getElementById('cliLoginModal').addEventListener('close', () => {
  stopCliLoginPoll();
  closePendingAuthPopup();
  fetch(apiUrl('/api/config/adapter/login/cancel'), { method: 'POST' }).catch(() => {});
});

// Opens the window that solves a problem, on the computer that has it.
async function goTo(target, { cli = '', node = '', repo = '' } = {}) {
  const id = node && node !== 'ALL' ? node : (state.activeNode === 'ALL' ? 'local' : state.activeNode);
  if (['login', 'tools', 'accounts'].includes(target) && cli && nodeClis(id).some(c => c.name === cli && c.installed)) return openAccountWindow(id, cli);
  if (['login', 'tools', 'relay', 'github', 'upgrade', 'gc', 'security'].includes(target) && id !== state.activeNode) await switchNode(id);
  const open = {
    login: openCliModal, tools: openCliModal, github: () => openGithubModal(), relay: () => openRelayModal('network'), settings: () => openRelayModal('general'), guard: () => openRelayModal('guard'), security: () => openRelayModal('security'), peers: openPeersModal, upgrade: openUpgradeModal,
    accounts: () => openAccountsModal(cli || null, id), signin: openSigninPage, project: () => openProjectModal(repo || null, id), gc: () => runMaintenanceGc(), prepare: () => prepareProjectFlow(repo, id), mergehere: () => prepareProjectFlow(repo, id, false, 'computer'),
    restart: async () => {
      const busy = state.fleet?.nodes?.find(n => (id === 'local' ? n.isLocal : n.id === id))?.status?.activeRuns?.length;
      if (busy && !await askConfirm('现在重启？', '有任务正在做，重启会打断它。可以等它做完再重启。', { okText: '现在重启' })) return;
      await restartService({ reload: id === 'local', targetNode: id });
    },
    resync: async () => {
      showToast('正在重新检查...');
      await postJson(apiUrl('/api/control/resync', id), {});
      refresh({ fresh: true });
    },
  }[target];
  return open?.();
}
// A lost connection already shows elsewhere on the page.
const reportCrash = msg => /failed to fetch|networkerror|load failed|abort/i.test(String(msg)) || showToast(`网页出错了：${String(msg || '未知错误').slice(0, 200)}`, 'bad');
window.addEventListener('error', e => { if (e.error) reportCrash(e.error.message); });
window.addEventListener('unhandledrejection', e => reportCrash(e.reason?.message ?? e.reason));

// Reusable hover `?` tooltip support (mounts inside open <dialog> top-layer when present).
(() => {
  let activeTip = null;
  function getFloat() {
    const host = document.querySelector('dialog[open]') || document.body;
    let el = host.querySelector(':scope > .help-float');
    if (!el) {
      el = document.createElement('div');
      el.className = 'help-float';
      el.setAttribute('role', 'tooltip');
      host.appendChild(el);
    }
    return el;
  }
  function hide() {
    activeTip = null;
    document.querySelectorAll('.help-float').forEach(el => { el.style.display = 'none'; });
  }
  function show(target) {
    const msg = target?.getAttribute?.('data-help');
    if (!msg) return;
    activeTip = target;
    const tip = getFloat();
    tip.textContent = msg;
    tip.style.display = 'block';
    const r = target.getBoundingClientRect();
    const tw = tip.offsetWidth || 260;
    const th = tip.offsetHeight || 60;
    const left = Math.max(12, Math.min(window.innerWidth - tw - 12, r.left + r.width / 2 - tw / 2));
    const top = r.bottom + th + 12 <= window.innerHeight ? r.bottom + 8 : Math.max(12, r.top - th - 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }
  document.addEventListener('mouseover', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t) show(t);
  });
  document.addEventListener('mouseout', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t && activeTip === t) hide();
  });
  document.addEventListener('focusin', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t) show(t);
  });
  document.addEventListener('focusout', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t && activeTip === t) hide();
  });
  document.addEventListener('click', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t) {
      e.preventDefault();
      e.stopPropagation();
      if (activeTip === t) hide();
      else show(t);
    } else if (activeTip) {
      hide();
    }
  });
})();
