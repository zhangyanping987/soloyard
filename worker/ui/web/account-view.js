// One small tile per account wherever AI tools are listed, and one window per account that holds everything else.
// Loaded before app.js, whose helpers it uses once the page runs.
const acctCache = new Map(); // computer -> /api/accounts
const acctEnv = new Map(); // computer -> /api/environment
let acctOpen = null; // { node, cli, id, busy, note }
let acctPollTimer = null;

const realNode = id => (!id || id === 'ALL' ? 'local' : id);

function setNodeDoctor(id, doctor) {
  if (!doctor) return;
  if (id === realNode(state.activeNode)) state.doctor = doctor;
  const n = (state.fleet?.nodes ?? []).find(x => x.id === id);
  if (n) n.doctor = doctor;
}

// Every tool here is a command line, so the word adds nothing to its name.
const shortCliName = name => String(name).replace(/ CLI$/, '');

// The accounts of one tool on one computer; before they are read, the summary that comes with the tool will do.
function cliAccounts(node, c) {
  const list = acctCache.get(node)?.clis?.find(g => g.cli === c.name)?.accounts;
  if (list?.length) return list;
  const s = c.accountSummary ?? {};
  return [{ ...s, id: s.activeAccountId || 'default', isActive: true, isDefault: (s.activeAccountId || 'default') === 'default' }];
}

const acctBadge = (c, a) => (a.isDefault || c.disabled || !c.installed ? formatCliBadge(c) : (b => ({ dot: b.cls, pillCls: b.cls, text: b.text, shortText: b.text, rank: 1, detail: '' }))(accountStatusBadge(a)));

function acctTile(node, c, a, many) {
  const b = acctBadge(c, a);
  const q = FleetQuota.short(a);
  const fine = b.dot === 'ok';
  const name = `${shortCliName(c.displayName || c.name)}${many ? ` · ${a.label || a.id}` : ''}`;
  const right = fine && q ? `<span class="acct-num ${q.cls}">${esc(q.text)}</span>` : `<span class="acct-num ${fine ? '' : b.pillCls}">${esc(b.shortText)}</span>`;
  return `<button type="button" class="acct-tile" data-acct-tile data-node="${esc(node)}" data-cli="${esc(c.name)}" data-id="${esc(a.id)}" title="${esc(`${name}：${b.text}${q ? `，${q.text}` : ''}。点开看详情`)}">` +
    `<span class="acct-name"><i class="dot ${b.dot}"></i>${esc(name)}</span>${right}</button>`;
}

function acctTiles(node, clis) {
  const rank = c => formatCliBadge(c).rank;
  return [...clis].sort((x, y) => rank(x) - rank(y) || String(x.displayName || x.name).localeCompare(String(y.displayName || y.name))).map(c => {
    const list = cliAccounts(node, c);
    return list.map(a => acctTile(node, c, a, list.length > 1)).join('');
  }).join('');
}

function bindAcctTiles(root) {
  root.querySelectorAll('[data-acct-tile]').forEach(el => {
    el.onclick = e => { e.stopPropagation(); openAccountWindow(el.dataset.node, el.dataset.cli, el.dataset.id); };
  });
}

function currentAcct() {
  const c = acctOpen && nodeClis(acctOpen.node).find(x => x.name === acctOpen.cli);
  if (!c) return null;
  const list = cliAccounts(acctOpen.node, c);
  return { c, a: list.find(x => x.id === acctOpen.id) ?? list[0], group: acctCache.get(acctOpen.node)?.clis?.find(g => g.cli === c.name) };
}

async function openAccountWindow(node, cli, id = 'default') {
  acctOpen = { node: realNode(node), cli, id, busy: '', note: '' };
  showBoxError('acctError', '');
  const modal = document.getElementById('acctModal');
  renderAccountWindow();
  if (!modal.open) modal.showModal();
  if (typeof maybeRefreshStaleQuotas === 'function') maybeRefreshStaleQuotas([at.node], { staleMs: 2 * 60_000 });
  await loadAccountWindow();
}

