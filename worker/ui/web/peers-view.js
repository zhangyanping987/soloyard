function updateRelayModeUi() {
  const link = document.querySelector('input[name="rmMode"]:checked')?.value || 'none';
  document.getElementById('rcNone')?.classList.toggle('checked', link === 'none');
  document.getElementById('rcLan')?.classList.toggle('checked', link === 'lan');
  document.getElementById('rcBell')?.classList.toggle('checked', link === 'relay');
  const bellEl = document.getElementById('rmBellFields');
  if (bellEl) bellEl.style.display = link === 'relay' ? 'block' : 'none';
  const lanEl = document.getElementById('rmLanFields');
  if (lanEl) lanEl.style.display = link === 'lan' ? 'block' : 'none';
}

let rmRelayModalInitial = { link: 'none', hasRelayCreds: false };

function recommendedSlotsForCurrentNode() {
  const rec = Number(state.doctor?.environment?.recommendedSlots?.total);
  if (Number.isFinite(rec) && rec >= 1) return Math.floor(rec);
  const memGb = Number(state.doctor?.environment?.memGb ?? 0);
  if (memGb >= 32) return 3;
  if (memGb >= 16) return 2;
  if (memGb > 0) return 1;
  return 2;
}

function renderBrowserNotifyBox() {
  const box = document.getElementById('rmBrowserNotifyBox');
  if (!box) return;
  if (typeof Notification === 'undefined' || !window.isSecureContext) {
    box.innerHTML = '<span>桌面提醒：<b>当前浏览器环境不支持</b>（需 localhost 或 https）</span>';
    return;
  }
  if (Notification.permission === 'granted') {
    box.innerHTML = '<span>桌面提醒：<b style="color:var(--ok);">已开启</b></span><button type="button" class="sm" id="btnTestBrowserNotify">发测试提醒</button>';
    document.getElementById('btnTestBrowserNotify')?.addEventListener('click', () => {
      try {
        const n = new Notification('Soloyard 桌面提醒已连通', { body: '有任务需要你处理时，会像这样弹出提醒。', tag: 'agent-fleet-test' });
        n.onclick = () => { window.focus(); n.close(); };
        showToast('已发送桌面测试提醒');
      } catch (err) {
        showToast(err?.message || '发送失败', 'warn');
      }
    });
    return;
  }
  if (Notification.permission === 'denied') {
    box.innerHTML = '<span>桌面提醒：<b style="color:var(--bad);">已被浏览器拦截</b>（请在地址栏左侧图标里允许通知）</span>';
    return;
  }
  box.innerHTML = '<span>桌面提醒：<b>未开启</b></span><button type="button" class="sm" id="btnEnableBrowserNotify">开启桌面提醒</button>';
  document.getElementById('btnEnableBrowserNotify')?.addEventListener('click', async () => {
    try {
      await Notification.requestPermission();
      renderBrowserNotifyBox();
    } catch { /* ignore */ }
  });
}

const SETTINGS_TAB_ALIAS = {
  general: 'devices',
  network: 'notify',
  guard: 'schedule',
  auto: 'review',
  maint: 'security',
};

function switchSettingsTab(tab = 'devices') {
  const mapped = SETTINGS_TAB_ALIAS[tab] || tab;
  const valid = typeof mapped === 'string' && document.querySelector(`#relayModal [data-settings-tab="${mapped}"]`) ? mapped : 'devices';
  document.querySelectorAll('#relayModal [data-settings-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.settingsTab === valid);
  });
  document.querySelectorAll('#relayModal [data-settings-pane]').forEach(pane => {
    pane.classList.toggle('active', pane.dataset.settingsPane === valid);
  });
}

document.querySelectorAll('#relayModal [data-settings-tab]').forEach(btn => {
  btn.onclick = () => switchSettingsTab(btn.dataset.settingsTab);
});
document.getElementById('rmOpenPeersBtn')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  openPeersModal();
});
document.getElementById('rmOpenLanPeersBtn')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  openPeersModal();
});
document.getElementById('rmTransferSimpleBtn')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  if (typeof openTransferModal === 'function') openTransferModal('move');
});
document.getElementById('rmAgentSimpleBtn')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  if (typeof openAgentModal === 'function') openAgentModal();
});
document.getElementById('btnOpenBatchReports')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  if (typeof openStatsModal === 'function') openStatsModal();
  const scrollWhenReady = () => {
    const target = document.getElementById('statReportList');
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
    return false;
  };
  if (scrollWhenReady()) return;
  const host = document.getElementById('statsBody');
  if (!host || typeof MutationObserver === 'undefined') return;
  const obs = new MutationObserver(() => {
    if (scrollWhenReady()) {
      clearTimeout(stopTimer);
      obs.disconnect();
    }
  });
  const stopTimer = setTimeout(() => obs.disconnect(), 4000);
  obs.observe(host, { childList: true, subtree: true });
});
document.getElementById('btnTestWebhook')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  showBoxError('rmError', '');
  btn.disabled = true;
  btn.textContent = '发送中...';
  try {
    const webhookUrl = document.getElementById('rmWebhookUrl')?.value.trim() || '';
    const res = await fetchWithTimeout(apiUrl('/api/notify/test'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(webhookUrl ? { webhookUrl } : {}),
    }, 15_000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '发送失败');
    showToast(`测试通知已发送到 ${data.host || '外部地址'}`);
  } catch (err) {
    showBoxError('rmError', err.message || '发送失败');
  } finally {
    btn.disabled = false;
    btn.textContent = '发送测试通知';
  }
});
document.getElementById('rmOpenAddProjectBtn')?.addEventListener('click', () => {
  document.getElementById('relayModal').close();
  openProjectModal(null);
});
document.getElementById('rmRestartBtn')?.addEventListener('click', async () => {
  if (!await askConfirm('重启后台服务？', '重启期间网页会短暂断开，几秒后自动重连。', { okText: '重启', danger: true })) return;
  document.getElementById('relayModal').close();
  await restartService({ reload: realNode(state.activeNode) === 'local', message: '正在重启后台服务...' });
});

