// Every project any connected computer follows, with the roles each of them takes.
function fleetProjects() {
  const byRepo = new Map();
  const add = (p, nodeName) => {
    if (!p?.repo) return;
    const cur = byRepo.get(p.repo) ?? { repo: p.repo, displayName: '', roles: [] };
    cur.displayName ||= p.displayName || '';
    for (const r of p.roles ?? []) {
      if (!cur.roles.some(x => x.id === r.id && x.nodeName === nodeName)) cur.roles.push({ ...r, nodeName });
    }
    byRepo.set(p.repo, cur);
  };
  if (hasPeers() && state.fleet?.nodes?.length) {
    for (const n of state.fleet.nodes) for (const p of n.projects ?? []) add(p, n.name || n.id);
  }
  if (state.activeNode === 'local' || state.activeNode === 'ALL') {
    for (const p of state.config?.projects ?? []) add(p, state.localConfig?.pc || '');
  }
  return [...byRepo.values()];
}

function getProjectMeta(repo) {
  const local = (state.config?.projects ?? []).find(p => p.repo === repo);
  if (local) return local;
  for (const n of state.fleet?.nodes ?? []) {
    const found = (n.projects ?? []).find(p => p?.repo === repo);
    if (found) return found;
  }
  return null;
}

function projectDisplayLabel(repo) {
  const meta = getProjectMeta(repo);
  if (meta?.displayName) return meta.displayName;
  return String(repo ?? '').split('/').pop() || String(repo ?? '');
}

function buildLeadPrompt(repo) {
  const label = projectDisplayLabel(repo);
  const kept = getProjectMeta(repo)?.store;
  return [
    `你是「${label} | 负责人」（项目仓库：\`${repo}\`）。`,
    '1. 如果你在本机（已接 soloyard MCP）：直接用 `fleet_tasks` / `fleet_task_add` / `fleet_task_review` / `fleet_intervene` / `fleet_task_logs` 看进度、派任务、验收和处理卡住的任务。',
    kept ? `2. 这个项目的代码和任务表存在 ${kept.name}，不在 GitHub 上。要看代码，先在本机运行 \`soloyard clone ${repo}\`；云端会话读不到它。` : '2. 如果你在云端会话：按仓库里的 `AGENTS.md` 和 `plan.md` 通过 GitHub 派任务，推到项目的工作分支就会自动叫醒电脑。',
    '3. 一件事只由一个人说：你只管这个项目的方案、排期、验收和返工；挑图、合并 main、花钱这类事在这里直接问我。',
    '4. 我每提新要求，先看还没开始的任务，重复的合并、同类的连着排，正在做的不动，然后再派。',
    '5. 现在先告诉我这个项目的进度、等我验收的和卡住的，以及你建议下一步做什么。',
  ].join('\n');
}

const GM_PROMPT = [
  '你是「总经理」（总架构师）。',
  '1. 直接用 soloyard 的 MCP 工具：`fleet_overview` / `fleet_doctor` / `fleet_tasks` 看全部电脑、AI 工具和任务，`fleet_resync` / `fleet_pause_resume` 控制接活。',
  '2. 一件事只由一个人说：你只管跨项目的架构、共用规则、电脑和额度；单个项目的事由它的负责人问我。',
  '3. 现在先用大白话告诉我：每台电脑在不在线、有哪些 AI 能用、有没有风险。',
].join('\n');

function formatCliBadge(c) {
  if (c.disabled) return { dot: '', pillCls: '', text: '已停用', shortText: '已停用', rank: 3, detail: '' };
  if (!c.installed) return { dot: 'warn', pillCls: '', text: '未安装', shortText: '未安装', rank: 4, detail: '' };
  const s = c.lastSmoke;
  if (s) {
    switch (s.kind) {
      case 'ready_code':
        return { dot: 'ok', pillCls: 'ok', text: '可写代码', shortText: '可写代码', rank: 0, detail: '测试通过，能回话也能写文件' };
      case 'reached':
        return { dot: 'ok', pillCls: 'ok', text: '叫得到', shortText: '叫得到', rank: 0, detail: '网址能叫到它；能不能交活，要派个任务才知道' };
      case 'chat_only':
        return { dot: 'warn', pillCls: 'warn', text: '只能聊天，不能改文件', shortText: '只能聊天', rank: 1, detail: '能回话，但写不了文件' };
      case 'quota_exceeded':
        return { dot: 'warn', pillCls: 'warn', text: '额度受限', shortText: '额度受限', rank: 2, detail: s.action || s.conclusion || '额度或速率受限' };
      case 'need_login':
        return { dot: 'bad', pillCls: 'bad', text: '未登录', shortText: '未登录', rank: 2, detail: s.action || s.conclusion || '登录失效或未登录' };
      default:
        return { dot: 'bad', pillCls: 'bad', text: s.label || '异常退出', shortText: s.label || '异常', rank: 2, detail: s.conclusion || '' };
    }
  }
  if (c.status === 'need_login') return { dot: 'bad', pillCls: 'bad', text: '要登录', shortText: '要登录', rank: 2, detail: '' };
  if (c.status === 'need_key') return { dot: 'warn', pillCls: 'warn', text: '没填密钥', shortText: '没填密钥', rank: 2, detail: '' };
  if (c.status === 'ready') return { dot: 'ok', pillCls: 'ok', text: '可以用', shortText: '可以用', rank: 1, detail: '' };
  if (c.status === 'ready (lazy)' && c.localAuth?.detected) {
    return {
      dot: 'ok',
      pillCls: 'ok',
      text: '已登录，没测过',
      shortText: '已登录',
      rank: 1,
      detail: `${c.localAuth.label}，点“测试能不能用”再确认`,
    };
  }
  if (c.status === 'ready (lazy)') return { dot: 'ok', pillCls: 'ok', text: '装了，没测过', shortText: '没测过', rank: 1, detail: '' };
  return { dot: 'warn', pillCls: 'warn', text: c.status, shortText: c.status, rank: 2, detail: '' };
}

function getCliChoices(selectedCli = '', nodeId = state.activeNode) {
  const all = nodeClis(nodeId);
  const installed = all
    .filter(c => c.installed && (!c.disabled || c.name === selectedCli))
    .sort((a, b) => formatCliBadge(a).rank - formatCliBadge(b).rank || String(a.displayName || a.name).localeCompare(String(b.displayName || b.name)));
  const items = installed.map(c => ({
    value: c.name,
    label: `${c.displayName || c.name}（${formatCliBadge(c).shortText}）`,
  }));
  if (selectedCli && !items.some(x => x.value === selectedCli)) {
    items.unshift({ value: selectedCli, label: `${cliLabel(selectedCli)}（这台电脑上没有）` });
  }
  return items;
}