async function loadAccountWindow() {
  clearTimeout(acctPollTimer);
  const at = acctOpen;
  if (!at || !document.getElementById('acctModal').open) return;
  const get = p => fetchWithTimeout(apiUrl(p, at.node), {}, 10_000).then(r => (r.ok ? r.json() : null)).catch(() => null);
  const [accounts, env] = await Promise.all([get('/api/accounts'), get('/api/environment')]);
  if (accounts) acctCache.set(at.node, accounts);
  if (env) acctEnv.set(at.node, env);
  if (acctOpen !== at) return;
  renderAccountWindow();
  if (env?.running || env?.waiting?.length) acctPollTimer = setTimeout(loadAccountWindow, 4000);
}

function renderAccountWindow() {
  const cur = currentAcct();
  const body = document.getElementById('acctBody');
  if (!cur) { body.innerHTML = '<div class="hint">这台电脑上没有这个 AI 了</div>'; return; }
  const { c, a, group } = cur;
  const { node, busy, note } = acctOpen;
  const local = node === 'local';
  const many = (group?.accounts?.length ?? 1) > 1;
  const b = acctBadge(c, a);
  const hook = c.protocol === 'webhook';
  const usable = c.installed && !c.disabled;
  const s = a.isDefault ? c.lastSmoke : null;
  const needLogin = c.status === 'need_login' || c.status === 'need_key' || s?.kind === 'need_login' || a.status === 'auth_required';
  const works = a.isDefault ? ['ready_code', 'reached'].includes(s?.kind) : a.status === 'ready_code';
  const env = acctEnv.get(node);
  const checking = Boolean(env?.running === c.name || env?.waiting?.includes(c.name));

  document.getElementById('acctTitle').textContent = `${shortCliName(c.displayName || c.name)}${many ? ` · ${a.label || a.id}` : ''}`;
  document.getElementById('acctNode').textContent = nodeName(node);

  const act = (key, text, cls = '') => `<button type="button" class="sm ${cls}" data-acct-do="${key}" ${busy ? 'disabled' : ''}>${busy === key ? '稍等...' : text}</button>`;
  const canRead = Boolean(a.canReadQuota ?? a.hasQuotaCommand);
  const quota = usable && !hook
    ? `<section class="acct-sec"><div class="acct-sec-head"><b>额度</b><span>${canRead ? act('quota', '刷新') : ''}${needsManualQuota(a, canRead) ? act('fill', '手动填') : ''}</span></div>${FleetQuota.block(a)}</section>`
    : '';

  const sign = a.isDefault ? c.signinSummary : null;
  const facts = [
    ['账号', a.accountLabel || c.localAuth?.accountLabel || ''],
    ['干活', Number(a.runsTotal) > 0 ? `今天 ${Number(a.runsToday ?? 0)} 次，一共 ${Number(a.runsTotal)} 次` : usable ? '还没干过活' : ''],
    ['暂停到', a.coolingDown && a.cooldownUntil ? fmtShortTime(a.cooldownUntil) : ''],
    ['套餐', a.isDefault ? c.info?.plan ?? '' : ''],
    ['新版本', a.isDefault && c.info?.latestVersion && c.info.latestVersion !== c.info.version ? `${c.info.latestVersion}（现在是 ${c.info.version || c.version || ''}）` : ''],
    ['登录到期', a.isDefault && Date.parse(c.info?.expiresAt ?? '') ? new Date(c.info.expiresAt).toLocaleDateString() : ''],
    ['连续签到', a.isDefault && c.info?.streakDays ? `${c.info.streakDays} 天` : ''],
    ['每日签到', sign ? signinStatusBadge(sign.status).text : ''],
    ['上次测试', s ? `${s.ok ? '通过' : [s.conclusion, needLogin ? '' : s.action].filter(Boolean).join('。')}（${fmtShortTime(s.testedAt)}）` : ''],
  ].filter(([, v]) => v);
  const factsHtml = facts.length ? `<dl class="acct-facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : '';
  const helpHtml = s && !s.ok && !needLogin ? FleetHelp.buttons({ error: s.conclusion || b.text, cli: c.name, node }) : '';
  const outHtml = s && !s.ok && s.outputTail ? `<details class="self-report"><summary>看测试时的输出</summary><pre>${esc(s.outputTail)}</pre></details>` : '';
  const modelsHtml = usable && a.isDefault ? FleetModels.infoHtml(c, act('usual', '换平时用的模型') + act('models', '重新读')) : '';
  const checkHtml = usable && a.isDefault ? selfCheckHtml(c.name, env) : '';
  const tech = [c.name, hook ? '网址触发' : c.bin, c.version, c.billingMode?.label, a.hasSecrets ? `已填密钥：${(a.configuredKeys ?? []).join('、')}` : ''].filter(Boolean).join(' · ');

  const login = !usable ? '' : hook ? ['login', '改网址和密钥'] : c.status === 'need_key' || a.mode === 'apikey' ? ['login', '填密钥'] : ['login', needLogin || !s ? '登录' : '重新登录'];
  const test = usable ? ['test', '测试能不能用'] : '';
  const main = c.disabled ? ['toggle', '启用'] : needLogin ? login : works ? '' : test;
  const rest = [
    local && usable && many && !a.isActive ? ['switch', '改用这个账号'] : '',
    login, test,
    usable && !hook && a.isDefault && !checking ? ['check', '自查'] : '',
  ].filter(x => x && x !== main);
  // These act on the whole tool, so they sit with its own login only.
  const rare = [
    sign && a.isDefault ? ['signin', '签到设置'] : '',
    !c.builtin && !hook && a.isDefault ? ['edit', '编辑'] : '',
    c.disabled || !a.isDefault ? '' : ['toggle', '停用'],
    local && !a.isDefault ? ['drop', '移除这个账号', 'danger'] : '',
    !c.builtin && a.isDefault ? ['delete', '删除', 'danger'] : '',
  ].filter(Boolean);
  const failover = local && many
    ? `<label class="check-line"><input type="checkbox" id="acctFailover" ${group.autoFailover ? 'checked' : ''} /> 额度用完自动换下一个账号（平台可能当成绕开限制而封号，建议关）</label>`
    : '';
  const open = document.getElementById('acctRare')?.open ? 'open' : '';

  body.innerHTML = `<div class="acct-state"><span class="pill ${b.pillCls}">${esc(b.text)}</span>${many && a.isActive ? '<span class="hint">正在用这个账号</span>' : ''}</div>` +
    (note ? `<div class="banner ${note.cls ?? ''}"><div>${esc(note.text)}</div></div>` : '') +
    quota + modelsHtml + factsHtml + helpHtml + outHtml + checkHtml +
    `<div class="acct-actions">${main ? act(main[0], main[1], 'primary') : ''}${rest.map(x => act(...x)).join('')}</div>` +
    (rare.length || failover || tech
      ? `<details id="acctRare" ${open}><summary>更多</summary><div class="hint" style="overflow-wrap:anywhere;margin-top:6px;">${esc(tech)}</div>${failover}<div class="acct-actions">${rare.map(x => act(...x)).join('')}</div></details>`
      : '');
  body.querySelectorAll('[data-acct-do]').forEach(btn => { btn.onclick = () => doAccount(btn.dataset.acctDo); });
  const fo = document.getElementById('acctFailover');
  if (fo) fo.onchange = () => optimisticAccountStep('failover', () => {
    const prev = group ? group.autoFailover : undefined;
    if (group) group.autoFailover = fo.checked;
    return () => { if (group) group.autoFailover = prev; };
  }, () => postJson('/api/accounts/failover', { cli: c.name, autoFailover: fo.checked }));
}

// Runs an account change optimistically in local cache and rolls back if the request fails.
async function optimisticAccountStep(key, applyLocal, run, done = null) {
  const at = acctOpen;
  const rollback = applyLocal?.() ?? null;
  Object.assign(at, { busy: '', note: '' });
  showBoxError('acctError', '');
  renderAccountWindow();
  refreshAcctLists();
  try {
    const data = await run();
    if (data?.accounts?.clis) {
      acctCache.set(at.node, data.accounts);
      if (at.node === 'local') state.accounts = data.accounts;
    }
    setNodeDoctor(at.node, data?.doctor);
    at.note = done?.(data) ?? '';
  } catch (err) {
    rollback?.();
    if (acctOpen === at) showBoxError('acctError', err.message, { cli: at.cli, node: at.node });
  }
  if (acctOpen === at) renderAccountWindow();
  refreshAcctLists();
}

// Runs one request for the open account and shows whatever came back, here and on the page behind.
async function accountStep(key, run, done = null) {
  const at = acctOpen;
  Object.assign(at, { busy: key, note: '' });
  showBoxError('acctError', '');
  renderAccountWindow();
  try {
    const data = await run();
    if (data?.accounts?.clis) {
      acctCache.set(at.node, data.accounts);
      if (at.node === 'local') state.accounts = data.accounts;
    }
    setNodeDoctor(at.node, data?.doctor);
    at.note = done?.(data) ?? '';
  } catch (err) {
    if (acctOpen === at) showBoxError('acctError', err.message, { cli: at.cli, node: at.node });
  }
  at.busy = '';
  if (acctOpen === at) renderAccountWindow();
  refreshAcctLists();
}

function refreshAcctLists() {
  if (document.getElementById('accountsModal').open) renderAccountsOverview();
  if (document.getElementById('cliModal').open) renderCliModalList();
  render();
}

async function doAccount(key) {
  const { node, cli, id } = acctOpen;
  const { c, a } = currentAcct();
  const path = p => apiUrl(p, node);
  const closeWindow = () => document.getElementById('acctModal').close();
  if (key === 'quota') return accountStep(key, () => postJson(path('/api/accounts/check'), { cli, accountId: id, mode: 'quota' }), d => (d.ok ? { cls: 'ok', text: '额度已更新' } : { text: '这次没读到额度，显示的还是上次的' }));
  if (key === 'models') return accountStep(key, () => postJson(path('/api/config/adapter/info'), { name: cli }), () => (currentAcct().c.info?.error ? { text: '这次没读到，显示的还是上次的' } : { cls: 'ok', text: '读好了' }));
  if (key === 'usual') {
    let config = node === 'local' ? state.localConfig : (node === state.activeNode ? state.config : null);
    if (!config) {
      try {
        config = await fetch(path('/api/config')).then(r => r.json());
      } catch { return accountStep(key, () => { throw new Error('没读到现在的设置，再试一次'); }); }
    }
    const now = config.modelProfiles?.[cli] ?? {};
    const saved = await openAsk({
      title: `${cliLabel(cli)} 平时用哪个模型`, okText: '保存',
      html: `<div class="hint" style="margin-bottom:8px;">任务或岗位里另外选了的，按那边的来。</div>${FleetModels.html({ cli, node, model: now.defaultModel ?? '', effort: now.effort ?? '' })}`,
      onOk: async dlg => {
        const { model, effort } = FleetModels.read(dlg);
        const { defaultModel, effort: _old, ...rest } = now;
        const next = { ...rest, ...(model ? { defaultModel: model } : {}), ...(effort ? { effort } : {}) };
        const all = { ...config.modelProfiles, [cli]: next };
        if (!Object.keys(next).some(k => (Array.isArray(next[k]) ? next[k].length : next[k]))) delete all[cli];
        await postJson(path('/api/config/relay'), { modelProfiles: Object.keys(all).length ? all : null });
        config.modelProfiles = Object.keys(all).length ? all : {};
        return true;
      },
    });
    if (saved) { showToast('已保存，下一个任务开始用'); refresh(); }
    return;
  }
  if (key === 'fill') return fillQuota(cli, id, node, loadAccountWindow);
  if (key === 'test') return accountStep(key, () => postJson(path('/api/accounts/check'), { cli, accountId: id, mode: 'smoke' }), d => {
    const k = d.result ?? {};
    if (k.kind === 'reached') return { cls: 'ok', text: '叫得到。能不能交活，要派个任务才知道' };
    if (k.ok && k.kind !== 'chat_only') return { cls: 'ok', text: '测试通过，能回话也能写文件' };
    return k.ok ? { text: '能回话，但写不了文件，不适合写代码' } : { cls: 'bad', text: `没通过：${[k.conclusion, k.action].filter(Boolean).join('。')}` };
  });
  if (key === 'check') { await accountStep(key, () => postJson(path('/api/environment/self-check'), { names: [cli] })); return loadAccountWindow(); }
  if (key === 'switch') return optimisticAccountStep(key, () => {
    const prevAccts = acctCache.get(node) ? JSON.parse(JSON.stringify(acctCache.get(node))) : null;
    const grp = acctCache.get(node)?.clis?.find(g => g.cli === cli);
    if (grp) {
      grp.activeAccountId = id;
      for (const x of grp.accounts ?? []) x.isActive = x.id === id;
    }
    return () => {
      if (prevAccts) {
        acctCache.set(node, prevAccts);
        if (node === 'local') state.accounts = prevAccts;
      }
    };
  }, () => postJson('/api/accounts/switch', { cli, accountId: id }), () => ({ cls: 'ok', text: '换好了，以后用这个账号' }));
  if (key === 'toggle') return optimisticAccountStep(key, () => {
    const prevDisabled = c.disabled;
    c.disabled = !prevDisabled;
    return () => { c.disabled = prevDisabled; };
  }, () => postJson(path('/api/config/adapter/toggle'), { name: cli, disabled: !c.disabled }));
  if (key === 'signin') return openSigninPage();
  if (key === 'login') {
    if (c.protocol === 'webhook') return openGrokBotModal(node, c);
    return openCliLoginModal(cli, { autoStart: c.status !== 'need_key' && a.mode !== 'apikey', accountId: id, accountLabel: a.isDefault ? '' : a.label, node });
  }
  if (key === 'edit') {
    if (c.protocol === 'webhook') return openGrokBotModal(node, c);
    closeWindow();
    if (node !== realNode(state.activeNode)) await switchNode(node);
    openCliModal();
    return editCustomCli(c);
  }
  if (key === 'delete' && await deleteCustomCli(cli, node)) closeWindow();
  if (key === 'drop' && await deleteCliAccount(cli, id)) closeWindow();
}

// --- Every computer's accounts on one page ---
async function openAccountsModal(focusCli = null, explicitNode = null) {
  if (focusCli) return openAccountWindow(explicitNode || state.activeNode, focusCli);
  const modal = document.getElementById('accountsModal');
  showBoxError('accountsError', '');
  if (!modal.open) modal.showModal();
  renderAccountsOverview();
  if (typeof maybeRefreshStaleQuotas === 'function') maybeRefreshStaleQuotas(null, { staleMs: 2 * 60_000 });
  await Promise.all(onlineNodeIds().map(async id => {
    const data = await fetchWithTimeout(apiUrl('/api/accounts', id), {}, 10_000).then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!data) return;
    acctCache.set(id, data);
    if (id === 'local') state.accounts = data;
  }));
  if (modal.open) renderAccountsOverview();
}

function renderAccountsOverview() {
  const nodes = state.fleet?.nodes?.length ? state.fleet.nodes : [{ id: 'local', name: nodeName('local'), online: true }];
  let login = 0;
  let low = 0;
  const list = document.getElementById('accountsList');
  list.innerHTML = nodes.map(n => {
    const clis = n.online ? nodeClis(n.id).filter(c => c.installed && !c.disabled) : [];
    for (const c of clis) {
      if (c.lastSmoke?.kind === 'need_login' || c.status === 'need_login') login += 1;
      else if (c.lastSmoke?.kind === 'quota_exceeded' || FleetQuota.short(c.accountSummary)?.cls === 'bad') low += 1;
    }
    const lack = n.doctor?.recommendedClis?.length ?? 0;
    return `<section class="acct-pc"><div class="acct-sec-head"><b>${esc(n.name || n.id)}</b>` +
      (n.online ? `<button type="button" class="sm" data-clis-node="${esc(n.id)}">${lack ? `还能装 ${lack} 个` : '安装、添加'}</button>` : '<span class="hint">离线</span>') + '</div>' +
      (clis.length ? `<div class="acct-grid">${acctTiles(n.id, clis)}</div>` : n.online ? '<div class="hint">还没有能用的 AI</div>' : '') + '</section>';
  }).join('');
  const banner = document.getElementById('accountsSummaryBanner');
  const todo = [login ? `${login} 个要登录` : '', low ? `${low} 个额度快用完` : ''].filter(Boolean);
  banner.className = `banner ${todo.length ? '' : 'ok'}`;
  banner.innerHTML = `<div>${todo.length ? `${todo.join('，')}。点它就能处理` : '都正常。点一个看详情'}</div>`;
  bindAcctTiles(list);
  bindCliNodeButtons(list);
  const multi = acctCache.get('local')?.multiAccount === true;
  document.getElementById('btnToggleAddAccount').style.display = multi ? '' : 'none';
  if (!multi) document.getElementById('addAccountForm').style.display = 'none';
  document.getElementById('btnToggleAddAccount').textContent = `给 ${nodeName('local')} 加第二个账号`;
  const sel = document.getElementById('acctCli');
  const keep = sel.value;
  sel.innerHTML = nodeClis('local').filter(c => c.installed && c.protocol !== 'webhook').map(c => `<option value="${esc(c.name)}">${esc(c.displayName || c.name)}</option>`).join('');
  if (keep) sel.value = keep;
}