function openRelayModal(initialTab = 'devices') {
  showBoxError('rmError', '');
  const targetNode = realNode(state.activeNode);
  const badge = document.getElementById('rmTargetBadge');
  if (badge) badge.textContent = `当前电脑：${nodeName(targetNode)}`;
  document.getElementById('rmJoinPaste').value = '';
  const tr = state.config?.trigger ?? { mode: 'direct', baseUrl: '', hasToken: false };
  const setupLink = state.config?.setup?.link;
  const hasLan = Boolean(state.config?.peers?.length || state.config?.remoteAccess?.enabled);
  const link = tr.mode === 'bell-sse' ? 'relay' : (setupLink === 'relay' || setupLink === 'lan' || setupLink === 'none' ? setupLink : (hasLan ? 'lan' : 'none'));
  rmRelayModalInitial = { link, hasRelayCreds: tr.mode === 'bell-sse' || Boolean(tr.baseUrl && tr.hasToken) };
  const radio = document.querySelector(`input[name="rmMode"][value="${link}"]`);
  if (radio) radio.checked = true;
  document.getElementById('rmUrl').value = tr.baseUrl ?? '';
  document.getElementById('rmToken').value = '';
  document.getElementById('rmTokenHint').textContent = tr.hasToken ? '已保存密钥，留空表示保持不变' : '在云服务器上添加电脑时会给出这串密钥';
  const mergeEl = document.getElementById('rmSetupMerge');
  if (mergeEl) mergeEl.value = state.config?.setup?.merge === 'github' ? 'github' : 'computer';
  document.getElementById('rmPc').value = state.config?.pc ?? state.status?.pc ?? '';
  const roleSel = document.getElementById('rmNodeRole');
  if (roleSel) {
    roleSel.value = state.config?.nodeRole ?? 'auto';
    roleSel.disabled = targetNode !== 'local';
  }
  document.getElementById('rmSlots').value = state.config?.slots?.total ?? 2;
  const slotsHint = document.getElementById('rmSlotsHint');
  if (slotsHint) slotsHint.textContent = `按这台电脑配置建议 ${recommendedSlotsForCurrentNode()}`;
  const rg = state.config?.runGuard ?? {};
  document.getElementById('rmGuardRepeat').value = rg.maxRepeatErrors ?? 4;
  document.getElementById('rmGuardIdle').value = rg.idleMinutes ?? 25;
  document.getElementById('rmGuardDelFiles').value = rg.maxDeletedFiles ?? 15;
  document.getElementById('rmGuardDelLines').value = rg.maxDeletedLines ?? 500;
  const bg = state.config?.budgets ?? {};
  document.getElementById('rmBudgetRuns').value = bg.dailyRuns ?? 0;
  document.getElementById('rmBudgetMins').value = bg.dailyMinutes ?? 0;
  document.getElementById('rmSandboxBackend').value = state.config?.sandboxBackend ?? 'auto';
  const sc = state.config?.sharedCaches ?? {};
  document.getElementById('rmCachePnpm').value = sc.PNPM_STORE_DIR ?? '';
  document.getElementById('rmCachePip').value = sc.PIP_CACHE_DIR ?? '';
  document.getElementById('rmCacheUv').value = sc.UV_CACHE_DIR ?? '';
  document.getElementById('rmCacheCargo').value = sc.CARGO_HOME ?? '';
  const optSignin = document.getElementById('rmOptSignin');
  if (optSignin) {
    optSignin.checked = state.config?.optionalModules?.signin === true || state.config?.signin?.enabled === true;
  }
  const rp = state.config?.reviewPolicy ?? {};
  const rmDefMode = document.getElementById('rmReviewDefaultMode');
  if (rmDefMode) {
    rmDefMode.value = rp.defaultMode ?? 'auto';
    rmDefMode.onchange = () => {
      const m = rmDefMode.value;
      const timingEl = document.getElementById('rmReviewTiming');
      const secEl = document.getElementById('rmSecondaryEnabled');
      if (m === 'auto') {
        if (timingEl) timingEl.value = 'immediate';
        if (secEl) secEl.checked = false;
      } else if (m === 'auto+batch') {
        if (timingEl) timingEl.value = 'immediate';
        if (secEl) secEl.checked = true;
      } else if (m === 'concentrated') {
        if (timingEl) timingEl.value = 'batch_end';
      } else if (m === 'manual') {
        if (timingEl) timingEl.value = 'manual';
        if (secEl) secEl.checked = false;
      } else if (m === 'step' || m === 'manager') {
        if (timingEl) timingEl.value = 'immediate';
      }
    };
  }
  const rmReviewer = document.getElementById('rmReviewReviewer');
  if (rmReviewer) rmReviewer.value = rp.reviewer ?? 'lead';
  const rmRevCli = document.getElementById('rmReviewCli');
  rmRevCli.innerHTML = '<option value="">按验收岗位的设置</option>' + getCliChoices(rp.reviewerCli ?? '').map(c => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('');
  rmRevCli.value = rp.reviewerCli ?? '';
  const showReviewModels = (model = '', effort = '') => {
    document.getElementById('rmReviewPick').innerHTML = rmRevCli.value || model
      ? FleetModels.html({ cli: rmRevCli.value, node: realNode(state.activeNode), model, effort }) : '<div class="hint">先选用哪个 AI</div>';
  };
  rmRevCli.onchange = () => showReviewModels();
  showReviewModels(rp.reviewerModel ?? '', rp.reviewerEffort ?? '');
  const rmRevTiming = document.getElementById('rmReviewTiming');
  if (rmRevTiming) rmRevTiming.value = rp.timing ?? 'immediate';
  const rmRevFail = document.getElementById('rmReviewOnFailure');
  if (rmRevFail) rmRevFail.value = rp.onFailure ?? 'retry';
  const rmRevAuto = document.getElementById('rmReviewAutoRework');
  if (rmRevAuto) rmRevAuto.checked = rp.autoRework !== false;
  const rmRevCoolFb = document.getElementById('rmReviewFallbackCooldown');
  if (rmRevCoolFb) rmRevCoolFb.checked = rp.fallbackOnCooldown === true;
  const rmMaxRework = document.getElementById('rmReviewMaxRework');
  if (rmMaxRework) rmMaxRework.value = rp.maxRework ?? 2;
  const rmSecEn = document.getElementById('rmSecondaryEnabled');
  if (rmSecEn) rmSecEn.checked = rp.secondaryReview?.enabled === true;
  const rmSecRev = document.getElementById('rmSecondaryReviewer');
  if (rmSecRev) rmSecRev.value = rp.secondaryReview?.reviewer ?? 'gm';
  const rmBatchEn = document.getElementById('rmReviewBatchEnabled');
  if (rmBatchEn) rmBatchEn.checked = rp.batchReview !== false;
  const rmBatchMax = document.getElementById('rmReviewBatchMax');
  if (rmBatchMax) rmBatchMax.value = rp.batchMaxTasks ?? 8;
  const tieredRp = rp.tieredReview ?? {};
  const rmTieredEn = document.getElementById('rmTieredEnabled');
  const rmTieredBox = document.getElementById('rmTieredDetails');
  if (rmTieredEn) {
    rmTieredEn.checked = tieredRp.enabled === true;
    const syncTiered = () => { if (rmTieredBox) rmTieredBox.style.display = rmTieredEn.checked ? 'block' : 'none'; };
    rmTieredEn.onchange = syncTiered;
    syncTiered();
  }
  const rmTieredAutoL0 = document.getElementById('rmTieredAutoL0');
  if (rmTieredAutoL0) rmTieredAutoL0.checked = tieredRp.autoAcceptLowRisk === true;
  const rmTieredCli = document.getElementById('rmTieredL1Cli');
  if (rmTieredCli) {
    rmTieredCli.innerHTML = '<option value="">跟随负责人岗位设置</option>' + getCliChoices(tieredRp.l1Cli ?? '').map(c => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('');
    rmTieredCli.value = tieredRp.l1Cli ?? '';
    const showL1Models = (model = '', effort = '') => {
      const box = document.getElementById('rmTieredL1Pick');
      if (!box) return;
      box.innerHTML = rmTieredCli.value || model
        ? FleetModels.html({ cli: rmTieredCli.value, node: realNode(state.activeNode), model, effort })
        : '<div class="hint">先选用哪个 AI</div>';
    };
    rmTieredCli.onchange = () => showL1Models();
    showL1Models(tieredRp.l1Model ?? '', tieredRp.l1Effort ?? '');
  }
  const rmSched = document.getElementById('rmScheduleMode');
  if (rmSched) rmSched.value = state.config?.schedulePolicy?.mode ?? 'auto_parallel';
  const rmAutoBatch = document.getElementById('rmAutoBatchReport');
  if (rmAutoBatch) rmAutoBatch.checked = state.config?.reportPolicy?.autoBatchReport !== false;
  const rmAlertAct = document.getElementById('rmAlertOnlyActionable');
  if (rmAlertAct) rmAlertAct.checked = state.config?.reportPolicy?.alertOnlyActionable !== false;
  const whInput = document.getElementById('rmWebhookUrl');
  const whHint = document.getElementById('rmWebhookHint');
  const whClear = document.getElementById('rmWebhookClear');
  if (whInput) whInput.value = '';
  if (whClear) whClear.checked = false;
  if (whHint) {
    const rpt = state.config?.reportPolicy ?? {};
    whHint.textContent = rpt.hasWebhook
      ? `已保存推送地址（${rpt.webhookHost || '外部 https'}），留空表示保持不变。`
      : '只存在本机，不会回传到网页，仅支持 https 链接。';
  }
  const btnTestWh = document.getElementById('btnTestWebhook');
  if (btnTestWh) btnTestWh.style.display = targetNode === 'local' ? 'inline-flex' : 'none';
  renderBrowserNotifyBox();
  const rolesEl = document.getElementById('rmRolesOverview');
  if (rolesEl) {
    const projs = state.config?.projects ?? [];
    rolesEl.innerHTML = projs.length
      ? projs.map(p => `<div style="padding:6px 8px;border:1px solid var(--border);border-radius:8px;background:var(--bg);margin-top:6px;">` +
        `<b>${esc(p.displayName || p.repo)}</b> · ${(p.roles ?? []).map(r => `${esc(r.id)} (${esc(r.cli)}${r.model ? `/${esc(r.model)}` : ''})`).join(', ') || '仅看进度'}</div>`).join('')
      : '还没有加入项目';
  }
  renderModelProfilesForm();
  loadSettingsEnvTools(targetNode);
  const autoBox = document.getElementById('rmAutoStartBox');
  if (autoBox) {
    const autoSt = state.config?.autoStart;
    if (!autoSt) autoBox.innerHTML = '';
    else if (!autoSt.supported) autoBox.textContent = '开机自启：当前环境不支持';
    else autoBox.innerHTML = `<span>开机自启：<b>${autoSt.enabled ? '已开启' : '未开启'}</b></span><button type="button" class="sm" onclick="toggleAutoStart(${!autoSt.enabled}, this)">${autoSt.enabled ? '关闭' : '开启'}</button>`;
  }
  updateRelayModeUi();
  showMultiAccount();
  document.getElementById('rmAdviceBox').style.display = targetNode === 'local' && state.advice?.usable ? '' : 'none';
  document.getElementById('rmAdvice').value = state.advice?.mode ?? 'suggest';
  switchSettingsTab(initialTab);
  document.getElementById('relayModal').showModal();
}

function renderModelProfilesForm() {
  const box = document.getElementById('rmModelProfilesBox');
  if (!box) return;
  const profiles = state.config?.modelProfiles ?? {};
  const quotaPolicy = state.config?.quotaPolicy ?? {};
  const expires = quotaPolicy.expiresAt ?? {};
  const prefEl = document.getElementById('rmPreferExpiring');
  if (prefEl) prefEl.checked = quotaPolicy.preferExpiring === true;
  const resumeEl = document.getElementById('rmResumeCodex');
  if (resumeEl) resumeEl.checked = quotaPolicy.resumeCodex === true;
  const autoEl = document.getElementById('rmAutoRouting');
  if (autoEl) autoEl.checked = state.config?.autoRouting?.enabled === true;
  const resEl = document.getElementById('rmReservedClis');
  if (resEl) resEl.value = (quotaPolicy.reservedClis ?? []).join(', ');
  const tools = (state.doctor?.clis ?? []).filter(c => c.installed && !c.disabled && c.protocol !== 'webhook');
  const names = [...new Set([...tools.map(c => c.name), ...Object.keys(profiles), ...Object.keys(expires)])];
  const node = realNode(state.activeNode);
  box.innerHTML = names.map(name => {
    const p = profiles[name] ?? {};
    const exp = expires[name] ? String(expires[name]).slice(0, 10) : '';
    return `<div class="sub-box" data-mp-cli="${esc(name)}" style="padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);">` +
      `<b>${esc(cliLabel(name))}</b>` +
      `<div class="settings-grid" style="margin-top:6px;">` +
      `<div class="field" style="margin:0;" data-mp-default><label>平时用</label>${FleetModels.html({ cli: name, node, model: p.defaultModel ?? '', effort: p.effort ?? '' })}</div>` +
      `<div class="field" style="margin:0;" data-mp-fallback><label>用不了时换成</label>${FleetModels.html({ cli: name, node, model: p.fallbackModels?.[0] ?? '', inherit: '不换', withEffort: false })}</div>` +
      `</div><details class="detail-only"><summary>更多</summary><div class="settings-grid" style="margin-top:6px;">` +
      `<div class="field" style="margin:0;"><label>只准用这些模型（留空不限）</label><input data-mp-models value="${esc((p.models ?? []).join(', '))}" placeholder="模型1, 模型2" /></div>` +
      `<div class="field" style="margin:0;"><label>额度到期时间</label><input data-mp-expires type="date" value="${esc(exp)}" /></div>` +
      `</div></details></div>`;
  }).join('') || '<div class="hint">这台电脑还没有装 AI 工具</div>';
}

function paintSettingsEnvTools(box, data, targetNode) {
  if (!data?.base?.items) {
    box.textContent = '暂未获取到基础工具状态';
    return;
  }
  const missing = data.base.items.filter(i => !i.ok);
  if (!missing.length) {
    box.innerHTML = '<span class="pill ok">全部基础工具已安装</span>';
    return;
  }
  const busy = Boolean(data.installing);
  box.innerHTML = missing.map(i => (
    i.auto
      ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;">` +
        `<span><b>${esc(i.label)}</b> <span class="hint">${esc(i.why)} · 约 ${esc(i.sizeMb || 5)}MB</span></span>` +
        `<button type="button" class="sm" data-rm-env-install="${esc(i.id)}" ${busy ? 'disabled' : ''}>${busy ? '正在下载...' : '安装'}</button></div>`
      : `<div style="margin-top:6px;"><b>${esc(i.label)}</b> <span class="hint">${esc(i.why)}</span>${i.command ? ` <code>${esc(i.command)}</code>` : ''}</div>`
  )).join('');
  box.querySelectorAll('[data-rm-env-install]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = '正在下载...';
      try {
        await postJson(apiUrl('/api/environment/install', targetNode), { ids: [btn.dataset.rmEnvInstall] });
        showToast('正在后台下载安装所选工具...');
        setTimeout(() => loadSettingsEnvTools(targetNode), 2500);
      } catch (err) {
        showBoxError('rmError', err.message);
        loadSettingsEnvTools(targetNode);
      }
    };
  });
}