function addRoleRow(role = null) {
  const container = document.getElementById('pmRoles');
  const installed = nodeClis(state.projectTargetNode).filter(c => c.installed && !c.disabled);
  const readyCode = installed.find(c => c.lastSmoke?.kind === 'ready_code');
  const defaultCli = role?.cli || readyCode?.name || installed[0]?.name || 'codex';
  const row = document.createElement('div');
  row.className = 'role-row';
  row.style.gridTemplateColumns = '1fr auto';
  const choices = getCliChoices(defaultCli, state.projectTargetNode);
  const aliasesStr = Array.isArray(role?.aliases) ? role.aliases.join(', ') : String(role?.aliases ?? '');
  const fallbacksStr = Array.isArray(role?.fallbackClis) ? role.fallbackClis.join(', ') : String(role?.fallbackClis ?? '');
  const testCmdStr = Array.isArray(role?.testCommand) ? role.testCommand.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ') : String(role?.testCommand ?? '');
  const promptStr = String(role?.promptExtra ?? '');
  const doesStr = String(role?.does ?? '');
  const doesNotStr = String(role?.doesNot ?? '');
  const scopeStr = String(role?.allowedScope ?? '');
  const isHeavy = Boolean(role?.heavy || Number(role?.slots?.heavy ?? 0) > 0);
  const needsSet = new Set(Array.isArray(role?.needs) ? role.needs : []);
  const KNOWN_NEEDS = ['gpu', 'comfyui', 'unity', 'lfs'];
  const otherNeeds = [...needsSet].filter(n => !KNOWN_NEEDS.includes(n)).join(', ');
  const slotsStr = Object.entries(role?.slots ?? {}).filter(([k]) => k !== 'heavy').map(([k, v]) => (Number(v) === 1 ? k : `${k}:${v}`)).join(', ');
  row.dataset.heavySlots = Number(role?.slots?.heavy ?? 0) || 1;
  const hasAdv = Boolean(slotsStr || aliasesStr || fallbacksStr || testCmdStr || promptStr || doesStr || doesNotStr || scopeStr || isHeavy || needsSet.size);
  const fbChips = installed.map(c => `<span class="tag-btn" data-fb="${esc(c.name)}">+${esc(c.name)}</span>`).join('');
  row.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:6px;min-width:0;">
      <div style="display:grid;grid-template-columns:1fr 1.1fr;gap:8px;">
        <div>
          <div class="role-plain"><b>${esc(FleetPlain.roleName(role?.id ?? 'dev-1', role ? [role] : []))}</b><div class="hint">${esc(doesStr)}</div></div>
          <input class="role-id detail-only" aria-label="岗位名" placeholder="岗位名，如 dev-1" value="${esc(role?.id ?? 'dev-1')}" />
          <div class="quick-tags detail-only">${QUICK_ROLES.map(q => `<span class="tag-btn" data-q="${esc(q)}">${esc(q)}</span>`).join('')}</div>
        </div>
        <div>
          <select class="role-cli">${choices.map(c => `<option value="${esc(c.value)}" ${c.value === defaultCli ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
          <div class="role-model ${role?.model || role?.effort ? '' : 'detail-only'}" style="margin-top:5px;">${FleetModels.html({ cli: defaultCli, node: state.projectTargetNode, model: role?.model ?? '', effort: role?.effort ?? '' })}</div>
        </div>
      </div>
      <label class="hint detail-only" style="display:flex;gap:4px;align-items:center;font-weight:400;">
        <input type="checkbox" class="role-named" ${role?.onlyNamed ? 'checked' : ''} /> 只做点名给它的任务，不主动领别的
      </label>
      <details class="role-adv detail-only" style="margin:2px 0 0;padding:6px 8px;">
        <summary style="font-size:12px;">更多设置（备用 AI、负责什么、电脑要求）${hasAdv ? ' · 已填' : ''}</summary>
        <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
          <input class="role-aliases" placeholder="别的叫法（用逗号隔开，如：工程师1, 后端）" value="${esc(aliasesStr)}" />
          <div>
            <input class="role-fallbacks" placeholder="备用 AI（主 AI 没额度时自动换，用逗号隔开）" value="${esc(fallbacksStr)}" />
            ${fbChips ? `<div class="quick-tags">${fbChips}</div>` : ''}
          </div>
          <input class="role-testcmd" placeholder="做完后运行的测试命令（可不填，如：npm test）" value="${esc(testCmdStr)}" />
          <div class="hint" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
            <span>电脑要有：</span>
            ${KNOWN_NEEDS.map(cap => `<label style="display:inline-flex;gap:3px;align-items:center;font-weight:400;"><input type="checkbox" class="role-need" value="${cap}" ${needsSet.has(cap) ? 'checked' : ''} /> ${NEED_NAMES[cap] ?? cap}</label>`).join('')}
          </div>
          <input class="role-needs-other" placeholder="电脑还要有什么（可选，逗号分隔，如：ram:high, os:linux）" value="${esc(otherNeeds)}" />
          <input class="role-slots" placeholder="占用的资源（可选，如：gpu 或 license:2；电脑设置里要有这个资源才会接活）" value="${esc(slotsStr)}" />
          <label class="hint" style="display:flex;gap:6px;align-items:center;font-weight:400;">
            <input type="checkbox" class="role-heavy" ${isHeavy ? 'checked' : ''} /> 很吃性能，同一台电脑一次只做一个（出图、Unity、视频）
          </label>
          <input class="role-does" placeholder="负责什么（如：核心功能开发与单测）" value="${esc(doesStr)}" />
          <input class="role-doesnot" placeholder="不做什么（如：不改架构、不碰美术素材）" value="${esc(doesNotStr)}" />
          <input class="role-scope" placeholder="可改范围（可选，如：src/**, tests/**）" value="${esc(scopeStr)}" />
          <textarea class="role-prompt" rows="2" placeholder="给它的额外要求（可不填）">${esc(promptStr)}</textarea>
        </div>
      </details>
    </div>
    <button type="button" class="sm danger role-del" style="align-self:flex-start;">删</button>
  `;
  row.querySelectorAll('.tag-btn[data-q]').forEach(btn => {
    btn.onclick = () => { row.querySelector('.role-id').value = btn.dataset.q; };
  });
  row.querySelectorAll('.tag-btn[data-fb]').forEach(btn => {
    btn.onclick = () => {
      const inp = row.querySelector('.role-fallbacks');
      const cur = inp.value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
      if (!cur.includes(btn.dataset.fb)) cur.push(btn.dataset.fb);
      inp.value = cur.join(', ');
    };
  });
  row.querySelector('.role-cli').onchange = e => {
    row.querySelector('.role-model').innerHTML = FleetModels.html({ cli: e.target.value, node: state.projectTargetNode });
  };
  row.querySelector('.role-del').onclick = () => {
    if (container.querySelectorAll('.role-row').length > 1) row.remove();
    else showToast('至少留一个岗位；不想让这台电脑干活，就勾上面的“只看进度”', 'warn');
  };
  container.appendChild(row);
}

async function loadGhRepos(force = false) {
  if (!force && state.ghRepos !== null) return state.ghRepos;
  try {
    const res = await fetchWithTimeout(apiUrl('/api/github-repos', state.projectTargetNode), {}, 15_000).then(r => r.json());
    state.ghRepos = res.available ? (res.repos ?? []) : [];
  } catch {
    state.ghRepos = [];
  }
  return state.ghRepos;
}

function renderRepoPickerList() {
  const listEl = document.getElementById('ghRepoList');
  if (!listEl) return;
  const q = (document.getElementById('ghRepoSearch')?.value ?? '').trim().toLowerCase();
  const current = document.getElementById('pmRepo')?.value?.trim() ?? '';
  const repos = (state.ghRepos ?? []).filter(r => !q || r.nameWithOwner.toLowerCase().includes(q));
  if (!repos.length) {
    listEl.innerHTML = `<div class="hint" style="padding:10px;">${q ? '没有匹配的仓库' : '暂无仓库，可直接粘贴链接'}</div>`;
    return;
  }
  listEl.innerHTML = repos.map(r => {
    const sel = current === r.nameWithOwner ? 'selected' : '';
    const added = Boolean(nodeProject(state.projectTargetNode, r.nameWithOwner));
    return `<div class="repo-item ${sel}" data-repo="${esc(r.nameWithOwner)}" data-branch="${esc(r.defaultBranch || 'dev')}">` +
      `<span><b>${esc(r.nameWithOwner)}</b></span>` +
      `<span class="meta">${added ? '<span class="pill ok">已加入</span>' : ''}<span class="pill">${r.isPrivate ? '私有' : '公开'}</span></span></div>`;
  }).join('');
  listEl.querySelectorAll('.repo-item').forEach(item => {
    item.onclick = () => {
      document.getElementById('pmRepo').value = item.dataset.repo;
      renderRepoPickerList();
    };
  });
}

function stopGhPoll() {
  if (ghPollTimer) { clearInterval(ghPollTimer); ghPollTimer = null; }
}

function ghMethodLabelText(method, st = null) {
  let base = st?.methodLabel || '';
  if (!base) {
    if (method === 'gh') base = '这台电脑的 GitHub 命令行';
    else if (method === 'env') base = '电脑里设好的密钥';
    else if (method === 'gh-hosts') base = '这台电脑的 GitHub 命令行';
    else if (method === 'git-credential') base = '这台电脑的 Git';
    else base = '粘贴的密钥';
  }
  return st?.reusedLocal ? base : base;
}

function updateGhSyncBox(isRemotePeer) {
  const box = document.getElementById('ghSyncFromHubBox');
  if (!box) return;
  if (isRemotePeer && state.localGithub?.loggedIn) {
    const localPc = state.localConfig?.pc || '本机';
    document.getElementById('ghSyncFromHubText').innerHTML =
      `本机（<b>${esc(localPc)}</b>）已登录 <b>@${esc(state.localGithub.username || '')}</b>，可以直接给这台电脑用`;
    box.style.display = 'flex';
  } else {
    box.style.display = 'none';
  }
}

function paintGithubModal(st, isRemotePeer) {
  document.getElementById('ghTitle').textContent = st.loggedIn ? 'GitHub' : '登录 GitHub';
  const loggedPane = document.getElementById('ghLoggedInPane');
  const loginPane = document.getElementById('ghLoginPane');
  if (st.loggedIn) {
    loggedPane.style.display = 'block';
    loginPane.style.display = 'none';
    document.getElementById('ghUsernameLabel').textContent = `@${st.username || 'unknown'}`;
    document.getElementById('ghMethodLabel').textContent = ghMethodLabelText(st.method, st);
    document.getElementById('ghBtnLogout').style.display = st.method === 'token' ? 'inline-flex' : 'none';
    renderGhQuota();
    loadGhQuota(realNode(state.activeNode), { force: true });
  } else {
    loggedPane.style.display = 'none';
    loginPane.style.display = 'block';
    updateGhSyncBox(isRemotePeer);
    document.getElementById('ghDeviceSection').style.display = st.ghInstalled ? 'block' : 'none';
    document.getElementById('ghDeviceBox').style.display = 'none';
    document.getElementById('ghTokenDetails').open = !st.ghInstalled;
  }
}

async function openGithubModal(reopenProject = false, { autoStart = false } = {}) {
  state.reopenProjectAfterGh = Boolean(reopenProject);
  showBoxError('ghError', '');
  stopGhPoll();
  const isRemotePeer = state.activeNode !== 'local' && state.activeNode !== 'ALL';
  const canImmediateAutoStart = Boolean(
    autoStart &&
    !state.github?.loggedIn &&
    state.github?.ghInstalled &&
    !(isRemotePeer && state.localGithub?.loggedIn)
  );
  // Pre-open modal & start device flow synchronously inside the click gesture so popup is never blocked.
  if (canImmediateAutoStart) {
    document.getElementById('ghLoggedInPane').style.display = 'none';
    document.getElementById('ghLoginPane').style.display = 'block';
    document.getElementById('ghDeviceSection').style.display = 'block';
    document.getElementById('ghDeviceBox').style.display = 'none';
    document.getElementById('ghTokenDetails').open = false;
    updateGhSyncBox(isRemotePeer);
    const modal = document.getElementById('githubModal');
    if (!modal.open) modal.showModal();
    triggerGhDeviceLogin();
    return;
  }

  const cached = state.github ?? { ghInstalled: false, loggedIn: false };
  paintGithubModal(cached, isRemotePeer);
  const modal = document.getElementById('githubModal');
  if (!modal.open) modal.showModal();

  const st = await fetchWithTimeout(apiUrl('/api/github/status?refresh=1'), {}, 10_000).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!st) return;
  state.github = st;
  if (!isRemotePeer) state.localGithub = st;
  render();
  if (modal.open) paintGithubModal(st, isRemotePeer);
}

async function onGithubLoginSuccess(username) {
  stopGhPoll();
  state.ghRepos = null;
  const nextGh = { ...(state.github ?? {}), loggedIn: true, username: username || state.github?.username || '' };
  state.github = nextGh;
  if (state.activeNode === 'local' || state.activeNode === 'ALL') state.localGithub = nextGh;
  render();
  showToast(`GitHub 登录成功：@${username || ''}`);
  document.getElementById('githubModal').close();
  refresh({ includeGithub: true });
  loadGhRepos(true);
  if (state.reopenProjectAfterGh) {
    state.reopenProjectAfterGh = false;
    openProjectModal(null);
  }
}

// Computers that follow a project, this one first.
function nodesWith(repo) {
  if (!hasPeers()) return (state.config?.projects ?? []).some(p => p.repo === repo) ? ['local'] : [];
  return ['local', ...(state.localConfig?.peers ?? []).map(p => p.id)].filter(id => nodeProject(id, repo));
}

async function openProjectModal(repoToEdit = null, nodeId = null) {
  showBoxError('pmError', '');
  state.editingRepo = repoToEdit;
  state.projectTargetNode = nodeId || (state.activeNode === 'ALL' ? 'local' : state.activeNode);
  const peers = state.localConfig?.peers ?? [];
  const nodeWrap = document.getElementById('pmNodeWrap');
  const nodeSel = document.getElementById('pmTargetNode');
  if (peers.length > 0) {
    nodeWrap.style.display = 'flex';
    const having = repoToEdit ? nodesWith(repoToEdit) : [];
    document.getElementById('pmNodeLabel').textContent = repoToEdit ? '看哪台电脑上的设置（每台分开设）' : '哪台电脑来接';
    nodeSel.innerHTML = ['local', ...peers.map(p => p.id)]
      .map(id => `<option value="${esc(id)}">${esc(nodeName(id))}${repoToEdit && !having.includes(id) ? '（还没接，保存后就接上）' : ''}</option>`).join('');
    nodeSel.value = state.projectTargetNode;
  } else {
    nodeSel.innerHTML = '';
    nodeWrap.style.display = 'none';
  }
  const other = repoToEdit ? getProjectMeta(repoToEdit) : null;
  const here = repoToEdit ? nodeProject(state.projectTargetNode, repoToEdit) : null;
  const proj = here ?? (other ? { ...other, roles: [] } : null);

  document.getElementById('pmTitle').textContent = proj ? `${proj.displayName || proj.repo} 的设置` : '加入项目';
  document.getElementById('pmRepo').value = proj?.repo ?? '';
  document.getElementById('pmRepo').disabled = Boolean(proj);
  document.querySelector('label[for=pmRepo]').textContent = proj ? '项目' : '或者直接粘贴项目网址';
  const dnEl = document.getElementById('pmDisplayName');
  if (dnEl) dnEl.value = proj?.displayName ?? '';
  document.getElementById('pmBranch').value = proj?.branch ?? 'dev';
  document.getElementById('pmSetup').value = (proj?.setupCommand ?? []).map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const globalRp = state.config?.reviewPolicy ?? state.localConfig?.reviewPolicy ?? {};
  const modeNames = {
    auto: '边做边验（负责人初验，拿不准交总经理）',
    'auto+batch': '边做边验＋二次验收',
    manager: '总经理直接验收',
    manual: '人工验收',
    step: '逐项验收',
    concentrated: '集中验收',
  };
  const globalModeLabel = modeNames[globalRp.defaultMode] ?? modeNames.auto;
  const globalMax = Number.isFinite(Number(globalRp.maxRework)) && Number(globalRp.maxRework) >= 0 ? Number(globalRp.maxRework) : 2;
  const pmRev = document.getElementById('pmReviewMode');
  if (pmRev) {
    const defOpt = pmRev.querySelector('option[value=""]');
    if (defOpt) defOpt.textContent = `跟随全局默认（${globalModeLabel}）`;
    pmRev.value = proj?.reviewPolicy?.defaultMode ?? '';
  }
  const pmMax = document.getElementById('pmMaxRework');
  if (pmMax) {
    pmMax.placeholder = `跟随全局（${globalMax} 次）`;
    pmMax.value = proj?.reviewPolicy?.maxRework ?? '';
  }
  document.getElementById('pmDelete').style.display = here ? 'inline-flex' : 'none';
  document.getElementById('pmMove').style.display = here && hasPeers() && isLocalExecutiveNode() ? 'inline-flex' : 'none';
  document.getElementById('pmExport').style.display = here ? 'inline-flex' : 'none';

  const obsEl = document.getElementById('pmObserveOnly');
  const rolesSec = document.getElementById('pmRolesSection');
  const observeOnly = Boolean(proj && (proj.roles ?? []).length === 0);
  if (obsEl) {
    obsEl.checked = observeOnly;
    obsEl.onchange = () => {
      if (rolesSec) rolesSec.style.display = obsEl.checked ? 'none' : 'block';
    };
  }
  if (rolesSec) rolesSec.style.display = observeOnly ? 'none' : 'block';

  const syncWrap = document.getElementById('pmSyncPeersWrap');
  const syncCb = document.getElementById('pmSyncPeers');
  if (syncWrap) syncWrap.style.display = !proj && state.projectTargetNode === 'local' && hasPeers() ? 'block' : 'none';
  if (syncCb) syncCb.checked = !proj;

  const rolesEl = document.getElementById('pmRoles');
  rolesEl.innerHTML = '';
  document.getElementById('pmRolePresets').innerHTML = (state.config?.rolePresets ?? [])
    .map(p => `<button type="button" class="sm" data-role-preset="${esc(p.key)}">+ ${esc(p.label)}</button>`).join('');
  if (proj?.roles?.length) proj.roles.forEach(r => addRoleRow(r));
  // A new project starts with a whole team; nobody should have to know what a role is first.
  const fresh = !observeOnly && !proj?.roles?.length;
  document.getElementById('pmTeams').style.display = fresh ? 'block' : 'none';
  if (fresh) pickTeam(myTemplates()[0]?.key ?? 'none');
  document.getElementById('pmPrepareWrap').style.display = proj ? 'none' : 'block';
  document.getElementById('pmPrepare').checked = !proj;
  // Read from the project itself; until then there is nothing to choose from.
  const merging = proj?.ownMerging ? null : proj?.merging;
  const showMerge = () => { document.getElementById('pmMergeWrap').style.display = proj ? (merging ? 'block' : 'none') : document.getElementById('pmPrepare').checked ? 'block' : 'none'; };
  FleetMerge.fill(document.getElementById('pmMergeBy'), document.getElementById('pmMergeHint'), merging ?? (proj ? null : { by: state.localConfig?.setup?.merge ?? 'computer', computer: state.localConfig?.pc ?? state.config?.pc }), state.localConfig?.pc ?? state.config?.pc, !proj?.store);
  state.mergeWas = proj ? document.getElementById('pmMergeBy').value : null;
  document.getElementById('pmNewRepo').style.display = proj ? 'none' : '';
  document.getElementById('pmCreateRepo').style.display = state.github?.loggedIn ? '' : 'none';
  showStore(proj);
  document.getElementById('pmPrepare').onchange = showMerge;
  showMerge();

  const pickWrap = document.getElementById('ghPickerWrap');
  const needLogin = document.getElementById('ghPickerNeedLogin');
  pickWrap.style.display = 'none';
  needLogin.style.display = 'none';
  if (!proj) {
    if (!state.github?.loggedIn) {
      needLogin.style.display = 'flex';
    } else {
      pickWrap.style.display = 'flex';
      document.getElementById('ghRepoSearch').value = '';
      if (state.ghRepos !== null) {
        renderRepoPickerList();
      } else {
        document.getElementById('ghRepoList').innerHTML = '<div class="hint" style="padding:10px;">正在拉取 GitHub 仓库...</div>';
      }
      loadGhRepos(false).then(() => renderRepoPickerList());
    }
  }
  const modal = document.getElementById('projectModal');
  if (!modal.open) modal.showModal();
}

document.getElementById('pmTargetNode').onchange = async e => {
  const next = e.target.value;
  if (state.editingRepo) return openProjectModal(state.editingRepo, next);
  state.projectTargetNode = next;
  document.getElementById('pmSyncPeersWrap').style.display = next === 'local' && hasPeers() ? 'block' : 'none';
  // Another computer has other AI tools.
  document.querySelectorAll('#pmRoles .role-cli').forEach(sel => {
    const old = sel.value;
    const choices = getCliChoices('', next);
    sel.innerHTML = choices.map(c => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('');
    if (choices.some(c => c.value === old)) sel.value = old;
    sel.onchange({ target: sel });
  });
};

// On this computer the wizard is the one place to sign in; the dialog manages an existing login.
document.getElementById('btnGithub').onclick = () => {
  if (state.activeNode === 'local' && !state.github?.loggedIn) { location.href = '/guide#github'; return; }
  openGithubModal(false, { autoStart: true });
};
document.getElementById('pmLoginGh').onclick = () => {
  document.getElementById('projectModal').close();
  openGithubModal(true, { autoStart: true });
};
document.getElementById('ghSyncFromHubBtn').onclick = async () => {
  showBoxError('ghError', '');
  const btn = document.getElementById('ghSyncFromHubBtn');
  btn.disabled = true;
  btn.textContent = '同步中...';
  try {
    const res = await fetch('/api/peers/sync-github', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peerId: state.activeNode }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('ghError', res.data.error || '同步失败');
    await onGithubLoginSuccess(res.data.username);
  } catch (err) {
    showBoxError('ghError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '用同一个账号登录';
  }
};
document.getElementById('ghRepoSearch').addEventListener('input', renderRepoPickerList);
document.getElementById('pmRepo').addEventListener('input', renderRepoPickerList);
document.getElementById('ghRefreshRepos').onclick = async () => {
  document.getElementById('ghRepoList').innerHTML = '<div class="hint" style="padding:10px;">正在刷新仓库列表...</div>';
  await loadGhRepos(true);
  renderRepoPickerList();
};
document.getElementById('ghBtnPickAfter').onclick = () => {
  document.getElementById('githubModal').close();
  openProjectModal(null);
};
document.getElementById('ghBtnRefreshRepos2').onclick = async () => {
  showToast('正在刷新 GitHub 仓库列表...');
  await loadGhRepos(true);
  showToast(`已拉取 ${state.ghRepos?.length ?? 0} 个仓库`);
};
document.getElementById('ghBtnLogout').onclick = async () => {
  const hit = [...new Set(knownProjects().filter(p => usesGithub([p])).map(p => projectDisplayLabel(p.repo)))];
  const effect = hit.length ? `这些项目放在 GitHub 上或由 GitHub 合并：${hit.join('、')}。退出后这台电脑读不到它们，也接不了它们的活，要重新登录才行。` : '现在没有项目用到 GitHub，退出不影响干活。';
  if (!await askConfirm('退出 GitHub？', effect, { okText: '退出', danger: true })) return;
  await fetch(apiUrl('/api/github/logout'), { method: 'POST' });
  state.ghRepos = null;
  state.github = { ...(state.github ?? {}), loggedIn: false, username: '' };
  if (state.activeNode === 'local' || state.activeNode === 'ALL') state.localGithub = state.github;
  render();
  openGithubModal(false);
  refresh({ includeGithub: true });
};
async function triggerGhDeviceLogin() {
  showBoxError('ghError', '');
  autoOpenedLoginUrls = new Set();
  openPendingAuthTab('GitHub');
  const btn = document.getElementById('ghStartDevice');
  btn.disabled = true;
  btn.textContent = '获取中...';
  try {
    const res = await fetch(apiUrl('/api/github/login/start'), { method: 'POST' })
      .then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) {
      closePendingAuthPopup();
      return showBoxError('ghError', res.data.error || '无法启动授权');
    }
    const verifyUri = res.data.verificationUri || 'https://github.com/login/device';
    document.getElementById('ghDeviceCode').textContent = res.data.userCode;
    document.getElementById('ghDeviceLink').href = verifyUri;
    document.getElementById('ghDeviceBox').style.display = 'block';
    copyCmd(res.data.userCode).catch(() => false);
    const opened = navigateAuthPopup(verifyUri);
    showToast(opened
      ? `已自动弹出 GitHub 授权页，验证码 ${res.data.userCode} 已复制`
      : `请点「打开授权页」，验证码 ${res.data.userCode} 已复制`, opened ? 'ok' : 'warn');
    stopGhPoll();
    ghPollTimer = setInterval(async () => {
      const st = await fetch(apiUrl('/api/github/status')).then(r => r.json()).catch(() => null);
      if (!st) return;
      if (st.loggedIn) {
        closePendingAuthPopup();
        onGithubLoginSuccess(st.username);
      } else if (st.activeLogin?.state === 'error') {
        stopGhPoll();
        closePendingAuthPopup();
        showBoxError('ghError', st.activeLogin.error || '授权失败，请重试');
      }
    }, 2000);
  } catch (err) {
    closePendingAuthPopup();
    showBoxError('ghError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '用浏览器登录';
  }
}

document.getElementById('ghStartDevice').onclick = triggerGhDeviceLogin;
const ghScanLocalBtn = document.getElementById('ghScanLocalBtn');
if (ghScanLocalBtn) {
  ghScanLocalBtn.onclick = async () => {
    showBoxError('ghError', '');
    ghScanLocalBtn.disabled = true;
    try {
      const st = await fetch(apiUrl('/api/github/status?refresh=1')).then(r => r.json());
      state.github = st;
      if (state.activeNode === 'local') state.localGithub = st;
      render();
      if (st?.loggedIn) {
        document.getElementById('ghLoggedInPane').style.display = 'block';
        document.getElementById('ghLoginPane').style.display = 'none';
        document.getElementById('ghUsernameLabel').textContent = `@${st.username || 'unknown'}`;
        document.getElementById('ghMethodLabel').textContent = ghMethodLabelText(st.method, st);
        document.getElementById('ghBtnLogout').style.display = st.method === 'token' ? 'inline-flex' : 'none';
        showToast(`找到了，已登录 @${st.username || ''}`, 'ok');
      } else {
        showToast('这台电脑上没登录过 GitHub，请用下面的方法登录', 'warn');
      }
    } catch (err) {
      showBoxError('ghError', err?.message || '检测失败');
    } finally {
      ghScanLocalBtn.disabled = false;
    }
  };
}
document.getElementById('ghCopyCode').onclick = async () => {
  const ok = await copyCmd(document.getElementById('ghDeviceCode').textContent);
  showToast(ok ? '已复制验证码' : '复制失败，请手动选中复制', ok ? 'ok' : 'warn');
};

let ghTokenSubmitting = false;
async function submitGhTokenLogin() {
  if (ghTokenSubmitting) return;
  showBoxError('ghError', '');
  const token = document.getElementById('ghTokenInput').value.trim();
  if (!token) return showBoxError('ghError', '先粘贴密钥');
  const btn = document.getElementById('ghTokenSave');
  ghTokenSubmitting = true;
  btn.disabled = true;
  btn.textContent = '验证中...';
  try {
    const res = await fetch(apiUrl('/api/github/login/token'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('ghError', res.data.error || '密钥不对或过期了');
    document.getElementById('ghTokenInput').value = '';
    onGithubLoginSuccess(res.data.username);
  } catch (err) {
    showBoxError('ghError', err.message);
  } finally {
    ghTokenSubmitting = false;
    btn.disabled = false;
    btn.textContent = '验证并登录';
  }
}

document.getElementById('ghTokenSave').onclick = submitGhTokenLogin;
document.getElementById('ghTokenInput').addEventListener('paste', () => {
  setTimeout(() => {
    const val = document.getElementById('ghTokenInput').value.trim();
    if (/^(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}$/.test(val)) {
      submitGhTokenLogin();
    }
  }, 50);
});

document.getElementById('pmAddRole').onclick = () => {
  const used = new Set(readRoleRows().map(r => r.id));
  let n = 1;
  while (used.has(`dev-${n}`)) n += 1;
  addRoleRow({ id: `dev-${n}` });
};

// Templates belong to the person, not to the computer the project goes to.
const myTemplates = () => (state.localConfig ?? state.config)?.teamTemplates ?? [];
function keepTemplates(list) {
  for (const c of [state.localConfig, state.config]) if (c) c.teamTemplates = list;
}
function pickTeam(key) {
  const templates = myTemplates();
  const box = document.getElementById('pmTeams');
  box.innerHTML = `<label>选一个团队（都能再改）</label>${FleetTeams.cards(templates, key)}${/^my-/.test(key) ? '<button type="button" class="link-btn" data-team-drop="1" style="margin-top:6px;">删掉这个模板</button>' : ''}`;
  document.getElementById('pmRoles').innerHTML = '';
  const team = templates.find(t => t.key === key);
  const roles = team ? FleetTeams.assign(team, {
    presets: state.config?.rolePresets, clis: nodeClis(state.projectTargetNode),
    capabilities: nodeCapabilities(state.projectTargetNode),
  }) : [];
  if (roles.length) roles.forEach(r => addRoleRow(r));
  else addRoleRow();
  document.getElementById('pmReviewMode').value = team?.reviewMode === 'manual' ? 'manual' : '';
}
document.getElementById('pmTeams').onclick = async e => {
  const drop = e.target.closest('[data-team-drop]');
  if (drop) {
    const own = myTemplates().find(t => t.key === document.querySelector('#pmTeams .team-card.on')?.dataset.team);
    if (!own || !await askConfirm(`删掉模板“${own.label}”？`, '已经用它加好的项目不受影响。', { okText: '删掉', danger: true })) return;
    await withBusy(drop, '正在删...', async () => {
      const out = await postJson('/api/config/team-template', { remove: own.key });
      keepTemplates(out.teamTemplates);
      pickTeam(out.teamTemplates[0]?.key ?? 'none');
    }, 'pmError');
    return;
  }
  const key = e.target.closest('[data-team]')?.dataset.team;
  if (key) pickTeam(key);
};
document.getElementById('pmSaveTeam').onclick = async e => {
  const btn = e.currentTarget;
  const label = await askText({ title: '存成模板', hint: '以后加项目时可以直接选它。给它起个名字：', okText: '存好' });
  if (!label) return;
  await withBusy(btn, '正在存...', async () => {
    const out = await postJson('/api/config/team-template', { label, roles: readRoleRows(), reviewMode: document.getElementById('pmReviewMode').value });
    keepTemplates(out.teamTemplates);
    showToast(`存好了，以后加项目时选“${label}”`);
  }, 'pmError');
};
function createProject(btn, make) {
  showBoxError('pmError', '');
  return withBusy(btn, '正在新建...', async () => {
    const name = await make(document.getElementById('pmNewRepoName').value.trim());
    document.getElementById('pmRepo').value = name;
    document.getElementById('pmNewRepo').open = false;
    renderRepoPickerList();
    showToast(`建好了：${name}，接着点“保存”`);
  }, 'pmError');
}
document.getElementById('pmCreateHere').onclick = e => createProject(e.target, async name => (await postJson('/api/store/new', { name, folder: document.getElementById('pmNewFolder').value.trim() })).repo);
document.getElementById('pmCreateRepo').onclick = e => createProject(e.target, async name => {
  const { repo } = await postJson('/api/github-repos', { name });
  state.ghRepos = [repo, ...(state.ghRepos ?? [])];
  return repo.nameWithOwner;
});

// Where the code and the task list are kept. Every computer is asked, so it comes in a moment later.
async function showStore(proj) {
  const wrap = document.getElementById('pmStoreWrap');
  const box = document.getElementById('pmStore');
  wrap.style.display = proj && isLocalExecutiveNode() ? 'block' : 'none';
  if (wrap.style.display === 'none') return;
  const { repo } = proj;
  const mine = () => state.editingRepo === repo && document.getElementById('projectModal').open;
  box.innerHTML = `<div class="hint">${proj.store ? `存在 ${esc(proj.store.name)}` : 'GitHub'}，正在看各台电脑...</div>`;
  let at;
  try {
    const res = await fetch(`/api/projects/store?repo=${encodeURIComponent(repo)}`);
    at = await res.json();
    if (!res.ok) throw new Error(at.error);
  } catch (err) { box.innerHTML = `<div class="hint">没读到：${esc(err.message)}</div>`; return; }
  if (state.editingRepo !== repo) return;
  if (at.job && !at.job.done) {
    box.innerHTML = `<div class="hint">正在搬：${esc(at.job.step)}。可以先关掉这个窗口，搬完会自动接着干活。</div>`;
    setTimeout(() => { if (mine()) showStore(proj); }, 2000);
    return;
  }
  const kept = at.now === 'computer';
  const holder = at.computers.find(c => c.here);
  const others = at.computers.filter(c => c.online && !c.here);
  const backup = !kept || !at.backup ? '' : at.backup.error ? `备份到 GitHub 没成功：${at.backup.error}`
    : at.backup.at ? `上次备份到 GitHub：${FleetPlain.shortTime(at.backup.at)}，有改动时每小时备份一次` : '有改动时每小时备份到 GitHub 一次';
  box.innerHTML = `
    <div><b>${kept ? `存在 ${esc(holder?.name ?? proj.store?.name ?? '')}` : '存在 GitHub'}</b></div>
    ${at.job?.error ? `<div class="err-box" style="display:block;">上次没搬成：${esc(at.job.error)}</div>` : ''}
    ${at.job?.note ? `<div class="hint">${esc(at.job.note)}</div>` : ''}
    <div class="hint">${kept ? `这台电脑要开着，别的电脑才能领任务、交活。${esc(backup || '还没有备份，这台电脑坏了代码就没了，隔段时间下载一份存到别处。')}` : '搬到自己的电脑后，不再受 GitHub 的额度和网络影响，那台电脑要一直开着。'}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
      ${others.length ? `<select id="pmStoreTo" aria-label="搬到哪台电脑" style="width:auto;">${others.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>
      <button type="button" class="sm" data-store="move">${kept ? '换到这台' : '搬到这台电脑'}</button>` : ''}
      ${kept && at.backup ? '<button type="button" class="sm" data-store="backup">现在备份</button><button type="button" class="sm" data-store="github">搬回 GitHub</button>' : ''}
      <button type="button" class="sm" data-store="zip">下载全部文件</button>
    </div>`;
  box.onclick = async e => {
    const btn = e.target.closest('[data-store]');
    if (!btn) return;
    const what = btn.dataset.store;
    if (what === 'zip') { location.href = `/api/projects/download?repo=${encodeURIComponent(repo)}`; showToast('正在打包，好了会自动开始下载'); return; }
    const to = what === 'move' ? document.getElementById('pmStoreTo').value : what;
    const name = at.computers.find(c => c.id === to)?.name ?? '';
    if (what === 'move' && !await askConfirm(`把“${projectDisplayLabel(repo)}”搬到 ${name}？`, `代码、任务表和图片都会复制过去，所有电脑一起换到新地方。以后 ${name} 要一直开着。${kept ? '' : 'GitHub 上的那份留着当备份，不要再往那边改；在云端运行的 AI（包括 Grok Bot）读不到搬走后的项目。'}`, { okText: '开始搬' })) return;
    if (what === 'github' && !await askConfirm(`把“${projectDisplayLabel(repo)}”搬回 GitHub？`, '最新的内容会先传回 GitHub，再让所有电脑换过去。这台电脑上的那份会留着，不删。', { okText: '搬回去' })) return;
    await withBusy(btn, what === 'backup' ? '正在备份...' : '正在搬...', async () => {
      await postJson('/api/projects/store', { repo, to });
      if (what === 'backup') showToast('备份好了');
    }, 'pmError');
    if (mine()) showStore(proj);
    if (what !== 'backup') refresh();
  };
}

// Adds the missing files to a project that is already followed.
const askReplace = msg => askConfirm('换成新的文件？', `${msg}。旧文件在项目的历史记录里，随时找得回来。`, { okText: '换成新的' });
const preparing = new Set();
async function prepareProjectFlow(repo, node, replace = false, mergeBy = '') {
  if (preparing.has(repo)) return showToast('已经在准备了', 'warn');
  const name = projectDisplayLabel(repo);
  if (!replace && mergeBy && !await askConfirm(`改由这台电脑合并“${name}”？`, '以后做完的活由这台电脑测试并合并，不花 GitHub 的额度，这台电脑要开着。会往项目里提交这个改动。', { okText: '改由这台电脑合并' })) return;
  if (!replace && !mergeBy && !await askConfirm(`准备好“${name}”？`, `会往 ${repo} 提交几个文件：任务表和检查规则。已有的文件不动。做完的活默认由这台电脑测试并合并，不花钱，在项目设置里可以改。`, { okText: '准备好' })) return;
  showToast('正在准备，约半分钟...');
  preparing.add(repo);
  try {
    const there = nodeProject(node, repo);
    const out = await postJson('/api/config/project/prepare', { repo, branch: there?.branch, ...(mergeBy ? { mergeBy } : {}), ...(replace ? { replace } : {}) });
    if (node && node !== 'local') await postJson(apiUrl('/api/control/resync', node), {}).catch(() => {});
    showToast(mergeBy ? (out.kept ? '这个项目有自己的合并方式，没有改' : '改好了，以后由这台电脑合并') : out.files.length ? `准备好了，加了 ${out.files.length} 个文件` : '本来就是准备好的');
    refresh();
  } catch (err) {
    preparing.delete(repo);
    if (err.code === 'files_differ' && !replace && await askReplace(err.message)) return prepareProjectFlow(repo, node, true, mergeBy);
    showToast(err.message, 'bad');
  } finally {
    preparing.delete(repo);
  }
}
document.getElementById('projectModal').addEventListener('click', e => {
  const key = e.target.closest('[data-role-preset]')?.dataset.rolePreset;
  if (!key) return;
  const preset = (state.config?.rolePresets ?? []).find(p => p.key === key);
  if (preset) addRoleRow(preset);
});

function readRoleRows() {
  return [...document.querySelectorAll('#pmRoles .role-row')].map(row => {
    const { model, effort } = FleetModels.read(row);
    const aliases = (row.querySelector('.role-aliases')?.value ?? '').split(/[,，]+/).map(s => s.trim()).filter(Boolean);
    const fallbackClis = (row.querySelector('.role-fallbacks')?.value ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    const testCommand = (row.querySelector('.role-testcmd')?.value ?? '').trim();
    const words = cls => (row.querySelector(cls)?.value ?? '').split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
    const needs = [...new Set([...[...row.querySelectorAll('.role-need:checked')].map(el => el.value), ...words('.role-needs-other')])];
    const heavy = Boolean(row.querySelector('.role-heavy')?.checked);
    const slots = heavy ? { heavy: Number(row.dataset.heavySlots) || 1 } : {};
    for (const w of words('.role-slots')) {
      const [key, count] = w.split(/[:：=]/);
      if (key) slots[key.toLowerCase()] = Math.max(1, Number(count) || 1);
    }
    const does = row.querySelector('.role-does')?.value.trim() ?? '';
    const doesNot = row.querySelector('.role-doesnot')?.value.trim() ?? '';
    const allowedScope = row.querySelector('.role-scope')?.value.trim() ?? '';
    const promptExtra = row.querySelector('.role-prompt')?.value.trim() ?? '';
    return {
      id: row.querySelector('.role-id').value.trim(),
      cli: row.querySelector('.role-cli').value.trim(),
      onlyNamed: row.querySelector('.role-named').checked,
      heavy,
      // Sent even when empty, so that clearing a field really clears it.
      model, effort, aliases, fallbackClis, needs, slots, testCommand, does, doesNot, allowedScope, promptExtra,
    };
  });
}

// Unfinished tasks that name a role which this save would take away, and that no other computer has.
function orphanedBy(repo, roles) {
  const before = nodeProject(state.projectTargetNode, repo)?.roles ?? [];
  if (!before.length) return { tasks: [], gone: [] };
  const elsewhere = hasPeers() ? (state.fleet?.nodes ?? []).filter(n => (state.projectTargetNode === 'local' ? !n.isLocal : n.id !== state.projectTargetNode))
    .flatMap(n => (n.projects ?? []).find(p => p.repo === repo)?.roles ?? []) : [];
  const kept = [...roles, ...elsewhere];
  const tasks = state.tasks.filter(t => t.repo === repo && !['done', 'cancelled'].includes(t.status) && t.assignee &&
    FleetPlain.hasRole(t.assignee, before) && !FleetPlain.hasRole(t.assignee, kept));
  return { tasks, gone: before.filter(r => !roles.some(x => x.id === r.id)).map(r => r.id) };
}

function patchLocalProjectState(targetNode, savedProj) {
  if (!savedProj?.repo) return;
  const upsert = list => {
    const arr = Array.isArray(list) ? [...list] : [];
    const idx = arr.findIndex(p => p.repo === savedProj.repo);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...savedProj };
    else arr.push(savedProj);
    return arr;
  };
  if (targetNode === 'local' && state.localConfig) {
    state.localConfig = { ...state.localConfig, projects: upsert(state.localConfig.projects) };
  }
  if ((targetNode === state.activeNode || (targetNode === 'local' && state.activeNode === 'local')) && state.config) {
    state.config = { ...state.config, projects: upsert(state.config.projects) };
  }
  if (state.fleet?.nodes?.length) {
    const node = state.fleet.nodes.find(n => (targetNode === 'local' ? n.isLocal : n.id === targetNode));
    if (node) node.projects = upsert(node.projects);
  }
}

document.getElementById('pmSave').onclick = () => saveProject();
async function saveProject(replace = false) {
  showBoxError('pmError', '');
  const repo = document.getElementById('pmRepo').value.trim();
  const displayName = document.getElementById('pmDisplayName')?.value.trim() ?? '';
  const observeOnly = Boolean(document.getElementById('pmObserveOnly')?.checked);
  const branch = document.getElementById('pmBranch').value.trim() || 'dev';
  const roles = observeOnly ? [] : readRoleRows();
  const prepare = !state.editingRepo && document.getElementById('pmPrepare').checked;
  const mergePick = document.getElementById('pmMergeWrap').style.display === 'none' ? '' : document.getElementById('pmMergeBy').value;
  const mergeBy = mergePick !== state.mergeWas ? mergePick : '';
  const targetNode = state.projectTargetNode;
  const syncPeers = targetNode === 'local' && hasPeers() && Boolean(document.getElementById('pmSyncPeers')?.checked);
  const orphans = state.editingRepo && !replace ? orphanedBy(repo, roles) : { tasks: [] };
  if (orphans.tasks.length) {
    const list = orphans.tasks.map(t => `#${t.id}`).join('、');
    const anyway = await openAsk({
      title: `还有 ${orphans.tasks.length} 个任务派给它`,
      html: `<p>${esc(`${list} 点名要这次删掉或改名的岗位做，照样删的话就没人接了。`)}</p>`,
      okText: '照样删', cancelText: '先换人', danger: true,
    });
    if (!anyway) {
      document.getElementById('projectModal').close();
      openTask(repo, orphans.tasks[0].id, { not: orphans.gone.find(id => FleetPlain.hasRole(orphans.tasks[0].assignee, [{ id }])) });
      return;
    }
  }
  const btn = document.getElementById('pmSave');
  btn.disabled = true;
  btn.textContent = prepare ? '正在准备项目，约半分钟...' : '保存中...';
  try {
    const pmRevVal = document.getElementById('pmReviewMode')?.value ?? '';
    const pmMaxVal = document.getElementById('pmMaxRework')?.value.trim() ?? '';
    const extraPolicy = { ...nodeProject(targetNode, repo)?.reviewPolicy };
    delete extraPolicy.defaultMode;
    delete extraPolicy.maxRework;
    const reviewPolicy = (pmRevVal || pmMaxVal !== '' || Object.keys(extraPolicy).length)
      ? { ...extraPolicy, ...(pmRevVal ? { defaultMode: pmRevVal } : {}), ...(pmMaxVal !== '' ? { maxRework: Number(pmMaxVal) } : {}) }
      : null;
    if (prepare || mergeBy) {
      try {
        await postJson('/api/config/project/prepare', { repo, branch, ...(mergeBy ? { mergeBy } : {}), ...(replace ? { replace } : {}) });
      } catch (err) {
        if (err.code === 'files_differ' && !replace && await askReplace(err.message)) return saveProject(true);
        return showBoxError('pmError', err.message);
      }
    }
    const res = await fetch(apiUrl('/api/config/project', targetNode), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, displayName, branch, roles, reviewPolicy, setupCommand: document.getElementById('pmSetup').value.trim() }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) {
      showBoxError('pmError', res.data.error || '保存失败');
      return;
    }
    patchLocalProjectState(targetNode, res.data.project);
    document.getElementById('projectModal').close();
    render();
    if (syncPeers) {
      showToast(res.data.syncError ? `已保存，但是${res.data.syncError}；正在同步到其他电脑…` : '已保存，正在同步到其他电脑…', res.data.syncError ? 'warn' : 'ok');
      const savedRepo = res.data.project.repo;
      (async () => {
        try {
          const sr = await fetch('/api/peers/sync-projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ repo: savedRepo }),
          }).then(async r => ({ ok: r.ok, data: await r.json() }));
          if (sr.ok) {
            const okAll = sr.data.peersOk >= sr.data.peersTotal;
            showToast(`已同步到 ${sr.data.peersOk}/${sr.data.peersTotal} 台电脑`, okAll ? 'ok' : 'warn');
          } else {
            showToast(`同步到其他电脑失败：${sr.data.error || '未知错误'}`, 'warn');
          }
        } catch (se) {
          showToast(`同步到其他电脑失败：${se.message}`, 'warn');
        }
        refresh();
      })();
    } else {
      showToast(res.data.syncError ? `已保存，但是${res.data.syncError}` : '已保存', res.data.syncError ? 'warn' : 'ok');
      refresh();
    }
  } catch (err) {
    showBoxError('pmError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存';
  }
};

document.getElementById('pmDelete').onclick = () => removeProjectFlow(state.editingRepo, state.projectTargetNode);
document.getElementById('pmExport').onclick = () => downloadProjects(state.projectTargetNode, [state.editingRepo]).catch(err => showBoxError('pmError', err.message));
document.getElementById('pmMove').onclick = () => {
  document.getElementById('projectModal').close();
  openTransferModal('move', { repo: state.editingRepo, from: state.projectTargetNode });
};