// Off until somebody asks for it: platforms may take several accounts as a way around their limits.
async function loadSettingsEnvTools(targetNode = realNode(state.activeNode)) {
  const box = document.getElementById('rmEnvToolsBox');
  if (!box) return;
  const cached = typeof acctEnv !== 'undefined' ? acctEnv.get(targetNode) : null;
  if (cached?.base?.items) paintSettingsEnvTools(box, cached, targetNode);
  else box.textContent = '正在检查可选基础工具...';
  const data = await fetchWithTimeout(apiUrl('/api/environment', targetNode), {}, 10_000).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (data) {
    if (typeof acctEnv !== 'undefined') acctEnv.set(targetNode, data);
    paintSettingsEnvTools(box, data, targetNode);
  } else if (!cached?.base?.items) {
    box.textContent = '暂未获取到基础工具状态';
  }
}

async function showMultiAccount() {
  const box = document.getElementById('rmMulti');
  const node = realNode(state.activeNode);
  const cached = typeof acctCache !== 'undefined' ? acctCache.get(node) : null;
  box.checked = cached?.multiAccount === true;
  box.disabled = node !== 'local' || !cached;
  document.getElementById('rmMultiHint').textContent = node === 'local'
    ? '默认关。平台可能把几个账号轮着用当成绕开限制而封号，要用再开。开了以后到“账号与额度”里加。'
    : `要在 ${nodeName(node)} 自己的控制台里改。`;
  const data = await fetchWithTimeout(apiUrl('/api/accounts', node), {}, 10_000).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (node !== realNode(state.activeNode)) return;
  if (data && typeof acctCache !== 'undefined') acctCache.set(node, data);
  box.checked = (data ?? cached)?.multiAccount === true;
  box.disabled = node !== 'local' || !(data ?? cached);
}

document.getElementById('rmAdvice').onchange = async e => {
  e.target.disabled = true;
  try {
    state.advice = await postJson('/api/advice/mode', { mode: e.target.value });
    showToast('已改好');
  } catch (err) {
    e.target.value = state.advice?.mode ?? 'suggest';
    showBoxError('rmError', err.message);
  } finally {
    e.target.disabled = false;
  }
};

document.getElementById('rmMulti').onchange = async e => {
  const box = e.currentTarget;
  const on = box.checked;
  const extra = !on && (acctCache.get('local')?.clis ?? []).some(g => g.accounts.length > 1);
  if (extra && !await askConfirm('关掉多账号？', '每个 AI 都换回电脑上登录的那个账号。另外加的账号会留着，再打开就能用。', { okText: '关掉' })) { box.checked = true; return; }
  box.disabled = true;
  showBoxError('rmError', '');
  try {
    const { accounts } = await postJson('/api/accounts/multi', { enabled: on });
    state.accounts = accounts;
    acctCache.set('local', accounts);
    refreshAcctLists();
    showToast(on ? '多账号已打开，到“账号与额度”里加' : '多账号已关掉');
  } catch (err) {
    box.checked = !on;
    showBoxError('rmError', err.message);
  }
  box.disabled = false;
};

function tryParseJoinPaste(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return;
  const parts = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(t => t.replace(/^["']|["']$/g, '')) ?? [];
  let i = 0;
  if (['soloyard', 'agent-fleet'].includes(parts[i]) || parts[i]?.endsWith('agent-fleet.mjs')) i += 1;
  if (parts[i] === 'join') i += 1;
  const url = parts[i];
  const token = parts[i + 1];
  let pc = '';
  for (let j = i + 2; j < parts.length; j += 1) {
    if (parts[j] === '--pc' && parts[j + 1]) { pc = parts[j + 1]; j += 1; }
    else if (parts[j].startsWith('--pc=')) pc = parts[j].slice(5);
  }
  if (url && /^https?:\/\//i.test(url)) {
    const relayRadio = document.querySelector('input[name="rmMode"][value="relay"]');
    if (relayRadio) relayRadio.checked = true;
    document.getElementById('rmUrl').value = url;
    if (token) document.getElementById('rmToken').value = token;
    if (pc) document.getElementById('rmPc').value = pc;
    updateRelayModeUi();
  }
}

let upgradeModalTarget = null;
let fleetUpgradeCandidates = [];

async function checkNodeUpgrade(nodeId) {
  try {
    const res = await fetchWithTimeout(apiUrl('/api/control/upgrade', nodeId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkOnly: true }),
    }, 20_000);
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data?.error || '检查失败' };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err?.message || '检查失败' };
  }
}

async function isNodeBusyNow(nodeId) {
  try {
    const r = await fetchWithTimeout(apiUrl('/api/status', nodeId), { cache: 'no-store' }, 8_000);
    if (r.ok) {
      const s = await r.json();
      return (s?.activeRuns ?? []).length > 0;
    }
  } catch { /* fallback to cache */ }
  const cached = nodeId === 'local'
    ? (state.fleet?.nodes?.find(n => n.isLocal)?.status ?? state.status)
    : state.fleet?.nodes?.find(n => n.id === nodeId)?.status;
  return (cached?.activeRuns ?? []).length > 0;
}

async function waitNodeBack(nodeId, prevStartedAt) {
  for (let i = 0; i < 15; i += 1) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const r = await fetchWithTimeout(apiUrl('/healthz', nodeId), { cache: 'no-store' }, 5_000);
      if (!r.ok) continue;
      const h = await r.json().catch(() => ({}));
      if (!prevStartedAt || h.startedAt !== prevStartedAt) return true;
    } catch { /* restarting */ }
  }
  return false;
}

async function runNodesUpgrade(nodeIds, triggerBtn) {
  const uniqueIds = [...new Set(nodeIds.filter(Boolean))];
  if (!uniqueIds.length) return;
  const remoteIds = uniqueIds.filter(id => id !== 'local');
  const includeLocal = uniqueIds.includes('local');
  const body = document.getElementById('umBody');
  const applyBtn = document.getElementById('umApply');
  const isFleetMode = upgradeModalTarget === 'ALL' && hasPeers();
  const prevBtnText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '正在更新...';
  }
  if (applyBtn && applyBtn !== triggerBtn) applyBtn.disabled = true;
  document.querySelectorAll('#umBody [data-um-one]').forEach(b => { b.disabled = true; });

  const setStatus = (id, html) => {
    const slot = body.querySelector(`[data-um-status="${CSS.escape(id)}"]`);
    if (slot) slot.innerHTML = html;
  };
  let anyFailed = false;
  let anyUpdated = false;
  let restartedLocal = false;

  try {
    // Always upgrade and restart remote peers FIRST (in parallel), then local Hub LAST so the UI stays connected.
    await Promise.all(remoteIds.map(async id => {
      if (isFleetMode) setStatus(id, '<span class="pill">正在下载并自检...</span>');
      else body.innerHTML = '<div class="banner"><div>正在下载并自检...</div></div>';
      try {
        const res = await fetchWithTimeout(apiUrl('/api/control/upgrade', id), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkOnly: false }),
        }, 125_000).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) {
          anyFailed = true;
          const errMsg = esc(res.data?.error || '更新失败');
          if (isFleetMode) setStatus(id, `<span class="pill bad">更新失败</span> <span class="hint">${errMsg}</span>`);
          else body.innerHTML = `<div class="banner bad"><div>更新没成功：${errMsg}</div></div>`;
          return;
        }
        anyUpdated = true;
        const nextVer = fmtVersion(res.data.upgradedVersion || res.data.currentVersion, res.data.upgradedTo || res.data.currentSha);
        if (!res.data.needsRestart) {
          if (isFleetMode) setStatus(id, `<span class="pill ok">已是最新 ${esc(nextVer)}</span>`);
          else body.innerHTML = `<div class="banner ok"><div>已经是最新版本（${esc(nextVer)}）</div></div>`;
          return;
        }
        const busy = await isNodeBusyNow(id);
        if (busy) {
          if (isFleetMode) setStatus(id, `<span class="pill ok">代码已更新 ${esc(nextVer)}</span> <span class="hint">正在干活，做完后手动重启生效</span>`);
          else body.innerHTML = `<div class="banner ok"><div>代码已更新到 <b>${esc(nextVer)}</b>，正在干活，做完后手动重启生效</div></div>`;
          return;
        }
        const prevHealth = await fetchWithTimeout(apiUrl('/healthz', id), { cache: 'no-store' }, 5_000).then(r => r.json()).catch(() => null);
        if (isFleetMode) setStatus(id, '<span class="pill">正在重启...</span>');
        else body.innerHTML = `<div class="banner ok"><div>已更新到 <b>${esc(nextVer)}</b>，正在重启...</div></div>`;
        const rst = await fetchWithTimeout(apiUrl('/api/control/restart', id), { method: 'POST' }, 20_000)
          .then(async r => ({ ok: r.ok, data: await r.json().catch(() => ({})) }))
          .catch(err => ({ ok: false, data: { error: err.message } }));
        if (!rst.ok) {
          if (isFleetMode) setStatus(id, `<span class="pill warn">代码已更新 ${esc(nextVer)}</span> <span class="hint">${esc(rst.data?.error || '重启失败，请手动重启')}</span>`);
          else body.innerHTML = `<div class="banner"><div>代码已更新到 <b>${esc(nextVer)}</b>，但没能自动重启：${esc(rst.data?.error || '')}</div></div>`;
          return;
        }
        await waitNodeBack(id, prevHealth?.startedAt ?? null);
        if (isFleetMode) setStatus(id, `<span class="pill ok">已更新到 ${esc(nextVer)}</span>`);
        else body.innerHTML = `<div class="banner ok"><div>已更新到 <b>${esc(nextVer)}</b></div></div>`;
      } catch (err) {
        anyFailed = true;
        if (isFleetMode) setStatus(id, `<span class="pill bad">更新失败</span> <span class="hint">${esc(err.message)}</span>`);
        else body.innerHTML = `<div class="banner bad"><div>更新没成功：${esc(err.message)}</div></div>`;
      }
    }));

    if (includeLocal) {
      if (isFleetMode) setStatus('local', '<span class="pill">正在下载并自检...</span>');
      else body.innerHTML = '<div class="banner"><div>正在下载并自检...</div></div>';
      try {
        const res = await fetchWithTimeout(apiUrl('/api/control/upgrade', 'local'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkOnly: false }),
        }, 125_000).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) {
          anyFailed = true;
          const errMsg = esc(res.data?.error || '更新失败');
          if (isFleetMode) setStatus('local', `<span class="pill bad">更新失败</span> <span class="hint">${errMsg}</span>`);
          else body.innerHTML = `<div class="banner bad"><div>更新没成功：${errMsg}</div></div>`;
        } else {
          anyUpdated = true;
          const nextVer = fmtVersion(res.data.upgradedVersion || res.data.currentVersion, res.data.upgradedTo || res.data.currentSha);
          if (!res.data.needsRestart) {
            if (isFleetMode) setStatus('local', `<span class="pill ok">已是最新 ${esc(nextVer)}</span>`);
            else body.innerHTML = `<div class="banner ok"><div>已经是最新版本（${esc(nextVer)}）</div></div>`;
          } else {
            const busy = await isNodeBusyNow('local');
            if (busy) {
              if (isFleetMode) setStatus('local', `<span class="pill ok">代码已更新 ${esc(nextVer)}</span> <span class="hint">本机正在干活，任务完成后点重启生效</span>`);
              else body.innerHTML = `<div class="banner ok"><div>代码已更新到 <b>${esc(nextVer)}</b>，本机正在干活，任务完成后点重启生效</div></div>`;
            } else if ((state.localConfig ?? state.config)?.canRestart !== false) {
              restartedLocal = true;
              state.updateAvailable = false;
              if (applyBtn) applyBtn.style.display = 'none';
              if (isFleetMode) setStatus('local', `<span class="pill ok">已更新到 ${esc(nextVer)}，正在重启...</span>`);
              else body.innerHTML = `<div class="banner ok"><div>已更新到 <b>${esc(nextVer)}</b>，正在重启，好了会自动刷新...</div></div>`;
              if (isFleetMode) showToast('更新完成，正在重启本机，好了会自动刷新...');
              const started = await restartService({ reload: true, targetNode: 'local', message: '更新好了，正在重启...' });
              if (!started) setTimeout(() => window.location.reload(), 1000);
            } else {
              restartedLocal = true;
              if (isFleetMode) setStatus('local', `<span class="pill ok">已更新到 ${esc(nextVer)}，马上刷新...</span>`);
              else body.innerHTML = `<div class="banner ok"><div>已更新到 <b>${esc(nextVer)}</b>，马上刷新页面...</div></div>`;
              setTimeout(() => window.location.reload(), 800);
            }
          }
        }
      } catch (err) {
        anyFailed = true;
        if (isFleetMode) setStatus('local', `<span class="pill bad">更新失败</span> <span class="hint">${esc(err.message)}</span>`);
        else body.innerHTML = `<div class="banner bad"><div>更新没成功：${esc(err.message)}</div></div>`;
      }
    }

    if (!restartedLocal) {
      if (!anyFailed && anyUpdated && uniqueIds.length === fleetUpgradeCandidates.length) {
        state.updateAvailable = false;
        if (applyBtn) applyBtn.style.display = 'none';
      }
      await refresh({ fresh: true });
    }
  } finally {
    if (!restartedLocal) {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = prevBtnText;
      }
      if (applyBtn && applyBtn !== triggerBtn) applyBtn.disabled = false;
      document.querySelectorAll('#umBody [data-um-one]').forEach(b => { b.disabled = false; });
    }
  }
}

async function openUpgradeModal(targetOverride = null) {
  const modal = document.getElementById('upgradeModal');
  if (!modal.open) modal.showModal();
  const explicit = typeof targetOverride === 'string' ? targetOverride : null;
  const target = explicit || (hasPeers() && state.activeNode === 'ALL' ? 'ALL' : realNode(state.activeNode));
  upgradeModalTarget = target;
  fleetUpgradeCandidates = [];

  const titleEl = document.getElementById('umTitle');
  const body = document.getElementById('umBody');
  const applyBtn = document.getElementById('umApply');
  const checkAllBtn = document.getElementById('umCheckAll');
  const verEl = document.getElementById('umVersion');
  applyBtn.style.display = 'none';
  applyBtn.disabled = false;

  if (target === 'ALL' && hasPeers()) {
    if (titleEl) titleEl.textContent = '检查更新 · 全部电脑';
    if (checkAllBtn) checkAllBtn.style.display = 'none';
    body.textContent = '正在检查全部电脑的版本...';
    verEl.textContent = '';

    const nodes = state.fleet?.nodes?.length
      ? state.fleet.nodes
      : [
          { id: 'local', name: state.localConfig?.pc || '本机', isLocal: true, online: true },
          ...(state.localConfig?.peers ?? []).map(p => ({ id: p.id, name: p.name, online: false })),
        ];
    const results = await Promise.all(nodes.map(async node => {
      if (!node.online && !node.isLocal) return { node, offline: true };
      const res = await checkNodeUpgrade(node.isLocal ? 'local' : node.id);
      return { node, ...res };
    }));
    const updatable = results.filter(r => r.ok && !r.data.upToDate);
    const failed = results.filter(r => !r.offline && !r.ok);
    const offlineCnt = results.filter(r => r.offline).length;
    const onlineChecked = results.length - offlineCnt;
    fleetUpgradeCandidates = updatable.map(r => (r.node.isLocal ? 'local' : r.node.id));
    state.updateAvailable = updatable.length > 0;
    verEl.textContent = `已检查 ${onlineChecked} 台电脑`;

    let summaryHtml = '';
    if (updatable.length > 0) {
      summaryHtml = `<div class="banner"><div>有 <b>${updatable.length}</b> 台电脑可更新${offlineCnt ? `（${offlineCnt} 台离线已跳过）` : ''}</div></div>`;
      const sampleCommits = updatable[0].data.commits || [];
      if (sampleCommits.length) {
        summaryHtml += `<details style="margin-top:8px;"><summary>查看更新内容（${sampleCommits.length} 条）</summary><pre style="margin:6px 0 0;">${esc(sampleCommits.join('\n'))}</pre></details>`;
      }
      applyBtn.style.display = 'inline-flex';
      applyBtn.textContent = `一键更新全部 (${updatable.length} 台)`;
    } else if (failed.length === 0) {
      summaryHtml = `<div class="banner ok"><div>全部在线电脑已是最新版本</div></div>`;
    } else {
      summaryHtml = `<div class="banner bad"><div>部分电脑检查失败，请看下方详情</div></div>`;
    }

    const rowsHtml = results.map(r => {
      const id = r.node.isLocal ? 'local' : r.node.id;
      const label = `${esc(r.node.name)}${r.node.isLocal ? ' (本机)' : ''}`;
      const busy = (r.node.status?.activeRuns ?? []).length > 0;
      const busyPill = busy ? '<span class="pill">正在干活</span>' : '';
      let verText = fmtVersion(r.node.version);
      let statusHtml = '';
      if (r.offline) {
        statusHtml = '<span class="pill">离线</span>';
      } else if (!r.ok) {
        statusHtml = `<span class="pill bad">检查失败</span> <span class="hint">${esc(r.error)}</span>`;
      } else if (r.data.upToDate) {
        verText = fmtVersion(r.data.currentVersion, r.data.currentSha) || verText;
        statusHtml = `${busyPill}<span class="pill ok">已是最新</span>`;
      } else {
        verText = fmtVersion(r.data.currentVersion, r.data.currentSha) || verText;
        const targetVer = fmtVersion(r.data.latestVersion, r.data.latestSha);
        statusHtml = `${busyPill}<span class="pill warn">可更新 ${r.data.behindCount} 处</span><span class="upgrade-row-ver">→ ${esc(targetVer)}</span><button type="button" class="sm" data-um-one="${esc(id)}">更新这台</button>`;
      }
      return `<div class="upgrade-row" data-um-row="${esc(id)}">` +
        `<div class="upgrade-row-main"><b>${label}</b><span class="upgrade-row-ver">${verText ? esc(verText) : '—'}</span></div>` +
        `<div class="upgrade-row-status" data-um-status="${esc(id)}">${statusHtml}</div>` +
        `</div>`;
    }).join('');
    body.innerHTML = `${summaryHtml}<div class="upgrade-list">${rowsHtml}</div>`;
    body.querySelectorAll('[data-um-one]').forEach(btn => {
      btn.onclick = () => runNodesUpgrade([btn.dataset.umOne], btn);
    });
    render();
    return;
  }

  if (titleEl) titleEl.textContent = `检查更新 · ${nodeName(target)}`;
  if (checkAllBtn) checkAllBtn.style.display = hasPeers() ? 'inline-flex' : 'none';
  body.textContent = '正在检查更新...';
  verEl.textContent = '';

  const res = await checkNodeUpgrade(target);
  if (!res.ok) {
    body.innerHTML = `<span style="color:var(--bad);">检查失败：${esc(res.error)}</span>`;
    return;
  }
  const d = res.data;
  const curVer = fmtVersion(d.currentVersion, d.currentSha);
  const nextVer = fmtVersion(d.latestVersion, d.latestSha);
  verEl.textContent = `当前版本：${curVer}`;
  if (d.upToDate) {
    state.updateAvailable = false;
    body.innerHTML = `<div class="banner ok"><div>已经是最新版本（${esc(curVer)}）</div></div>`;
  } else {
    state.updateAvailable = true;
    fleetUpgradeCandidates = [target];
    applyBtn.style.display = 'inline-flex';
    applyBtn.textContent = '一键更新并重启';
    body.innerHTML = `<div class="banner"><div>有新版本：<b>${esc(curVer)}</b> → <b>${esc(nextVer)}</b>，共 ${d.behindCount} 处更新</div></div>` +
      `<pre>${esc((d.commits || []).join('\n'))}</pre>` +
      `<div class="hint">更新前会先自己检查一遍，有问题就不换，继续用现在的版本。</div>`;
  }
  render();
}

async function toggleAutoStart(enable, btn) {
  await withBusy(btn, enable ? '正在开启...' : '正在关闭...', async () => {
    await postJson(apiUrl('/api/control/autostart'), { action: enable ? 'enable' : 'disable' });
    showToast(enable ? '以后开机会自动启动' : '以后开机不会自动启动');
    refresh();
  });
}

async function restartService({ reload = true, message = '正在重启，好了会自动刷新...', targetNode = state.activeNode } = {}) {
  const btn = document.getElementById('btnRestart');
  if (btn) btn.disabled = true;
  const prevHealth = await fetchWithTimeout(apiUrl('/healthz', targetNode), { cache: 'no-store' }, 5_000).then(r => r.json()).catch(() => null);
  const prevStartedAt = prevHealth?.startedAt ?? null;
  const res = await fetchWithTimeout(apiUrl('/api/control/restart', targetNode), { method: 'POST' }, 20_000)
    .then(async r => ({ ok: r.ok, data: await r.json() }))
    .catch(err => ({ ok: false, data: { error: err.message } }));
  if (!res.ok) {
    if (btn) btn.disabled = false;
    showToast(res.data.error || '重启失败', 'bad');
    return false;
  }
  showToast(message);
  let tries = 0;
  const timer = setInterval(async () => {
    tries += 1;
    try {
      const data = await fetchWithTimeout(apiUrl('/healthz', targetNode), { cache: 'no-store' }, 5_000).then(r => r.ok ? r.json() : null);
      const isNewServer = data?.ok && (
        (prevStartedAt && data.startedAt && data.startedAt !== prevStartedAt) ||
        (!prevStartedAt && tries >= 4) ||
        (!data.startedAt && tries >= 4)
      );
      if (isNewServer) {
        clearInterval(timer);
        if (reload && targetNode === 'local') {
          window.location.reload();
          return;
        }
        showToast('已经重新启动好了');
        refresh({ includeGithub: true });
      }
    } catch { /* restarting */ }
    if (tries >= 30) {
      clearInterval(timer);
      if (btn) btn.disabled = false;
      showToast('没有自动启动起来。请在那台电脑上手动打开一次 Soloyard', 'bad');
    }
  }, 800);
  return true;
}

let nodeSwitchSeq = 0;
let switchProgressTimer = null;

function setSwitchProgress(phase) {
  const bar = document.getElementById('switchProgress');
  const mainEl = document.querySelector('main');
  clearTimeout(switchProgressTimer);
  if (phase === 'start') {
    mainEl?.classList.add('is-switching');
    if (bar) {
      bar.classList.remove('done');
      void bar.offsetWidth;
      bar.classList.add('active', 'loading');
    }
    return;
  }
  mainEl?.classList.remove('is-switching');
  if (bar) {
    bar.classList.remove('loading');
    bar.classList.add('active', 'done');
    switchProgressTimer = setTimeout(() => {
      bar.classList.remove('active', 'done');
    }, 260);
  }
}

function updateNodeBarSwitchingUi() {
  const nodeBar = document.getElementById('nodeBar');
  if (!nodeBar) return;
  nodeBar.querySelectorAll('[data-switch-node]').forEach(btn => {
    btn.classList.toggle('switching', state.switchingTo === btn.dataset.switchNode);
  });
  let hint = nodeBar.querySelector('.node-switch-hint');
  if (state.switchingTo) {
    if (!hint) {
      hint = document.createElement('span');
      hint.className = 'hint node-switch-hint';
      nodeBar.appendChild(hint);
    }
    hint.textContent = `正在同步 ${nodeName(state.switchingTo)}...`;
  } else if (hint) {
    hint.remove();
  }
}

async function switchNode(nodeId) {
  if (nodeId === state.activeNode && !state.switchingTo) return;
  const mySeq = ++nodeSwitchSeq;
  state.switchingTo = nodeId;
  state.nodeLoading = true;
  setSwitchProgress('start');
  updateNodeBarSwitchingUi();

  try {
    if (nodeId === 'ALL') {
      let fleet = state.fleet?.nodes?.length ? state.fleet : null;
      if (!fleet) {
        fleet = await fetch('/api/fleet/overview').then(r => (r.ok ? r.json() : null)).catch(() => null);
      }
      if (mySeq !== nodeSwitchSeq) return;
      if (!fleet) {
        state.switchingTo = null;
        state.nodeLoading = false;
        setSwitchProgress('done');
        updateNodeBarSwitchingUi();
        showToast(`切换失败：连不上 ${nodeName(nodeId)}`, 'bad');
        return;
      }
      refreshSeq += 1;
      state.activeNode = 'ALL';
      state.fleet = fleet;
      state.tasks = withSentTasks(fleet.tasks ?? []);
      state.ghRepos = null;
      if (state.localGithub) state.github = state.localGithub;
      state.switchingTo = null;
      state.nodeLoading = false;
      setSwitchProgress('done');
      render();
      // Refresh fleet overview quietly in the background after painting synchronously.
      fetchFleetOverviewOnly({ fresh: false });
      return;
    }

    const ghPromise = fetch(apiUrl('/api/github/status', nodeId)).then(r => (r.ok ? r.json() : null)).catch(() => null);
    const bundle = await fetchNodeBundle(nodeId);
    if (mySeq !== nodeSwitchSeq) return;
    if (!bundle || (!bundle.status && !bundle.config)) {
      state.switchingTo = null;
      state.nodeLoading = false;
      setSwitchProgress('done');
      updateNodeBarSwitchingUi();
      showToast(`切换失败：连不上 ${nodeName(nodeId)}`, 'bad');
      return;
    }

    refreshSeq += 1;
    state.activeNode = nodeId;
    state.nodeTaskScope = 'node';
    state.ghRepos = null;
    if (state.repo !== 'ALL') {
      const targetProjs = bundle.config?.projects ?? (nodeId === 'local' ? state.localConfig?.projects : state.fleet?.nodes?.find(n => n.id === nodeId)?.projects);
      if (Array.isArray(targetProjs) && !targetProjs.some(p => p.repo === state.repo)) {
        state.repo = 'ALL';
      }
    }
    if (bundle.status) state.status = bundle.status;
    if (bundle.doctor) state.doctor = bundle.doctor;
    if (bundle.config) {
      state.config = bundle.config;
      if (nodeId === 'local') state.localConfig = bundle.config;
    }
    if (bundle.signin !== undefined) state.signin = bundle.signin;
    if (bundle.accounts !== undefined) {
      state.accounts = bundle.accounts;
      if (typeof acctCache !== 'undefined' && bundle.accounts?.clis) acctCache.set(nodeId, bundle.accounts);
    }
    state.tasks = withSentTasks(bundle.tasks ?? []);
    state.switchingTo = null;
    state.nodeLoading = false;
    setSwitchProgress('done');
    render();

    ghPromise.then(gh => {
      if (!gh || mySeq !== nodeSwitchSeq) return;
      if (nodeId === 'local') state.localGithub = gh;
      if (state.activeNode === nodeId) {
        state.github = gh;
        render();
      }
    });
  } catch {
    if (mySeq !== nodeSwitchSeq) return;
    state.switchingTo = null;
    state.nodeLoading = false;
    setSwitchProgress('done');
    updateNodeBarSwitchingUi();
    showToast(`切换失败：连不上 ${nodeName(nodeId)}`, 'bad');
  }
}

function paintPeersList() {
  const peers = state.localConfig?.peers ?? [];
  const fleetNodes = state.fleet?.nodes ?? [];
  const hubProjectsCount = state.localConfig?.projects?.length ?? 0;
  const syncAllBtn = document.getElementById('peersSyncAllProjectsBtn');
  if (syncAllBtn) {
    syncAllBtn.style.display = peers.length > 0 && hubProjectsCount > 0 ? 'inline-flex' : 'none';
    syncAllBtn.onclick = async () => {
      if (!await askConfirm('把这里的项目加到全部电脑？', `${(state.localConfig?.projects ?? []).map(p => p.displayName || p.repo).join('、')} 会加到 ${peers.length} 台电脑上。那边已经设好的岗位不会变；没设岗位的只看进度，不干活。`, { okText: '加过去' })) return;
      syncAllBtn.disabled = true;
      syncAllBtn.textContent = '正在加...';
      showBoxError('peersError', '');
      try {
        const res = await fetch('/api/peers/sync-projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) return showBoxError('peersError', res.data.error || '同步项目失败');
        const d = res.data;
        const okAll = d.peersOk === d.peersTotal;
        if (!okAll) showBoxError('peersError', (d.results ?? []).filter(r => !r.ok).map(r => r.error).join('；'));
        showToast(`${d.projectsCount} 个项目已加到 ${d.peersOk}/${d.peersTotal} 台电脑`, okAll ? 'ok' : 'warn');
        refresh();
      } catch (err) {
        showBoxError('peersError', err.message);
      } finally {
        syncAllBtn.disabled = false;
        syncAllBtn.textContent = '把这里的项目加到全部电脑';
      }
    };
  }
  const listEl = document.getElementById('peersList');
  listEl.innerHTML = peers.length ? peers.map(p => {
    const fn = fleetNodes.find(n => n.id === p.id);
    const cls = fn ? (fn.online && !cannotWork(fn) ? 'ok' : 'bad') : 'warn';
    const syncProjBtn = hubProjectsCount > 0 && fn?.online
      ? `<button type="button" class="sm" data-sync-proj-peer="${esc(p.id)}">把项目加过去</button>`
      : '';
    const syncGhBtn = state.localGithub?.loggedIn && fn?.online && usesGithub() !== false
      ? `<button type="button" class="sm" data-sync-gh-peer="${esc(p.id)}">用这里的 GitHub 登录</button>`
      : '';
    const isRelay = String(p.url || '').startsWith('relay://');
    const transBadge = isRelay
      ? '<span class="transport-pill relay" title="经过云服务器，全程加密">云服务器</span>'
      : '<span class="transport-pill lan" title="同一个局域网里直接连">直连</span>';
    return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:13px;">` +
      `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><i class="dot ${cls}"></i> <b>${esc(p.name)}</b> ${transBadge} <span class="hint">${esc(p.url)}</span></div>` +
      `<div style="display:flex;gap:6px;flex-wrap:wrap;">` +
      `${syncProjBtn}` +
      `${syncGhBtn}` +
      `<button type="button" class="sm" data-open-peer="${esc(p.id)}">打开</button>` +
      `<button type="button" class="sm danger" data-del-peer="${esc(p.id)}">移除</button>` +
      `</div></div>`;
  }).join('') : '<div class="hint">还没接入其他电脑。粘贴对方的配对码就能在一个网页里管全部电脑。</div>';
  listEl.querySelectorAll('[data-sync-proj-peer]').forEach(btn => {
    btn.onclick = async () => {
      const pid = btn.dataset.syncProjPeer;
      btn.disabled = true;
      btn.textContent = '正在加...';
      showBoxError('peersError', '');
      try {
        const res = await fetch('/api/peers/sync-projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peerId: pid }),
        }).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) return showBoxError('peersError', res.data.error || '同步项目失败');
        const pr = res.data.results?.[0];
        if (pr?.ok) {
          showToast(`${res.data.projectsCount} 个项目已加到 ${pr.peerName || pid}`);
        } else {
          showBoxError('peersError', pr?.error || '没加成功，再试一次');
        }
        refresh();
      } catch (err) {
        showBoxError('peersError', err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '把项目加过去';
      }
    };
  });
  listEl.querySelectorAll('[data-sync-gh-peer]').forEach(btn => {
    btn.onclick = async () => {
      const pid = btn.dataset.syncGhPeer;
      btn.disabled = true;
      btn.textContent = '同步中...';
      try {
        const res = await fetch('/api/peers/sync-github', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peerId: pid }),
        }).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) return showBoxError('peersError', res.data.error || '同步失败');
        showToast(`${res.data.peerName || pid} 已用 @${res.data.username || ''} 登录 GitHub`);
        refresh();
        renderPeersModal();
      } catch (err) {
        showBoxError('peersError', err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '用这里的 GitHub 登录';
      }
    };
  });
  listEl.querySelectorAll('[data-open-peer]').forEach(btn => {
    btn.onclick = () => { document.getElementById('peersModal').close(); switchNode(btn.dataset.openPeer); };
  });
  listEl.querySelectorAll('[data-del-peer]').forEach(btn => {
    btn.onclick = async () => {
      const pid = btn.dataset.delPeer;
      if (!await askConfirm(`移除 ${nodeName(pid)}？`, '这里不再显示它。那台电脑上的程序照常运行，要再连上得重新粘贴配对码。', { okText: '移除', danger: true })) return;
      const prevPeers = state.localConfig?.peers ? [...state.localConfig.peers] : null;
      const prevNodes = state.fleet?.nodes ? [...state.fleet.nodes] : null;
      if (state.localConfig?.peers) state.localConfig = { ...state.localConfig, peers: state.localConfig.peers.filter(p => p.id !== pid) };
      if (state.fleet?.nodes) state.fleet = { ...state.fleet, nodes: state.fleet.nodes.filter(n => n.id !== pid) };
      if (state.activeNode === pid) state.activeNode = 'local';
      paintPeersList();
      render();
      try {
        await postJson(`/api/peers?id=${encodeURIComponent(pid)}`, undefined, 'DELETE');
        showToast(`已移除 ${pid}`);
        refresh();
      } catch (err) {
        if (prevPeers && state.localConfig) state.localConfig = { ...state.localConfig, peers: prevPeers };
        if (prevNodes && state.fleet) state.fleet = { ...state.fleet, nodes: prevNodes };
        paintPeersList();
        render();
        showBoxError('peersError', err.message);
      }
    };
  });
}

async function renderPeersModal() {
  showBoxError('peersError', '');
  paintPeersList();
  const prevPeersJson = JSON.stringify(state.localConfig?.peers ?? []);
  const [ra, localCfg] = await Promise.all([
    fetchWithTimeout('/api/remote-access', {}, 10_000).then(r => r.json()).catch(e => ({ error: e.message })),
    fetchWithTimeout('/api/config', {}, 10_000).then(r => r.json()).catch(() => state.localConfig),
  ]);
  if (localCfg) state.localConfig = localCfg;
  const raRelayBadge = document.getElementById('raRelayBadge');
  const raRelaySummary = document.getElementById('raRelaySummary');
  const raRelayEnableBtn = document.getElementById('raRelayEnableBtn');
  const raRelayRotateBtn = document.getElementById('raRelayRotateBtn');
  const raRelayCodeBox = document.getElementById('raRelayCodeBox');
  if (raRelayBadge && raRelaySummary && raRelayCodeBox) {
    if (ra.error) {
      raRelayBadge.className = 'pill bad';
      raRelayBadge.textContent = '异常';
      raRelayCodeBox.innerHTML = '';
    } else if (ra.relayConnected) {
      if (ra.relayCode) {
        raRelayBadge.className = 'pill ok';
        raRelayBadge.textContent = '可以配对';
        raRelaySummary.textContent = '把下面的配对码粘贴到主电脑的“电脑”窗口里就连上了，内容全程加密。';
        if (raRelayEnableBtn) raRelayEnableBtn.style.display = 'none';
        if (raRelayRotateBtn) raRelayRotateBtn.style.display = 'inline-flex';
        raRelayCodeBox.innerHTML =
          `<div class="pair-box"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">` +
          `<span><b>配对码</b> · ${esc(ra.relayBaseUrl || '')}</span>` +
          `<button type="button" class="sm primary" data-copy-pair="${esc(ra.relayCode)}">复制配对码</button></div>` +
          `<div class="pair-code">${esc(ra.relayCode)}</div></div>`;
        raRelayCodeBox.querySelectorAll('[data-copy-pair]').forEach(btn => {
          btn.onclick = async () => {
            const ok = await copyCmd(btn.dataset.copyPair);
            showToast(ok ? '已复制，粘贴到主电脑' : '复制失败', ok ? 'ok' : 'warn');
          };
        });
      } else {
        raRelayBadge.className = 'pill warn';
        raRelayBadge.textContent = '待生成';
        raRelaySummary.textContent = '已连上云服务器，可以生成配对码了。';
        if (raRelayEnableBtn) raRelayEnableBtn.style.display = 'inline-flex';
        if (raRelayRotateBtn) raRelayRotateBtn.style.display = 'none';
        raRelayCodeBox.innerHTML = '';
      }
    } else {
      raRelayBadge.className = 'pill';
      raRelayBadge.textContent = '没连云服务器';
      raRelaySummary.textContent = '先在「设置中心 → 通知与汇报」里选择云服务器通知并保存，才能生成配对码。';
      if (raRelayEnableBtn) raRelayEnableBtn.style.display = 'none';
      if (raRelayRotateBtn) raRelayRotateBtn.style.display = 'none';
      raRelayCodeBox.innerHTML = '';
    }
  }

  const raSummary = document.getElementById('raSummary');
  const raToggle = document.getElementById('raToggleBtn');
  const raRotate = document.getElementById('raRotateBtn');
  const raRestart = document.getElementById('raRestartBtn');
  const raCodes = document.getElementById('raCodes');
  if (ra.error) {
    raSummary.textContent = ra.error;
    raCodes.innerHTML = '';
  } else if (ra.enabled) {
    raSummary.innerHTML = `同一个局域网里的电脑可以直接连过来（端口 <b>${esc(ra.port)}</b>，要有配对码才行）`;
    raToggle.textContent = '关闭局域网访问';
    raRotate.style.display = 'inline-flex';
    raRestart.style.display = ra.needsRestart ? 'inline-flex' : 'none';
    raCodes.innerHTML = (ra.pairingCodes || []).map(c =>
      `<div class="pair-box"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">` +
      `<span><b>${esc(c.kind)}</b> · ${esc(c.url)}</span>` +
      `<button type="button" class="sm" data-copy-pair="${esc(c.code)}">复制配对码</button></div>` +
      `<div class="pair-code">${esc(c.code)}</div></div>`
    ).join('') || '<div class="hint">这台电脑现在没连局域网</div>';
    raCodes.querySelectorAll('[data-copy-pair]').forEach(btn => {
      btn.onclick = async () => {
        const ok = await copyCmd(btn.dataset.copyPair);
        showToast(ok ? '已复制，粘贴到主电脑的“电脑”窗口' : '复制失败', ok ? 'ok' : 'warn');
      };
    });
  } else {
    raSummary.textContent = '现在只有这台电脑自己能打开控制台，最安全。';
    raToggle.textContent = '开启局域网访问';
    raRotate.style.display = 'none';
    raRestart.style.display = 'none';
    raCodes.innerHTML = '';
  }

  if (JSON.stringify(state.localConfig?.peers ?? []) !== prevPeersJson) {
    paintPeersList();
  }
}

async function openPeersModal() {
  const modal = document.getElementById('peersModal');
  if (!modal.open) modal.showModal();
  await renderPeersModal();
}

const raRelayEnableEl = document.getElementById('raRelayEnableBtn');
if (raRelayEnableEl) {
  raRelayEnableEl.onclick = () => {
    showBoxError('peersError', '');
    return withBusy(raRelayEnableEl, '正在生成...', async () => {
      await postJson('/api/remote-access', { relayOnly: true });
      await renderPeersModal();
      refresh();
      showToast('配对码已生成');
    }, 'peersError');
  };
}
const raRelayRotateEl = document.getElementById('raRelayRotateBtn');
if (raRelayRotateEl) {
  raRelayRotateEl.onclick = async () => {
    if (!await askConfirm('换一个新的配对码？', '旧的马上失效，主电脑会断开，要在主电脑重新粘贴新的。', { okText: '换新的', danger: true })) return;
    showBoxError('peersError', '');
    await withBusy(raRelayRotateEl, '正在换...', async () => {
      await postJson('/api/remote-access', { relayOnly: true, rotateToken: true });
      await renderPeersModal();
      showToast('新的配对码已生成');
    }, 'peersError');
  };
}

document.getElementById('raToggleBtn').onclick = async e => {
  showBoxError('peersError', '');
  const enable = !state.localConfig?.remoteAccess?.enabled;
  const done = await withBusy(e.currentTarget, enable ? '正在开启...' : '正在关闭...', async () => {
    await postJson('/api/remote-access', { enabled: enable });
    if (state.localConfig) state.localConfig = { ...state.localConfig, remoteAccess: { ...(state.localConfig.remoteAccess ?? {}), enabled: enable } };
    refresh();
    return true;
  }, 'peersError');
  if (!done) return;
  // Redrawn once the button is itself again, since the redraw writes its new words.
  await renderPeersModal();
  document.getElementById('raRestartBtn').style.display = 'inline-flex';
  showToast(enable ? '已打开，再点“重启生效”就能连了' : '已关闭，点“重启生效”');
};
document.getElementById('raRotateBtn').onclick = async e => {
  const btn = e.currentTarget;
  if (!await askConfirm('换一个新的配对码？', '旧的会失效，连过这台的电脑要重新粘贴新的。', { okText: '换新的', danger: true })) return;
  await withBusy(btn, '正在换...', async () => {
    await postJson('/api/remote-access', { enabled: true, rotateToken: true });
    await renderPeersModal();
    showToast('新的配对码已生成，重启后生效');
  }, 'peersError');
};
document.getElementById('raRestartBtn').onclick = () => {
  document.getElementById('peersModal').close();
  restartService({ reload: true, targetNode: 'local', message: '正在重启，好了会自动刷新...' });
};
document.getElementById('peerAddBtn').onclick = async () => {
  showBoxError('peersError', '');
  const btn = document.getElementById('peerAddBtn');
  btn.disabled = true;
  btn.textContent = '连接测试中...';
  try {
    const res = await fetch('/api/peers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingCode: document.getElementById('peerCodeInput').value.trim(),
        url: document.getElementById('peerUrlInput').value.trim(),
        token: document.getElementById('peerTokenInput').value.trim(),
        name: document.getElementById('peerNameInput').value.trim(),
      }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('peersError', res.data.error || '没连上');
    document.getElementById('peerCodeInput').value = '';
    document.getElementById('peerUrlInput').value = '';
    document.getElementById('peerTokenInput').value = '';
    document.getElementById('peerNameInput').value = '';
    if (res.data?.peer && state.localConfig) {
      const peers = Array.isArray(state.localConfig.peers) ? [...state.localConfig.peers] : [];
      if (!peers.some(p => p.id === res.data.peer.id)) peers.push(res.data.peer);
      state.localConfig = { ...state.localConfig, peers };
    }
    paintPeersList();
    render();
    showToast(`已连接：${res.data.peer.name}`);
    refresh();
  } catch (err) {
    showBoxError('peersError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接并添加';
  }
};

document.getElementById('btnRelay').onclick = () => openRelayModal('network');
document.getElementById('btnNodeSettings').onclick = () => openRelayModal('general');
document.getElementById('btnUpgrade').onclick = () => closeSettingsThen(() => openUpgradeModal());
document.getElementById('btnUpgradeMenu')?.addEventListener('click', () => openUpgradeModal());
document.getElementById('umRecheck').onclick = () => openUpgradeModal(upgradeModalTarget);
document.getElementById('umCheckAll')?.addEventListener('click', () => openUpgradeModal('ALL'));

document.querySelectorAll('input[name="rmMode"]').forEach(el => {
  el.onchange = updateRelayModeUi;
});
document.getElementById('rmJoinPaste').addEventListener('input', e => tryParseJoinPaste(e.target.value));
document.getElementById('rmJoinPaste').addEventListener('paste', () => setTimeout(() => tryParseJoinPaste(document.getElementById('rmJoinPaste').value), 20));

document.getElementById('rmSave').onclick = async () => {
  showBoxError('rmError', '');
  const linkMode = document.querySelector('input[name="rmMode"]:checked')?.value || 'none';
  const mode = linkMode === 'relay' ? 'bell-sse' : 'direct';
  const mergeMode = document.getElementById('rmSetupMerge')?.value === 'github' ? 'github' : 'computer';
  const webhookRaw = document.getElementById('rmWebhookUrl')?.value.trim() || '';
  const clearWebhook = Boolean(document.getElementById('rmWebhookClear')?.checked);
  const sharedCaches = {};
  const cachePairs = [
    ['PNPM_STORE_DIR', 'rmCachePnpm'],
    ['PIP_CACHE_DIR', 'rmCachePip'],
    ['UV_CACHE_DIR', 'rmCacheUv'],
    ['CARGO_HOME', 'rmCacheCargo'],
  ];
  for (const [k, id] of cachePairs) {
    const v = document.getElementById(id)?.value.trim();
    if (v) sharedCaches[k] = v;
  }
  const modelProfiles = {};
  const expiresAt = {};
  document.querySelectorAll('#rmModelProfilesBox [data-mp-cli]').forEach(row => {
    const cli = row.dataset.mpCli;
    const split = sel => (row.querySelector(sel)?.value ?? '').split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
    const models = split('[data-mp-models]');
    const { model: defaultModel, effort } = FleetModels.read(row.querySelector('[data-mp-default]'));
    const backup = FleetModels.read(row.querySelector('[data-mp-fallback]')).model;
    const fallbackModels = [...new Set([backup, ...(backup ? state.config?.modelProfiles?.[cli]?.fallbackModels?.slice(1) ?? [] : [])].filter(Boolean))];
    if (models.length || defaultModel || effort || fallbackModels.length) {
      modelProfiles[cli] = { models, defaultModel, fallbackModels, ...(effort ? { effort } : {}) };
    }
    const exp = row.querySelector('[data-mp-expires]')?.value.trim() ?? '';
    const orig = state.config?.quotaPolicy?.expiresAt?.[cli];
    if (exp) expiresAt[cli] = String(orig).slice(0, 10) === exp ? orig : `${exp}T23:59:59.000Z`;
  });
  const reviewPick = FleetModels.read(document.getElementById('rmReviewPick'));
  const l1Pick = document.getElementById('rmTieredL1Pick') ? FleetModels.read(document.getElementById('rmTieredL1Pick')) : { model: '', effort: '' };
  const reservedRaw = document.getElementById('rmReservedClis')?.value ?? '';
  const resumeEl = document.getElementById('rmResumeCodex');
  const autoEl = document.getElementById('rmAutoRouting');
  const rmUrlVal = document.getElementById('rmUrl').value.trim();
  const rmTokVal = document.getElementById('rmToken').value.trim();
  const rmJoinVal = linkMode === 'relay' ? document.getElementById('rmJoinPaste').value.trim() : '';
  const keepPendingRelay = linkMode === 'relay'
    && rmRelayModalInitial.link === 'relay'
    && !rmRelayModalInitial.hasRelayCreds
    && !rmUrlVal && !rmTokVal && !rmJoinVal
    && !state.config?.trigger?.hasToken;
  const payload = {
    ...(keepPendingRelay ? {} : { mode }),
    url: rmUrlVal,
    token: rmTokVal,
    pc: document.getElementById('rmPc').value.trim(),
    slotsTotal: Number(document.getElementById('rmSlots').value || 2),
    joinCommand: rmJoinVal,
    ...(realNode(state.activeNode) === 'local' ? { nodeRole: document.getElementById('rmNodeRole')?.value || 'auto' } : {}),
    modelProfiles: Object.keys(modelProfiles).length ? modelProfiles : null,
    quotaPolicy: {
      preferExpiring: Boolean(document.getElementById('rmPreferExpiring')?.checked),
      ...(resumeEl ? { resumeCodex: resumeEl.checked } : {}),
      reservedClis: reservedRaw.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean),
      expiresAt,
    },
    ...(autoEl ? { autoRouting: { enabled: autoEl.checked } } : {}),
    reviewPolicy: {
      defaultMode: document.getElementById('rmReviewDefaultMode')?.value || 'auto',
      reviewer: document.getElementById('rmReviewReviewer')?.value || 'lead',
      reviewerCli: document.getElementById('rmReviewCli')?.value.trim() || '',
      reviewerModel: reviewPick.model,
      ...(reviewPick.effort ? { reviewerEffort: reviewPick.effort } : {}),
      timing: document.getElementById('rmReviewTiming')?.value || 'immediate',
      autoRework: Boolean(document.getElementById('rmReviewAutoRework')?.checked),
      maxRework: Number(document.getElementById('rmReviewMaxRework')?.value ?? 2),
      secondaryReview: {
        enabled: Boolean(document.getElementById('rmSecondaryEnabled')?.checked),
        reviewer: document.getElementById('rmSecondaryReviewer')?.value || 'gm',
      },
      onFailure: document.getElementById('rmReviewOnFailure')?.value || 'retry',
      fallbackOnCooldown: Boolean(document.getElementById('rmReviewFallbackCooldown')?.checked),
      batchReview: document.getElementById('rmReviewBatchEnabled')?.checked !== false,
      batchMaxTasks: Number(document.getElementById('rmReviewBatchMax')?.value ?? 8),
      ...(state.config?.reviewPolicy?.batchMaxDiffLines ? { batchMaxDiffLines: state.config.reviewPolicy.batchMaxDiffLines } : {}),
      tieredReview: {
        enabled: Boolean(document.getElementById('rmTieredEnabled')?.checked),
        autoAcceptLowRisk: Boolean(document.getElementById('rmTieredAutoL0')?.checked),
        ...(state.config?.reviewPolicy?.tieredReview?.maxLowRiskFiles ? { maxLowRiskFiles: state.config.reviewPolicy.tieredReview.maxLowRiskFiles } : {}),
        ...(state.config?.reviewPolicy?.tieredReview?.maxLowRiskLines ? { maxLowRiskLines: state.config.reviewPolicy.tieredReview.maxLowRiskLines } : {}),
        l1Cli: document.getElementById('rmTieredL1Cli')?.value.trim() || '',
        l1Model: l1Pick.model,
        ...(l1Pick.effort ? { l1Effort: l1Pick.effort } : {}),
      },
    },
    schedulePolicy: {
      mode: document.getElementById('rmScheduleMode')?.value || 'auto_parallel',
    },
    reportPolicy: {
      autoBatchReport: Boolean(document.getElementById('rmAutoBatchReport')?.checked),
      alertOnlyActionable: Boolean(document.getElementById('rmAlertOnlyActionable')?.checked),
      ...(clearWebhook ? { clearWebhook: true } : webhookRaw ? { webhookUrl: webhookRaw } : {}),
    },
    setup: { link: linkMode, merge: mergeMode },
    runGuard: {
      maxRepeatErrors: Number(document.getElementById('rmGuardRepeat')?.value ?? 4),
      idleMinutes: Number(document.getElementById('rmGuardIdle')?.value ?? 25),
      maxDeletedFiles: Number(document.getElementById('rmGuardDelFiles')?.value ?? 15),
      maxDeletedLines: Number(document.getElementById('rmGuardDelLines')?.value ?? 500),
    },
    budgets: {
      dailyRuns: Number(document.getElementById('rmBudgetRuns')?.value ?? 0),
      dailyMinutes: Number(document.getElementById('rmBudgetMins')?.value ?? 0),
    },
    sandboxBackend: document.getElementById('rmSandboxBackend')?.value || 'auto',
    sharedCaches: Object.keys(sharedCaches).length ? sharedCaches : null,
    optionalModules: { signin: Boolean(document.getElementById('rmOptSignin')?.checked) },
  };
  const btn = document.getElementById('rmSave');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const res = await fetchWithTimeout(apiUrl('/api/config/relay'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 30_000).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) {
      showBoxError('rmError', res.data.error || '保存失败');
      return;
    }
    const prevLink = state.config?.setup?.link ?? ((state.config?.trigger?.mode ?? 'direct') === 'bell-sse' ? 'relay' : 'none');
    const changed = prevLink !== linkMode;
    if (res.data?.config) {
      state.config = res.data.config;
      if (state.activeNode === 'local' || state.activeNode === 'ALL') state.localConfig = res.data.config;
    }
    document.getElementById('relayModal').close();
    render();
    showToast(!changed ? '已保存' : linkMode === 'relay' ? '已保存，正在连接云服务器' : linkMode === 'lan' ? '已改成同局域网直连通知' : '已改成单机定时看');
    refresh();
  } catch (err) {
    showBoxError('rmError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存';
  }
};

document.getElementById('umApply').onclick = async () => {
  const btn = document.getElementById('umApply');
  const ids = fleetUpgradeCandidates.length
    ? [...fleetUpgradeCandidates]
    : [upgradeModalTarget && upgradeModalTarget !== 'ALL' ? upgradeModalTarget : 'local'];
  await runNodesUpgrade(ids, btn);
};

// Every pause button: the words change at once and the new state shows as soon as it is confirmed.
async function setPaused(nodeId, paused) {
  if (state.pausing.has(nodeId)) return;
  state.pausing.set(nodeId, paused);
  render();
  try {
    await postJson(apiUrl(paused ? '/api/control/pause' : '/api/control/resume', nodeId), {});
    const node = state.fleet?.nodes?.find(n => (nodeId === 'local' ? n.isLocal : n.id === nodeId));
    if (node?.status) node.status.paused = paused;
    if (state.activeNode === nodeId && state.status) state.status.paused = paused;
    showToast(`${nodeName(nodeId)} ${paused ? '不再接新任务，正在做的会做完' : '恢复接活了'}`);
    refresh();
  } catch (err) {
    showToast(err.message, 'bad');
  } finally {
    state.pausing.delete(nodeId);
    render();
  }
}
document.getElementById('btnPause').onclick = () => setPaused(state.activeNode, !state.status?.paused);
document.getElementById('btnPauseMenu').onclick = () => document.getElementById('btnPause').click();
document.getElementById('btnResync').onclick = async () => {
  const btn = document.getElementById('btnResync');
  const prevText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '刷新中...';
  setSwitchProgress('start');
  if (typeof maybeRefreshStaleQuotas === 'function') {
    maybeRefreshStaleQuotas(state.activeNode === 'ALL' ? null : [state.activeNode], { force: true });
  }
  try {
    if (state.activeNode === 'ALL') {
      await refresh({ fresh: true });
      showToast('已刷新');
      return;
    }
    const res = await fetch(apiUrl('/api/control/resync'), { method: 'POST' })
      .then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showToast(res.data.error || '刷新失败', 'bad');
    if (res.data.skipped && res.data.reason === 'paused') {
      showToast('已刷新。现在暂停着，不会接新任务');
    } else {
      showToast('已刷新');
    }
    await refresh();
  } catch (err) {
    showToast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
    setSwitchProgress('done');
  }
};
