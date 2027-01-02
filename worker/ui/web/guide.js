// Soloyard · Interactive Setup Wizard & Testing Manual (guide.js)
(function () {
  'use strict';

  const THEME_KEY = 'af_theme';
  const MODE_KEY = 'af_guide_mode_v1';
  const SKIP_KEY = 'af_guide_skipped_v1';
  const SEEN_KEY = 'af_guide_seen_v1';

  // What this computer is for. The steps also depend on how the computers reach each other.
  const MODES = ['single', 'hub', 'worker'];
  const stepsFor = (mode, link) => ({
    single: ['env', 'github', 'clis', 'projects'],
    hub: ['env', 'github', ...(link === 'relay' ? ['relay'] : []), 'clis', 'projects', ...(link === 'none' ? [] : ['pair-hub'])],
    worker: ['env', 'github', ...(link === 'relay' ? ['relay', 'pair-worker', 'clis'] : link === 'lan' ? ['pair-worker', 'clis'] : ['clis', 'projects'])],
  })[mode];

  // Ready-made combinations of how computers hear about work (link) and who tests and merges it (merge).
  const SETUPS = [
    { id: 'solo', title: '只有一台电脑', cost: '免费', free: true, link: 'none', merge: 'computer', desc: '看进度、干活、测试合并都在这台。新任务马上开始做。', need: '' },
    { id: 'lan', title: '几台电脑，在同一个网络里', cost: '免费', free: true, link: 'lan', merge: 'computer', desc: '主电脑派任务，其他电脑几秒内收到；做完由主电脑测试并合并。', need: '连着同一个路由器，主电脑要开着' },
    { id: 'relay', title: '几台电脑，在不同地方', cost: '要一台云服务器', link: 'relay', merge: 'computer', desc: '云服务器只负责传加密的通知，几秒内收到；做完由主电脑测试并合并。', need: '一台自己的云服务器和一个网址，主电脑要开着' },
    { id: 'always', title: '主电脑不常开着', cost: '云服务器 + GitHub 额度', link: 'relay', merge: 'github', desc: '主电脑关着，其他电脑也能接着干，做完由 GitHub 测试并合并。', need: '一台自己的云服务器和一个网址；私有项目会用掉 GitHub 每月的免费额度' },
  ];
  const LINKS = {
    none: '不连，各台自己看（免费，约一分钟看一次）',
    lan: '同一个网络里直接连（免费，几秒内）',
    relay: '通过云服务器（要自己有一台，几秒内）',
  };

  const STEP_META = {
    mode: { short: '选择搭配', title: '你有几台电脑，想怎么搭？' },
    env: { short: '这台电脑', title: '给这台电脑起个名字' },
    github: { short: '登录 GitHub', title: '登录 GitHub' },
    relay: { short: '连接云服务器', title: '连上你的云服务器' },
    'pair-worker': { short: '交给主电脑', title: '让主电脑能管理这台' },
    'pair-hub': { short: '添加其他电脑', title: '添加干活的电脑' },
    clis: { short: '检查 AI 工具', title: '检查这台电脑上的 AI 工具' },
    projects: { short: '加入项目', title: '加入项目，安排岗位' },
    mcp: { short: '接上聊天的 AI', title: '接上你平时聊天的 AI' },
    done: { short: '完成', title: '设置完成' },
  };

  const CLIENT_LABELS = {
    agy: 'Antigravity (CLI)',
    'agy-ide': 'Antigravity IDE',
    cursor: 'Grok Build（原 Cursor）',
    copilot: 'GitHub Copilot',
    codex: 'Codex CLI',
  };

  const wiz = {
    scanned: false,
    scanning: false,
    initialJumped: false,
    detectedMode: 'single',
    mode: null,
    stepIdx: 0,
    healthz: null,
    status: null,
    config: null,
    doctor: null,
    github: null,
    overview: null,
    agentSetup: null,
    remoteAccess: null,
    signin: null,
    accounts: null,
    envStatus: null,
    envPollTimer: null,
    envPicks: new Set(),
    ghRepos: null,
    ghReposLoading: false,
    ghLoginFlow: null,
    ghPollTimer: null,
    switchGhOpen: false,
    smokeBusy: {},
    syncResult: null,
    lastActionMsg: null,
    lastActionKind: '',
    skippedSteps: {},
    envDraft: {},
    modePicked: false,
    setup: null, // picked and not saved yet: { id, link, merge }
    beforeNext: null,
    shownStep: null,
  };

  try {
    const saved = localStorage.getItem(MODE_KEY);
    if (MODES.includes(saved)) wiz.mode = saved;
  } catch { /* ignore */ }
  try {
    wiz.skippedSteps = JSON.parse(localStorage.getItem(SKIP_KEY) || '{}') || {};
  } catch { wiz.skippedSteps = {}; }

  function saveSkipped() {
    try { localStorage.setItem(SKIP_KEY, JSON.stringify(wiz.skippedSteps)); } catch { /* ignore */ }
  }
  function markGuideSeen() {
    try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* ignore */ }
  }

  // --- Reusable hover `?` tooltip ---
  function helpTip(text) {
    return `<span class="help-tip" tabindex="0" role="button" aria-label="查看通俗说明" data-help="${esc(text)}">?</span>`;
  }
  let activeTipTarget = null;
  function getTipFloat() {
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
  function hideTip() {
    activeTipTarget = null;
    document.querySelectorAll('.help-float').forEach(el => { el.style.display = 'none'; });
  }
  function showTip(target) {
    const msg = target?.getAttribute?.('data-help');
    if (!msg) return;
    activeTipTarget = target;
    const tip = getTipFloat();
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
    if (t) showTip(t);
  });
  document.addEventListener('mouseout', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t && activeTipTarget === t) hideTip();
  });
  document.addEventListener('focusin', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t) showTip(t);
  });
  document.addEventListener('focusout', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t && activeTipTarget === t) hideTip();
  });
  document.addEventListener('click', e => {
    const t = e.target?.closest?.('.help-tip');
    if (t) {
      e.preventDefault();
      e.stopPropagation();
      if (activeTipTarget === t) hideTip();
      else showTip(t);
    } else if (activeTipTarget) {
      hideTip();
    }
  });

  // --- Shared helpers ---
  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function toast(msg, kind = '') {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.style.display = 'none'; }, 2600);
  }

  function copyText(raw, btn) {
    const text = window.FleetI18n?.forCopy?.(String(raw ?? '')) ?? raw;
    const done = () => {
      toast('已复制到剪贴板', 'ok');
      if (btn) {
        const old = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = old; }, 1200);
      }
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, cb) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); cb(); } catch { toast('复制失败，请手动复制', 'warn'); }
    ta.remove();
  }

  async function fetchTimed(url, opts = {}, timeoutMs = 20_000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await fetch(url, { ...opts, signal: opts.signal || ac.signal });
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error('请求超时，请点重试');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function apiGet(url) {
    try {
      const r = await fetchTimed(url, { cache: 'no-store' }, 20_000);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return { __err: data.error || `HTTP ${r.status}`, __status: r.status };
      return data;
    } catch (err) {
      return { __err: err?.message || '无法连接', __status: 0 };
    }
  }

  async function apiPost(url, body = {}) {
    const isLong = /\/(upgrade|smoke|refresh|install|self-check)/.test(String(url));
    const r = await fetchTimed(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, isLong ? 120_000 : 45_000);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { code: data.code });
    return data;
  }

  async function apiDelete(url) {
    const r = await fetchTimed(url, { method: 'DELETE' }, 30_000);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  function stopGhPoll() {
    if (wiz.ghPollTimer) {
      clearInterval(wiz.ghPollTimer);
      wiz.ghPollTimer = null;
    }
  }

  function setStepMsg(msg, kind = '') {
    wiz.lastActionMsg = msg || null;
    wiz.lastActionKind = kind;
  }

  // --- Theme toggle ---
  let themeMode = 'auto';
  try { themeMode = localStorage.getItem(THEME_KEY) || 'auto'; } catch { /* ignore */ }
  function applyTheme(mode) {
    themeMode = mode;
    try { localStorage.setItem(THEME_KEY, mode); } catch { /* ignore */ }
    if (mode === 'dark' || mode === 'light') document.documentElement.dataset.theme = mode;
    else document.documentElement.removeAttribute('data-theme');
    const btn = document.getElementById('btnTheme');
    if (btn) btn.textContent = mode === 'dark' ? '主题：夜间' : mode === 'light' ? '主题：浅色' : '主题：自动';
  }
  applyTheme(themeMode);
  const btnTheme = document.getElementById('btnTheme');
  if (btnTheme) {
    btnTheme.onclick = () => {
      const order = ['auto', 'dark', 'light'];
      applyTheme(order[(order.indexOf(themeMode) + 1) % order.length]);
    };
  }

  // --- Mode auto-detection & step status ---
  function detectRecommendedMode() {
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : null;
    const eff = cfg?.effectiveNodeRole;
    if (eff === 'standalone') return 'single';
    if (eff === 'hub') return 'hub';
    if (eff === 'worker') return 'worker';
    const st = wiz.status && !wiz.status.__err ? wiz.status : null;
    const ra = wiz.remoteAccess && !wiz.remoteAccess.__err ? wiz.remoteAccess : null;
    const peers = Array.isArray(cfg?.peers) ? cfg.peers : [];
    const projects = Array.isArray(cfg?.projects) ? cfg.projects : [];
    const caps = Array.isArray(st?.capabilities) ? st.capabilities : [];
    if (peers.length > 0) return 'hub';
    const isRelay = st?.triggerMode === 'bell-sse' || cfg?.trigger?.mode === 'bell-sse';
    if (isRelay && (projects.some(p => (p.roles?.length ?? 0) > 0) || caps.includes('gpu') || Boolean(ra?.relayCode))) {
      return 'worker';
    }
    if (isRelay && projects.length === 0) return 'hub';
    return 'single';
  }

  function currentSteps() {
    return ['mode', ...stepsFor(wiz.mode || wiz.detectedMode || 'single', currentSetup().link), 'done'];
  }

  // What is picked right now, otherwise what was saved, otherwise what this computer already does.
  // No project at all, or one that has to do with GitHub.
  function needsGithub() {
    const projects = wiz.config?.projects ?? [];
    return !projects.length || projects.some(p => !p.store || p.merging?.by === 'github');
  }

  // Who tests and merges the projects there are, which need not be the main computer.
  function mergingNow() {
    const who = (wiz.config?.projects ?? []).map(p => p.merging && (p.merging.by === 'github' ? 'GitHub' : p.merging.computer)).filter(Boolean);
    return [...new Set(who)].join('、');
  }

  function currentSetup() {
    if (wiz.setup) return wiz.setup;
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : {};
    const peers = Array.isArray(cfg.peers) ? cfg.peers : [];
    const link = cfg.setup?.link ?? (cfg.trigger?.mode === 'bell-sse' ? 'relay' : wiz.remoteAccess?.lanEnabled || peers.length ? 'lan' : 'none');
    const merge = cfg.setup?.merge ?? 'computer';
    const alone = (wiz.mode || wiz.detectedMode || 'single') === 'single';
    const known = SETUPS.find(x => x.link === link && x.merge === merge && (x.id === 'solo') === alone);
    return { id: known?.id ?? 'custom', link, merge };
  }

  function goToStep(idx) {
    stopGhPoll();
    wiz.stepIdx = Math.max(0, Math.min(currentSteps().length - 1, idx));
    wiz.lastActionMsg = null;
    renderWizard();
  }

  function pickDefaultCli() {
    const clis = (wiz.doctor?.clis ?? []).filter(c => c.installed && !c.disabled);
    const ready = clis.find(c => c.lastSmoke?.kind === 'ready_code' || c.status === 'ready');
    return (ready || clis[0])?.name || 'codex';
  }

  function computeRawStepStatus(stepId) {
    if (stepId === 'mode' || stepId === 'done') return { status: 'idle', badge: '', summary: '' };
    const hz = wiz.healthz && !wiz.healthz.__err ? wiz.healthz : null;
    const st = wiz.status && !wiz.status.__err ? wiz.status : null;
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : null;
    const dc = wiz.doctor && !wiz.doctor.__err ? wiz.doctor : null;
    const gh = wiz.github && !wiz.github.__err ? wiz.github : null;
    const ov = wiz.overview && !wiz.overview.__err ? wiz.overview : null;
    const ra = wiz.remoteAccess && !wiz.remoteAccess.__err ? wiz.remoteAccess : null;
    const ag = wiz.agentSetup && !wiz.agentSetup.__err ? wiz.agentSetup : null;

    if (stepId === 'env') {
      if (!hz) return { status: 'todo', badge: '异常', summary: '本地服务未响应' };
      const sb = dc?.environment?.sandbox;
      const isIso = Boolean(sb?.osIsolated || sb === 'bwrap');
      const autoOn = Boolean(cfg?.autoStart?.enabled);
      if (isIso && autoOn) return { status: 'ok', badge: '已就绪', summary: `${hz.pc || 'local'} · 隔离运行 · 开机自动启动` };
      if (!autoOn && cfg?.autoStart?.supported) return { status: 'warn', badge: '建议开启自启', summary: `${hz.pc || 'local'} · 运行正常` };
      return { status: 'ok', badge: '已就绪', summary: `${hz.pc || 'local'} · ${isIso ? '隔离运行' : '没有隔离'}` };
    }

    if (stepId === 'github') {
      if (!gh) return { status: 'todo', badge: '待检', summary: '未能读取登录状态' };
      if (gh.loggedIn) return { status: 'ok', badge: '已登录', summary: `@${gh.username || 'ok'}` };
      return { status: 'idle', badge: '可不登', summary: '项目放在 GitHub 上才要登录' };
    }

    if (stepId === 'relay') {
      const mode = st?.triggerMode || cfg?.trigger?.mode || 'direct';
      const connected = st?.triggerState === 'RELAY_CONNECTED';
      if (connected) return { status: 'ok', badge: '已连接', summary: '能收到新任务的通知' };
      if (mode === 'bell-sse') return { status: 'warn', badge: st?.triggerState || '连接中', summary: '已配置，等待上线' };
      return { status: 'todo', badge: '待接入', summary: '当前为直连轮询模式' };
    }

    if (stepId === 'pair-worker') {
      if (wiz.remoteAccess?.__status === 403) return { status: 'idle', badge: '需本机', summary: '请在本机浏览器打开' };
      if (ra?.relayCode) return { status: 'ok', badge: '可配对', summary: '配对码已生成' };
      if (ra?.lanEnabled && ra?.pairingCodes?.length) return { status: 'ok', badge: '可配对', summary: '配对码已生成' };
      if (currentSetup().link === 'lan') return { status: 'todo', badge: '待生成', summary: '一键生成配对码' };
      if (ra?.relayConnected) return { status: 'todo', badge: '待生成', summary: '一键生成配对码' };
      return { status: 'todo', badge: '先连云服务器', summary: '先做“连接云服务器”那一步' };
    }

    if (stepId === 'pair-hub') {
      if (wiz.remoteAccess?.__status === 403) return { status: 'idle', badge: '需本机', summary: '请在本机浏览器打开' };
      const peers = (ov?.nodes ?? []).filter(n => !n.isLocal);
      const online = peers.filter(n => n.online);
      if (peers.length === 0) return { status: 'todo', badge: '待配对', summary: '还没有连接别的电脑' };
      if (online.length === peers.length) return { status: 'ok', badge: `${online.length}/${peers.length} 在线`, summary: '都在线' };
      return { status: 'warn', badge: `${online.length}/${peers.length} 在线`, summary: '有电脑离线' };
    }

    if (stepId === 'clis') {
      const installed = (dc?.clis ?? []).filter(c => c.installed && !c.disabled);
      const ready = installed.filter(c => c.lastSmoke?.kind === 'ready_code' || c.status === 'ready');
      if (installed.length === 0) return { status: 'todo', badge: '未检测到', summary: '至少要装一个 AI 工具' };
      if (ready.length > 0) return { status: 'ok', badge: `${ready.length}/${installed.length} 可用`, summary: `${ready[0].displayName || ready[0].name} 已就绪` };
      return { status: 'warn', badge: `${installed.length} 个还没测过`, summary: '建议点「测试能不能用」验证' };
    }

    if (stepId === 'projects') {
      const projects = cfg?.projects ?? [];
      if (projects.length === 0) return { status: 'todo', badge: '待接入', summary: '还未加入项目仓库' };
      const withRoles = projects.filter(p => (p.roles?.length ?? 0) > 0);
      if (wiz.mode === 'hub') return { status: 'ok', badge: `${projects.length} 个项目`, summary: withRoles.length ? `其中 ${withRoles.length} 个由这台电脑干活` : '纯看板模式' };
      if (withRoles.length === 0) return { status: 'warn', badge: `${projects.length} 个待分岗`, summary: '还没选团队，没有 AI 来做' };
      return { status: 'ok', badge: `${projects.length} 个项目`, summary: `${withRoles.length} 个已配岗位` };
    }

    if (stepId === 'mcp') {
      if (wiz.agentSetup?.__status === 403) return { status: 'idle', badge: '需本机', summary: '请在本机浏览器配置' };
      const clients = (ag?.clients ?? []).filter(c => c.detected);
      const configured = clients.filter(c => c.mcpConfigured || (c.hasSkill && !c.hasMcp && c.skillInstalled));
      if (clients.length === 0) return { status: 'idle', badge: '未检测到', summary: '可复制 JSON 手动接入' };
      if (configured.length === clients.length) return { status: 'ok', badge: `${configured.length}/${clients.length} 已接`, summary: '已接入总经理客户端' };
      return { status: 'todo', badge: `${configured.length}/${clients.length} 已接`, summary: '可以自动接入' };
    }

    return { status: 'idle', badge: '待检', summary: '' };
  }

  function computeStepStatus(stepId) {
    const raw = computeRawStepStatus(stepId);
    if (raw.status === 'ok') {
      if (wiz.skippedSteps[stepId]) {
        delete wiz.skippedSteps[stepId];
        saveSkipped();
      }
      return raw;
    }
    if (wiz.skippedSteps[stepId]) {
      return { status: 'skipped', badge: '稍后再补', summary: '先跳过了，随时可以回来补' };
    }
    return raw;
  }

  function stepBadgeClass(status) {
    if (status === 'ok') return 'ok';
    if (status === 'warn') return 'warn';
    if (status === 'todo') return 'idle';
    return 'idle';
  }

  function formatCliInfo(c) {
    if (c.disabled) return { cls: 'idle', label: '已停用' };
    if (!c.installed) return { cls: 'idle', label: '未安装' };
    const s = c.lastSmoke;
    if (s?.kind === 'ready_code') return { cls: 'ok', label: '可写代码' };
    if (s?.kind === 'chat_only') return { cls: 'warn', label: '仅对话' };
    if (s?.kind === 'quota_exceeded') return { cls: 'warn', label: '额度受限' };
    if (s?.kind === 'need_login') return { cls: 'bad', label: '未登录' };
    if (s) return { cls: 'bad', label: s.label || '异常' };
    if (c.status === 'need_login') return { cls: 'bad', label: '待登录' };
    if (c.status === 'need_key') return { cls: 'warn', label: '缺 Key' };
    if (c.status === 'ready') return { cls: 'ok', label: '就绪' };
    if (c.status === 'ready (lazy)' && c.localAuth?.detected) return { cls: 'ok', label: '本机已登录' };
    return { cls: 'warn', label: '待实测' };
  }

  // --- Unified Auto-Scan ---
  async function scanEnvironment({ silent = false } = {}) {
    if (wiz.scanning) return;
    wiz.scanning = true;
    const btnHdr = document.getElementById('btnRunCheck');
    btnHdr.disabled = true;

    const [hz, st, cfg, dc, gh, ov, ag, ra, si, ac, envSt] = await Promise.all([
      apiGet('/healthz'),
      apiGet('/api/status'),
      apiGet('/api/config'),
      apiGet('/api/doctor'),
      apiGet('/api/github/status'),
      apiGet('/api/fleet/overview'),
      apiGet('/api/agent-setup'),
      apiGet('/api/remote-access'),
      apiGet('/api/signin/status'),
      apiGet('/api/accounts'),
      apiGet('/api/environment'),
    ]);

    wiz.healthz = hz;
    wiz.status = st;
    // While it restarts nothing answers; the steps must not jump about because of that.
    if (!(cfg?.__err && cfg.__status === 0 && wiz.config)) wiz.config = cfg;
    wiz.doctor = dc;
    wiz.github = gh;
    wiz.overview = ov;
    wiz.agentSetup = ag;
    wiz.remoteAccess = ra;
    wiz.signin = si;
    wiz.accounts = ac;
    wiz.envStatus = envSt && !envSt.__err ? envSt : null;
    wiz.scanned = true;
    wiz.detectedMode = detectRecommendedMode();
    const hasAuthoritativeRole = Boolean(cfg && !cfg.__err && cfg.effectiveNodeRole && ['standalone', 'hub', 'worker'].includes(cfg.effectiveNodeRole));
    if (hasAuthoritativeRole && !wiz.modePicked) {
      wiz.mode = wiz.detectedMode;
      try { localStorage.setItem(MODE_KEY, wiz.mode); } catch { /* ignore */ }
    } else if (!wiz.mode) {
      wiz.mode = wiz.detectedMode;
    }

    const steps = currentSteps();
    if (!wiz.initialJumped) {
      // New installs start at page one; a machine that is already set up opens on the overview.
      const fresh = (cfg?.projects?.length ?? 0) === 0 && (cfg?.peers?.length ?? 0) === 0;
      // The console links straight to one step, e.g. /guide#github.
      const linked = steps.indexOf(location.hash.slice(1));
      if (linked >= 0) wiz.stepIdx = linked;
      else if (wiz.stepIdx === 0 && !fresh) wiz.stepIdx = steps.length - 1;
      wiz.initialJumped = true;
    } else if (wiz.stepIdx >= steps.length) {
      wiz.stepIdx = Math.max(0, steps.length - 1);
    }

    wiz.scanning = false;
    btnHdr.disabled = false;

    renderWizard();
    if (!silent) toast('已完成环境自动检测', 'ok');
  }

  // --- Wizard Rendering ---
  function renderWizard() {
    const stepper = document.getElementById('wizStepper');
    const panel = document.getElementById('wizPanel');
    const steps = currentSteps();
    const activeMode = wiz.mode || wiz.detectedMode || 'single';
    const statuses = steps.map(id => ({ id, ...computeStepStatus(id) }));
    const cur = statuses[wiz.stepIdx];
    const last = steps.length - 1;

    stepper.innerHTML = statuses.map((s, idx) => {
      const active = idx === wiz.stepIdx;
      return `<li><button type="button" class="wiz-step-pill${active ? ' active' : ''} st-${esc(s.status)}" data-wiz-step="${idx}"${active ? ' aria-current="step"' : ''}>` +
        `<span class="wiz-step-num">${s.status === 'ok' ? '✓' : idx + 1}</span><span>${esc(STEP_META[s.id].short)}</span></button></li>`;
    }).join('');
    stepper.querySelectorAll('[data-wiz-step]').forEach(btn => {
      btn.onclick = () => goToStep(Number(btn.dataset.wizStep));
    });
    document.getElementById('wizProgLabel').textContent = `第 ${wiz.stepIdx + 1} 步，共 ${steps.length} 步`;
    document.getElementById('wizProgFill').style.width = `${Math.round(((wiz.stepIdx + 1) / steps.length) * 100)}%`;

    wiz.beforeNext = null;
    renderStepPanel(panel, cur.id, cur, activeMode);

    const navPrev = document.getElementById('btnWizPrev');
    const navNext = document.getElementById('btnWizNext');
    const navSkip = document.getElementById('btnWizSkip');
    navPrev.style.visibility = wiz.stepIdx > 0 ? '' : 'hidden';
    navPrev.onclick = () => goToStep(wiz.stepIdx - 1);
    // An unfinished step cannot be passed by accident, but it can always be skipped.
    const unfinished = wiz.scanned && (cur.status === 'todo' || cur.status === 'skipped');
    navSkip.style.display = unfinished ? '' : 'none';
    navSkip.onclick = () => {
      wiz.skippedSteps[cur.id] = true;
      saveSkipped();
      goToStep(wiz.stepIdx + 1);
    };
    navNext.textContent = wiz.stepIdx === last ? '打开控制台' : '下一步';
    navNext.disabled = !wiz.scanned || unfinished;
    navNext.onclick = async () => {
      if (wiz.stepIdx === last) {
        markGuideSeen();
        location.href = '/?board=1';
        return;
      }
      const from = wiz.stepIdx;
      if (wiz.beforeNext) {
        navNext.disabled = true;
        const ok = await wiz.beforeNext();
        if (!ok) return renderWizard();
      }
      goToStep(from + 1);
    };

    if (wiz.shownStep !== null && wiz.shownStep !== cur.id) {
      window.scrollTo(0, 0);
      panel.focus({ preventScroll: true });
    }
    wiz.shownStep = cur.id;
  }

  function renderModeStep(panel, head, activeMode) {
    const cur = currentSetup();
    const custom = cur.id === 'custom';
    const many = cur.id !== 'solo' && !(custom && activeMode === 'single');
    const onRelay = wiz.config?.trigger?.mode === 'bell-sse' && cur.link !== 'relay';
    const card = (attr, id, on, title, desc, badge = '', need = '') =>
      `<button type="button" class="wiz-mode-card${on ? ' active' : ''}" data-${attr}="${esc(id)}" aria-pressed="${on}">` +
      `<div class="wiz-mode-head"><b>${esc(title)}</b>${badge}</div><div class="wiz-mode-desc">${esc(desc)}</div>${need ? `<div class="wiz-mode-desc">要准备：${esc(need)}</div>` : ''}</button>`;
    const options = (all, value) => Object.entries(all).map(([k, v]) => `<option value="${k}"${k === value ? ' selected' : ''}>${esc(v)}</option>`).join('');
    panel.innerHTML = `${head}
      <p class="guide-sub">选最像你的一种，后面的步骤会跟着变。以后随时能换，项目和任务都不会丢。</p>
      <div class="wiz-modes two">${SETUPS.map(x => card('setup', x.id, x.id === cur.id, x.title, x.desc, `<span class="badge ${x.free ? 'ok' : 'idle'}">${esc(x.cost)}</span>`, x.need)).join('')}</div>
      <details class="wiz-details" id="wizCustom" ${custom ? 'open' : ''}><summary>自己搭配</summary>
        <div class="wiz-form-row" style="margin-top:8px;">
          <label><span>怎么知道有新任务</span><select id="wizLink">${options(LINKS, cur.link)}</select></label>
          <label><span>做完的活由谁测试并合并</span><select id="wizMerge">${options({ computer: '主电脑（免费，要开着）', github: 'GitHub（会用掉免费额度）' }, cur.merge)}</select></label>
        </div>
      </details>
      ${mergingNow() ? `<p class="guide-sub">现在的项目实际由它测试合并：<b>${esc(mergingNow())}</b></p>` : ''}
      ${many ? `<h3 style="margin:14px 0 8px;">现在这台电脑是</h3>
      <div class="wiz-modes two">${card('wiz-mode', 'hub', activeMode === 'hub', '主电脑', '在这里派任务、看所有电脑的进度，也可以自己干活。')}${card('wiz-mode', 'worker', activeMode === 'worker', '干活的电脑', '由主电脑派任务，这台上的 AI 自动接活。')}</div>` : ''}
      ${onRelay ? '<div class="wiz-banner warn">保存后会断开当前云服务器通知，改为本地定时或局域网直连。</div>' : ''}`;
    const pick = (setup, mode) => {
      wiz.setup = setup;
      wiz.mode = mode;
      wiz.modePicked = true; // keep the choice until 下一步 saves it
      renderWizard();
    };
    const roleFor = id => (id === 'solo' ? 'single' : activeMode === 'single' ? 'hub' : activeMode);
    panel.querySelectorAll('[data-setup]').forEach(btn => {
      btn.onclick = () => { const x = SETUPS.find(y => y.id === btn.dataset.setup); pick({ id: x.id, link: x.link, merge: x.merge }, roleFor(x.id)); };
    });
    panel.querySelectorAll('[data-wiz-mode]').forEach(btn => { btn.onclick = () => pick(cur, btn.dataset.wizMode); });
    for (const id of ['wizLink', 'wizMerge']) {
      document.getElementById(id).onchange = () => {
        const link = document.getElementById('wizLink').value;
        pick({ id: 'custom', link, merge: document.getElementById('wizMerge').value }, link === 'none' ? activeMode : roleFor('custom'));
      };
    }
    wiz.beforeNext = async () => {
      const chosen = wiz.mode || activeMode;
      try { localStorage.setItem(MODE_KEY, chosen); } catch { /* ignore */ }
      if ((chosen === wiz.detectedMode && !wiz.setup) || wiz.remoteAccess?.__status === 403) {
        wiz.modePicked = false;
        return true;
      }
      try {
        const res = await apiPost('/api/config/relay', { nodeRole: chosen === 'single' ? 'standalone' : chosen, setup: { link: cur.link, merge: cur.merge } });
        if (res?.config) wiz.config = res.config;
        wiz.detectedMode = detectRecommendedMode();
        Object.assign(wiz, { modePicked: false, setup: null, pickMerge: '' });
        return true;
      } catch (err) {
        setStepMsg(`保存失败：${err.message}`, 'bad');
        return false;
      }
    };
  }

  function renderDoneStep(panel, head) {
    const rows = currentSteps().slice(1, -1).map((id, i) => ({ id, idx: i + 1, ...computeStepStatus(id) }));
    const left = rows.filter(r => r.status === 'todo' || r.status === 'skipped');
    const check = rows.filter(r => r.status === 'warn');
    const activeMode = wiz.mode || wiz.detectedMode || 'single';
    panel.innerHTML = `${head}
      <p class="guide-sub">${left.length ? `还有 ${left.length} 步没做，不急的话可以以后再补。` : check.length ? `能用了。还有 ${check.length} 处最好看一下：${check.map(r => esc(STEP_META[r.id].short)).join('、')}` : '都弄好了，可以进控制台派第一个任务了。'}</p>
      ${rows.map(r => `<div class="wiz-done-row"><div>${esc(STEP_META[r.id].short)}<small>${esc(r.summary)}</small></div>` +
        `<button type="button" class="sm" data-goto="${r.idx}">${left.includes(r) ? '去完成' : check.includes(r) ? '去看看' : '修改'}</button></div>`).join('')}
      <div class="sub-box" style="margin-top:14px;">
        <h3>按需补充（可在控制台「设置中心」随时配置）</h3>
        <div class="wiz-btn-row">
          <a href="/?board=1" id="btnDoneBoard" style="text-decoration:none;"><button type="button" class="primary">进入控制台</button></a>
          ${activeMode === 'hub' ? `<button type="button" class="sm" id="btnDoneMode">换一种搭配</button>` : ''}
          <button type="button" class="sm" id="btnDoneMcp">接入外部 AI (MCP)</button>
        </div>
      </div>`;
    panel.querySelectorAll('[data-goto]').forEach(b => { b.onclick = () => goToStep(Number(b.dataset.goto)); });
    document.getElementById('btnDoneBoard')?.addEventListener('click', markGuideSeen);
    document.getElementById('btnDoneMode')?.addEventListener('click', () => goToStep(0));
    document.getElementById('btnDoneMcp')?.addEventListener('click', () => renderMcpStep(panel, head));
  }

  function stepMsgBanner() {
    if (!wiz.lastActionMsg) return '';
    const cls = wiz.lastActionKind === 'bad' ? 'bad' : wiz.lastActionKind === 'warn' ? 'warn' : 'ok';
    return `<div class="wiz-banner ${cls}">${esc(wiz.lastActionMsg)}${cls === 'ok' || wiz.replaceAsk ? '' : FleetHelp.buttons({ error: wiz.lastActionMsg })}</div>`;
  }

  function renderStepPanel(panel, stepId, stInfo, activeMode) {
    const meta = STEP_META[stepId];
    const head = `<div class="wiz-panel-head"><h2>${esc(stepId === 'done' && currentSteps().some(id => ['todo', 'skipped'].includes(computeStepStatus(id).status)) ? '基本设置好了' : meta.title)}</h2>${stInfo.badge && stInfo.status !== 'skipped' ? `<span class="badge ${stepBadgeClass(stInfo.status)}">${esc(stInfo.badge)}</span>` : ''}</div>${stepMsgBanner()}`;

    if (!wiz.scanned) {
      panel.innerHTML = `${head}<p class="guide-sub">正在检测这台电脑，请稍等...</p>`;
      return;
    }

    if (stepId === 'mode') return renderModeStep(panel, head, activeMode);
    if (stepId === 'done') return renderDoneStep(panel, head);
    if (stepId === 'env') return renderEnvStep(panel, head);
    if (stepId === 'github') return renderGithubStep(panel, head);
    if (stepId === 'relay') return renderRelayStep(panel, head);
    if (stepId === 'pair-worker') return renderPairWorkerStep(panel, head);
    if (stepId === 'pair-hub') return renderPairHubStep(panel, head);
    if (stepId === 'clis') return renderClisStep(panel, head);
    if (stepId === 'projects') return renderProjectsStep(panel, head, activeMode);
    if (stepId === 'mcp') return renderMcpStep(panel, head);
  }

  function renderEnvStep(panel, head) {
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : {};
    const dc = wiz.doctor && !wiz.doctor.__err ? wiz.doctor : {};
    const env = dc.environment ?? {};
    const sb = env.sandbox;
    const isIso = Boolean(sb?.osIsolated || sb === 'bwrap');
    const auto = cfg.autoStart ?? {};
    const caps = Array.isArray(cfg.capabilities) ? cfg.capabilities : (Array.isArray(wiz.status?.capabilities) ? wiz.status.capabilities : []);
    const pcVal = cfg.pc || wiz.healthz?.pc || 'local';
    const slotsVal = Number(cfg.slots?.total ?? 2);

    const draft = wiz.envDraft;
    const wantAuto = draft.auto ?? Boolean(auto.enabled || (cfg.projects?.length ?? 0) === 0);
    panel.innerHTML = `${head}
      <label class="wiz-field">电脑名字
        <input type="text" id="wizEnvPc" value="${esc(draft.pc ?? pcVal)}" placeholder="例如 laptop" />
        <small>用小写英文、数字和短横线，派任务时用它认这台电脑。</small></label>
      <label class="wiz-field">最多同时做几个任务
        <input type="number" id="wizEnvSlots" min="1" max="16" value="${esc(draft.slots ?? slotsVal)}" />
        <small>内存 16GB 以内填 1 到 2。</small></label>
      ${auto.supported ? `<label class="wiz-choice"><input type="checkbox" id="wizEnvAuto" ${wantAuto ? 'checked' : ''} /><span>开机后自动在后台运行</span></label>` : ''}
      ${(() => {
        const items = wiz.envStatus?.base?.items ?? [];
        if (!items.length) return '';
        const busy = Boolean(wiz.envStatus?.installing);
        const busyIds = new Set(wiz.envStatus?.installingIds ?? []);
        const missingAuto = items.filter(i => !i.ok && i.auto);
        const failed = wiz.envStatus?.installFailed ?? [];
        const rows = items.map(i => {
          if (i.ok) {
            return `<div class="wiz-cli-row"><div><b>${esc(i.label)}</b> <span class="badge ok">已安装</span> <span class="meta">${esc(i.why)}</span></div></div>`;
          }
          if (i.auto) {
            const active = busy && (!busyIds.size || busyIds.has(i.id));
            const checked = wiz.envPicks.has(i.id) || active;
            return `<div class="wiz-cli-row">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin:0;">
                <input type="checkbox" data-env-tool="${esc(i.id)}" ${checked ? 'checked' : ''} ${busy ? 'disabled' : ''} style="width:auto;" />
                <span><b>${esc(i.label)}</b> <span class="meta">${esc(i.why)} · 约 ${esc(i.sizeMb || 5)}MB</span></span>
              </label>
              <button type="button" class="sm" data-env-install-one="${esc(i.id)}" ${busy ? 'disabled' : ''}>${active ? '正在下载...' : '安装'}</button>
            </div>`;
          }
          return `<div class="wiz-cli-row"><div><b>${esc(i.label)}</b> <span class="badge idle">需手动</span> <span class="meta">${esc(i.why)}</span>${i.command ? ` <code>${esc(i.command)}</code>` : ''}</div>${i.command ? `<button type="button" class="sm" data-copy-env-cmd="${esc(i.command)}">复制</button>` : ''}</div>`;
        }).join('');
        const failHtml = failed.length ? `<div class="wiz-banner bad" style="margin-top:8px;">${failed.map(f => `${esc(f.label)}：${esc(f.error)}`).join('；')}</div>` : '';
        return `<div class="sub-box" style="margin-top:12px;">
          <h3 style="margin-top:0;">可选基础工具（按需点击安装）</h3>
          <p class="hint" style="margin:0 0 8px;">不装也能先用，随时可在设置中心或这里补装。</p>
          ${rows}
          ${failHtml}
          ${missingAuto.length ? `<div class="wiz-btn-row"><button type="button" class="sm primary" id="btnWizEnvInstallSel" ${busy ? 'disabled' : ''}>${busy ? '正在下载安装...' : '安装勾选的工具'}</button></div>` : ''}
        </div>`;
      })()}
      <details class="wiz-details" style="margin-top:12px;"><summary>这台电脑的检测结果</summary>
        <div class="wiz-kv-grid" style="margin-top:10px;">
          <div class="wiz-kv"><span>系统</span><b>${esc(env.os || env.platform || '未知')}</b></div>
          <div class="wiz-kv"><span>可用硬盘</span><b>${esc(env.freeDiskGb ?? '?')} GB</b></div>
          <div class="wiz-kv"><span>文件隔离${helpTip('Linux 上会把 AI 关在单独的空间里，碰不到你的密钥和密码。Windows 和 Mac 没有这层隔离。')}</span><b>${isIso ? '有' : '没有'}</b></div>
          <div class="wiz-kv"><span>能力</span><b>${esc(caps.join(', ') || 'code')}</b></div>
          <div class="wiz-kv"><span>程序版本</span><b>${esc(cfg.version?.sha || '未知')}</b></div>
        </div>
        ${cfg.canRestart === false ? '' : '<button type="button" class="sm" id="btnWizRestart">重启程序</button>'}
      </details>`;

    const pcEl = document.getElementById('wizEnvPc');
    const slotsEl = document.getElementById('wizEnvSlots');
    const autoEl = document.getElementById('wizEnvAuto');
    const pollEnv = () => {
      if (wiz.envPollTimer) clearTimeout(wiz.envPollTimer);
      if (!wiz.envStatus?.installing) return;
      wiz.envPollTimer = setTimeout(async () => {
        const next = await apiGet('/api/environment');
        if (next && !next.__err) {
          wiz.envStatus = next;
          if (!next.installing) {
            wiz.envPicks.clear();
            await scanEnvironment({ silent: true });
          } else {
            renderWizard();
          }
        }
      }, 2500);
    };
    const triggerEnvInstall = async ids => {
      try {
        const out = await apiPost('/api/environment/install', ids?.length ? { ids } : {});
        wiz.envStatus = out;
        setStepMsg('正在后台下载安装所选工具...', 'ok');
        renderWizard();
        pollEnv();
      } catch (err) {
        setStepMsg(`安装失败：${err.message}`, 'bad');
        renderWizard();
      }
    };
    panel.querySelectorAll('[data-env-tool]').forEach(el => {
      el.onchange = () => {
        if (el.checked) wiz.envPicks.add(el.dataset.envTool);
        else wiz.envPicks.delete(el.dataset.envTool);
      };
    });
    panel.querySelectorAll('[data-env-install-one]').forEach(btn => {
      btn.onclick = () => triggerEnvInstall([btn.dataset.envInstallOne]);
    });
    panel.querySelectorAll('[data-copy-env-cmd]').forEach(btn => {
      btn.onclick = () => copyText(btn.dataset.copyEnvCmd, btn);
    });
    document.getElementById('btnWizEnvInstallSel')?.addEventListener('click', () => {
      const picked = [...wiz.envPicks];
      if (!picked.length) return setStepMsg('请先勾选要安装的工具', 'warn');
      triggerEnvInstall(picked);
    });
    pollEnv();
    // Background scans redraw the page, so unsaved input is kept here until 下一步 saves it.
    [pcEl, slotsEl, autoEl].forEach(el => el?.addEventListener('input', () => {
      wiz.envDraft = { pc: pcEl.value, slots: slotsEl.value, ...(autoEl ? { auto: autoEl.checked } : {}) };
    }));
    wiz.beforeNext = async () => {
      const pc = pcEl.value.trim();
      const slotsTotal = Number(slotsEl.value);
      const nextAuto = autoEl ? autoEl.checked : null;
      try {
        if (pc !== pcVal || slotsTotal !== slotsVal) await apiPost('/api/config/relay', { pc, slotsTotal });
        if (nextAuto !== null && nextAuto !== Boolean(auto.enabled)) await apiPost('/api/control/autostart', { action: nextAuto ? 'enable' : 'disable' });
        wiz.envDraft = {};
        await scanEnvironment({ silent: true });
        return true;
      } catch (err) {
        setStepMsg(`保存失败：${err.message}`, 'bad');
        return false;
      }
    };
    const btnRestart = document.getElementById('btnWizRestart');
    if (btnRestart) {
      btnRestart.onclick = async () => {
        if (!confirm('现在重启？大约几秒钟就好。')) return;
        try {
          await apiPost('/api/control/restart', {});
          toast('服务正在重启，3 秒后重新检测...', 'warn');
          setTimeout(() => scanEnvironment({ silent: true }), 3200);
        } catch (err) {
          setStepMsg(`重启失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
  }

  function renderGithubStep(panel, head) {
    const gh = wiz.github && !wiz.github.__err ? wiz.github : {};
    const logged = Boolean(gh.loggedIn);
    const showForms = !logged || wiz.switchGhOpen;

    panel.innerHTML = `${head}
      ${logged ? '' : '<p class="guide-sub">不想用 GitHub 也行：这一步直接跳过，项目可以存在自己的电脑上。</p>'}
      ${logged ? `<div class="wiz-banner ok">已检测到登录账号：<b>@${esc(gh.username || 'ok')}</b>（方式：${esc(gh.methodLabel || gh.method || 'token')}）
        ${gh.reusedLocal ? '<span class="badge ok">已自动复用本机</span>' : ''}
        <span style="margin-left:auto;display:inline-flex;gap:8px;">
          <button type="button" class="sm" id="btnWizGhRefresh">刷新状态</button>
          <button type="button" class="sm" id="btnWizGhToggle">${wiz.switchGhOpen ? '收起切换' : '切换账号'}</button>
        </span></div>` : `<div class="wiz-banner" style="justify-content:space-between;">
          <span>优先检测本机已登录软件（<code>gh</code> / Git 凭据 / 环境变量），无需重复登录。${helpTip('会自动复用你电脑上已经登录好的 GitHub 命令行或 Git 凭据，不会重复弹窗或要你输密码。')}</span>
          <button type="button" class="sm primary" id="btnWizGhScanLocal">🔍 先自动检测本机已登录软件</button>
        </div>`}
      ${showForms ? `<div class="grid-2">
        <div class="sub-box">
          <h3><span>方式 1 · 浏览器一键授权${helpTip('点一下会弹出 GitHub 官网并生成 8 位数字验证码，在网页里点同意就完成了，不需要手动创建密钥。')}</span> <span class="badge ok">推荐</span></h3>
          <p>点击按钮获取 8 位验证码并自动弹出 GitHub 授权页，授权完成会自动检测通过。</p>
          <button type="button" class="primary" id="btnWizGhDevice">启动浏览器授权</button>
          ${wiz.ghLoginFlow ? `<div class="wiz-device-box">
            <div>验证码：<b class="wiz-code">${esc(wiz.ghLoginFlow.userCode)}</b>
              <button type="button" class="sm" id="btnWizGhCopyCode">复制验证码</button></div>
            <div><a href="${esc(wiz.ghLoginFlow.verificationUri)}" target="_blank" rel="noopener">打开 GitHub 授权页 ↗</a> · 等待授权中...</div>
          </div>` : ''}
        </div>
        <div class="sub-box">
          <h3><span>方式 2 · 粘贴访问令牌${helpTip('像专用密码，在 GitHub 网站上生成，要勾选 repo 和 workflow。')}</span></h3>
          <p>适合没有浏览器的电脑。</p>
          <div class="wiz-form-col">
            <input type="password" id="wizGhToken" placeholder="粘贴 ghp_... 或 github_pat_..." />
            <button type="button" id="btnWizGhTokenSave">验证并保存</button>
          </div>
        </div>
      </div>` : ''}`;

    const btnRef = document.getElementById('btnWizGhRefresh');
    if (btnRef) {
      btnRef.onclick = async () => {
        const res = await apiGet('/api/github/status?refresh=1');
        wiz.github = res;
        wiz.ghRepos = null;
        setStepMsg(res.loggedIn ? `状态正常：@${res.username}` : '当前未登录 GitHub', res.loggedIn ? 'ok' : 'warn');
        renderWizard();
      };
    }
    const btnScanLocal = document.getElementById('btnWizGhScanLocal');
    if (btnScanLocal) {
      btnScanLocal.onclick = async () => {
        btnScanLocal.disabled = true;
        const res = await apiGet('/api/github/status?refresh=1');
        wiz.github = res;
        wiz.ghRepos = null;
        setStepMsg(res.loggedIn
          ? `已复用本机登录：@${res.username}（${res.methodLabel || res.method}）`
          : '暂未检测到本机已登录的 GitHub 凭据，请使用下方授权登录', res.loggedIn ? 'ok' : 'warn');
        renderWizard();
      };
    }
    const btnTog = document.getElementById('btnWizGhToggle');
    if (btnTog) {
      btnTog.onclick = () => { wiz.switchGhOpen = !wiz.switchGhOpen; renderWizard(); };
    }
    const btnDev = document.getElementById('btnWizGhDevice');
    if (btnDev) {
      btnDev.onclick = async () => {
        try {
          const out = await apiPost('/api/github/login/start', {});
          const verificationUri = out.verificationUri || 'https://github.com/login/device';
          wiz.ghLoginFlow = { userCode: out.userCode, verificationUri };
          if (out.userCode) copyText(out.userCode);
          window.open(verificationUri, '_blank', 'noopener');
          setStepMsg(`已生成验证码 ${out.userCode}，请在弹出的授权页确认`, 'ok');
          renderWizard();
          stopGhPoll();
          wiz.ghPollTimer = setInterval(async () => {
            const st = await apiGet('/api/github/status?refresh=1');
            if (st.loggedIn) {
              stopGhPoll();
              wiz.ghLoginFlow = null;
              wiz.switchGhOpen = false;
              wiz.ghRepos = null;
              setStepMsg(`GitHub 登录成功：@${st.username}`, 'ok');
              await scanEnvironment({ silent: true });
            } else if (st.activeLogin?.state === 'error') {
              stopGhPoll();
              wiz.ghLoginFlow = null;
              setStepMsg(`授权失败：${st.activeLogin.error || '请重试'}`, 'bad');
              renderWizard();
            }
          }, 2500);
        } catch (err) {
          setStepMsg(`无法启动 GitHub 授权：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    const btnCopyCode = document.getElementById('btnWizGhCopyCode');
    if (btnCopyCode && wiz.ghLoginFlow?.userCode) {
      btnCopyCode.onclick = () => copyText(wiz.ghLoginFlow.userCode, btnCopyCode);
    }
    const btnTok = document.getElementById('btnWizGhTokenSave');
    if (btnTok) {
      btnTok.onclick = async () => {
        const token = document.getElementById('wizGhToken').value.trim();
        if (!token) return toast('先粘贴令牌', 'warn');
        try {
          const out = await apiPost('/api/github/login/token', { token });
          wiz.switchGhOpen = false;
          wiz.ghRepos = null;
          setStepMsg(`登录成功：@${out.username || 'ok'}`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`登录失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
  }

  function renderRelayStep(panel, head) {
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : {};
    const st = wiz.status && !wiz.status.__err ? wiz.status : {};
    const mode = st.triggerMode || cfg.trigger?.mode || 'direct';
    const connected = st.triggerState === 'RELAY_CONNECTED';
    const baseUrl = st.relayBaseUrl || cfg.trigger?.baseUrl || '';

    panel.innerHTML = `${head}
      <p class="guide-sub">几台电脑要连同一个云服务器，才能互相看见、收到新任务的通知。把云服务器给出的加入命令粘贴到下面。</p>
      <div class="wiz-kv-grid">
        <div class="wiz-kv"><span>怎么知道有新任务</span><b>${mode === 'bell-sse' ? '云服务器通知，几秒内' : '自己定时看有没有新改动'}</b></div>
        <div class="wiz-kv"><span>连接状态</span><b>${connected ? '✅ 正常' : '还没连上'}</b></div>
        <div class="wiz-kv"><span>云服务器地址</span><b>${esc(baseUrl || '未配置')}</b></div>
      </div>
      <div class="sub-box">
        <h3>方式 A · 粘贴加入命令（推荐）</h3>
        <input type="text" id="wizRelayJoin" placeholder="soloyard join https://your-relay.example.com/bell <NODE_TOKEN> --pc node-a" />
        <div class="meta" style="margin:6px 0 4px;">或手动填写：</div>
        <div class="wiz-form-row">
          <label><span>云服务器地址${helpTip('你云服务器上通知服务的地址。它只传加密消息，看不到代码和密码。只用一台电脑可以跳过。')}</span><input type="text" id="wizRelayUrl" value="${esc(baseUrl)}" placeholder="https://your-relay.example.com/bell" /></label>
          <label><span>这台电脑的密钥${helpTip('在云服务器上加这台电脑时生成，每台都不一样。')}</span><input type="password" id="wizRelayToken" placeholder="${cfg.trigger?.hasToken ? '已保存（留空沿用）' : '粘贴专属节点 Token'}" /></label>
          <label>电脑名字（可不填）<input type="text" id="wizRelayPc" value="${esc(cfg.pc || '')}" placeholder="例如 worker-gpu" /></label>
        </div>
        <div class="wiz-btn-row">
          <button type="button" class="primary" id="btnWizRelaySave">保存并连接</button>
          ${mode === 'bell-sse' ? '<button type="button" id="btnWizRelayDirect">切回单机直连轮询</button>' : ''}
        </div>
      </div>
      <details class="wiz-details">
        <summary>还没有密钥？看怎么在云服务器上加电脑</summary>
        <div class="code-box" style="margin-top:8px;"><pre>soloyard relay-node add &lt;nodeId&gt; --url https://your-relay.example.com/bell</pre><button type="button" class="copy-btn sm" data-copy-inline="soloyard relay-node add <nodeId> --url https://your-relay.example.com/bell">复制</button></div>
      </details>`;

    panel.querySelectorAll('[data-copy-inline]').forEach(b => {
      b.onclick = () => copyText(b.dataset.copyInline, b);
    });
    document.getElementById('btnWizRelaySave').onclick = async () => {
      const joinCommand = document.getElementById('wizRelayJoin').value.trim();
      const url = document.getElementById('wizRelayUrl').value.trim();
      const token = document.getElementById('wizRelayToken').value.trim();
      const pc = document.getElementById('wizRelayPc').value.trim();
      try {
        const payload = joinCommand ? { joinCommand, ...(pc ? { pc } : {}) } : { mode: 'bell-sse', url, token, pc };
        await apiPost('/api/config/relay', payload);
        setStepMsg('已保存，正在连接...', 'ok');
        renderWizard();
        setTimeout(() => scanEnvironment({ silent: true }), 1300);
      } catch (err) {
        setStepMsg(`保存失败：${err.message}`, 'bad');
        renderWizard();
      }
    };
    const btnDirect = document.getElementById('btnWizRelayDirect');
    if (btnDirect) {
      btnDirect.onclick = async () => {
        if (!confirm('不再用云服务器通知？别的电脑会先连不上，任务改成每分钟看一次。')) return;
        try {
          await apiPost('/api/config/relay', { mode: 'direct' });
          setStepMsg('已切回单机直连轮询模式', 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`切换失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
  }

  // The address the page is served on only changes with a restart.
  async function restartAndWait() {
    const before = (await apiGet('/healthz')).startedAt;
    await apiPost('/api/control/restart', {});
    for (let i = 0; i < 40; i += 1) {
      await new Promise(r => setTimeout(r, 1000));
      const now = (await apiGet('/healthz')).startedAt;
      if (now && now !== before) return;
    }
    throw new Error('重启后还没连上，过一会点右上角“重新检测”');
  }

  function maskPairingCode(code) {
    const parts = String(code || '').split('#');
    if (parts.length < 2) return code;
    const tok = parts[1];
    parts[1] = tok.length > 8 ? `${tok.slice(0, 4)}…${tok.slice(-4)}` : '••••';
    return parts.join('#');
  }

  function renderPairWorkerStep(panel, head) {
    if (wiz.remoteAccess?.__status === 403) {
      panel.innerHTML = `${head}<div class="wiz-banner warn">为了安全，配对码只能在那台电脑自己的浏览器里看。</div>`;
      return;
    }
    const ra = wiz.remoteAccess && !wiz.remoteAccess.__err ? wiz.remoteAccess : {};
    const lanCodes = Array.isArray(ra.pairingCodes) ? ra.pairingCodes : [];

    const lan = currentSetup().link === 'lan';
    const relayBox = `<div class="sub-box rec">
        <h3>通过云服务器连接${helpTip('两台电脑不在同一个网络也能连，不用改路由器。')}</h3>
        ${ra.relayCode ? `
          <div class="wiz-kv" style="margin:4px 0;"><span>配对码（只显示一部分）</span><code>${esc(maskPairingCode(ra.relayCode))}</code></div>
          <div class="wiz-btn-row">
            <button type="button" class="primary" id="btnWizCopyRelayCode">复制配对码</button>
            <button type="button" id="btnWizRotateRelay">🔄 轮换密钥</button>
          </div>` : ra.relayConnected ? `
          <p>已连上云服务器，可以生成配对码了。</p>
          <div class="wiz-btn-row"><button type="button" class="primary" id="btnWizGenRelayCode">生成配对码</button></div>` : `
          <div class="wiz-banner warn">还没连上云服务器，先回上一步。</div>`}
      </div>`;
    const codeRow = c => `<div class="wiz-list-row">
          <span><b>${esc(c.iface || c.url)}</b> · <code>${esc(maskPairingCode(c.code))}</code></span>
          <button type="button" class="sm${lan ? ' primary' : ''}" data-copy-lan="${lanCodes.indexOf(c)}">复制配对码</button>
        </div>`;
    const home = lanCodes.filter(c => c.kind === '局域网');
    const near = home.length ? home : lanCodes;
    const other = lanCodes.filter(c => !near.includes(c));
    const lanBox = `
        <p>打开后，同一个网络里有配对码的电脑能连过来（端口 ${esc(ra.port ?? 4310)}）。只在自己家或公司的网络里用。Windows 问要不要允许访问时，点允许。</p>
        <div class="wiz-btn-row">
          <button type="button" class="${lan && !ra.lanEnabled ? 'primary' : ''}" id="btnWizToggleLan" ${wiz.lanBusy ? 'disabled' : ''}>${wiz.lanBusy ? '正在重启，约十秒...' : ra.lanEnabled ? '不让其他电脑连了' : '生成配对码'}</button>
        </div>
        ${ra.lanEnabled && !lanCodes.length ? '<div class="wiz-banner warn">这台电脑现在没连上网络，连上后点右上角“重新检测”。</div>' : ''}
        ${near.map(codeRow).join('')}
        ${other.length ? `<details class="wiz-details" style="margin-top:8px;"><summary>其他地址（用虚拟网络连的才选）</summary>${other.map(codeRow).join('')}</details>` : ''}`;
    panel.innerHTML = `${head}
      <p class="guide-sub">把配对码粘贴到主电脑的“添加其他电脑”那一步，就连上了。</p>
      ${lan ? `<div class="sub-box rec"><h3>同一个网络里直接连</h3>${lanBox}</div>` : relayBox}
      <details class="wiz-details"><summary>${lan ? '电脑不在同一个网络？用云服务器' : '在同一个网络？可以直接连，不用云服务器'}</summary><div style="margin-top:8px;">${lan ? relayBox : lanBox}</div></details>`;

    const btnCopy = document.getElementById('btnWizCopyRelayCode');
    if (btnCopy) btnCopy.onclick = () => copyText(ra.relayCode, btnCopy);
    const btnGen = document.getElementById('btnWizGenRelayCode');
    if (btnGen) {
      btnGen.onclick = async () => {
        try {
          await apiPost('/api/remote-access', { enabled: false, relayOnly: true });
          setStepMsg('配对码已生成，复制后粘贴到主电脑', 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`生成失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    const btnRot = document.getElementById('btnWizRotateRelay');
    if (btnRot) {
      btnRot.onclick = async () => {
        if (!confirm('换新的以后旧配对码马上失效，要在主电脑重新粘贴。继续？')) return;
        try {
          await apiPost('/api/remote-access', { enabled: false, relayOnly: true, rotateToken: true });
          setStepMsg('已换新，把新的配对码粘贴到主电脑', 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`轮换失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    const btnLan = document.getElementById('btnWizToggleLan');
    if (btnLan) {
      btnLan.onclick = async () => {
        if (wiz.lanBusy) return;
        // Kept outside the button: the page is drawn again while this waits.
        wiz.lanBusy = true;
        btnLan.disabled = true;
        btnLan.textContent = '正在重启，约十秒...';
        try {
          const res = await apiPost('/api/remote-access', { enabled: !ra.lanEnabled, relayOnly: false });
          if (res.needsRestart) await restartAndWait();
          wiz.lanBusy = false;
          setStepMsg(ra.lanEnabled ? '关好了，其他电脑连不过来了' : '配对码生成好了，复制后粘贴到主电脑', 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          wiz.lanBusy = false;
          setStepMsg(`操作失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    panel.querySelectorAll('[data-copy-lan]').forEach(btn => {
      btn.onclick = () => {
        const item = lanCodes[Number(btn.dataset.copyLan)];
        if (item?.code) copyText(item.code, btn);
      };
    });
  }

  function renderPairHubStep(panel, head) {
    if (wiz.remoteAccess?.__status === 403) {
      panel.innerHTML = `${head}<div class="wiz-banner warn">为了安全，这一步只能在主电脑自己的浏览器里做。</div>`;
      return;
    }
    const peers = (wiz.overview?.nodes ?? []).filter(n => !n.isLocal);

    panel.innerHTML = `${head}
      <p class="guide-sub">在要添加的电脑上打开这个向导，生成配对码，粘贴到下面。</p>
      <div class="sub-box">
        <div class="guide-row-head" style="margin-bottom:6px;">
          <h3>已连接的电脑 (${peers.length})</h3>
          ${peers.length > 0 && wiz.github?.loggedIn && needsGithub() ? '<button type="button" class="sm primary" id="btnWizSyncGhAll">把 GitHub 登录同步到全部电脑</button>' : ''}
        </div>
        ${peers.length === 0 ? '<p>还没有连接别的电脑。</p>' : peers.map(p => {
          const isRelay = String(p.url || '').startsWith('relay://');
          const clis = (p.doctor?.clis ?? []).filter(c => c.installed && !c.disabled);
          const readyCnt = clis.filter(c => c.lastSmoke?.kind === 'ready_code' || c.status === 'ready').length;
          return `<div class="wiz-list-row">
            <div>
              <i class="dot ${p.online ? 'ok' : 'bad'}"></i> <b>${esc(p.name)}</b>
              <span class="badge ${p.online ? 'ok' : 'bad'}">${p.online ? '在线' : '离线'}</span>
              <span class="meta">${isRelay ? '云服务器' : '局域网'}${p.version?.appVersion || p.version?.sha ? ` · ${esc(p.version.appVersion ? `v${p.version.appVersion}${p.version.sha ? ` (${p.version.sha})` : ''}` : p.version.sha)}` : ''}${clis.length ? ` · AI 工具 ${readyCnt}/${clis.length}` : ''}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${needsGithub() ? `<button type="button" class="sm" data-sync-gh="${esc(p.id)}"${wiz.github?.loggedIn ? '' : ' disabled'}>同步 GitHub${helpTip('把这台的 GitHub 登录加密发给那台电脑，它就不用再登录。')}</button>` : ''}
              <button type="button" class="sm" data-rm-peer="${esc(p.id)}" data-rm-name="${esc(p.name)}">移除</button>
            </div>
          </div>`;
        }).join('')}
      </div>
      <div class="sub-box" style="margin-top:12px;">
        <h3>添加一台电脑</h3>
        <div class="wiz-form-row">
          <label style="flex:2;"><span>配对码${helpTip('在那台电脑的向导里点「生成配对码」得到。')}</span><input type="text" id="wizPeerCode" placeholder="fleet-peer://relay://worker-gpu#...#worker-gpu" /></label>
          <label>备注名称（可选）<input type="text" id="wizPeerName" placeholder="例如 主力机 GPU" /></label>
          <button type="button" class="primary" id="btnWizAddPeer">测试连通并配对</button>
        </div>
      </div>`;

    document.getElementById('btnWizAddPeer').onclick = async () => {
      const pairingCode = document.getElementById('wizPeerCode').value.trim();
      const name = document.getElementById('wizPeerName').value.trim();
      if (!pairingCode) return toast('先粘贴配对码', 'warn');
      try {
        const res = await apiPost('/api/peers', { pairingCode, name });
        setStepMsg(`配对成功：${res.peer?.name || res.remoteStatus?.pc || '那台电脑'}`, 'ok');
        await scanEnvironment({ silent: true });
      } catch (err) {
        setStepMsg(`配对失败：${err.message}`, 'bad');
        renderWizard();
      }
    };
    const btnSyncAll = document.getElementById('btnWizSyncGhAll');
    if (btnSyncAll) {
      btnSyncAll.onclick = async () => {
        btnSyncAll.disabled = true;
        try {
          const res = await apiPost('/api/peers/sync-github', { peerId: 'ALL' });
          setStepMsg(`已同步 GitHub 登录：${res.total ?? 0} 台里成功 ${res.synced ?? 0} 台`, (res.synced ?? 0) === (res.total ?? 0) ? 'ok' : 'warn');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`批量同步 GitHub 失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    panel.querySelectorAll('[data-sync-gh]').forEach(btn => {
      btn.onclick = async () => {
        const peerId = btn.dataset.syncGh;
        btn.disabled = true;
        try {
          const res = await apiPost('/api/peers/sync-github', { peerId });
          setStepMsg(`已同步 GitHub 登录态到 ${res.peerName}（@${res.username || 'ok'}）`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`同步 GitHub 失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    });
    panel.querySelectorAll('[data-rm-peer]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm(`确定移除「${btn.dataset.rmName}」？`)) return;
        try {
          await apiDelete(`/api/peers?id=${encodeURIComponent(btn.dataset.rmPeer)}`);
          setStepMsg(`已移除 ${btn.dataset.rmName}`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`移除失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    });
  }

  let wizPlugins = null;
  const wizPicks = new Map(); // ticks survive a redraw of the step
  function renderClisStep(panel, head) {
    const dc = wiz.doctor && !wiz.doctor.__err ? wiz.doctor : {};
    const allInstalled = (dc.clis ?? []).filter(c => c.installed && !c.disabled);
    const disabledClis = (dc.clis ?? []).filter(c => c.disabled);
    const discovered = Array.isArray(dc.discoveredClis) ? dc.discoveredClis : [];
    const acSum = wiz.accounts?.summary ?? wiz.accounts ?? null;
    const siSum = wiz.signin?.enabled ? (wiz.signin.summary ?? wiz.signin) : null;
    const activeMode = wiz.mode || wiz.detectedMode || 'single';

    const formatQuotaLine = c => {
      const a = c.accountSummary;
      const s = c.signinSummary;
      const parts = [];
      if (a?.accountLabel || c.localAuth?.accountLabel) parts.push(`账号 ${a?.accountLabel || c.localAuth.accountLabel}`);
      const left = FleetQuota.short(a);
      parts.push(left ? `额度${left.text}` : a?.canReadQuota ? '额度还没读到' : '额度读不到，可在控制台手动填');
      if (a && (Number(a.runsToday) > 0 || Number(a.runsTotal) > 0)) {
        parts.push(`今日 ${Number(a.runsToday ?? 0)} / 累计 ${Number(a.runsTotal ?? 0)} 次`);
      }
      if (a?.quota?.resetText) parts.push(a.quota.resetText);
      if (s) {
        const sLbl = s.cliAuthReused ? '积分已同步' : s.cliAuthSeparate ? '签到要另外登录' : (s.status === 'already' || s.status === 'success' ? '今日已签到' : s.status === 'need_login' ? '签到待登录' : '签到待执行');
        parts.push(sLbl);
      }
      return parts.join(' · ');
    };

    const renderRow = c => {
      const info = formatCliInfo(c);
      const busy = Boolean(wiz.smokeBusy[c.name]);
      const qBusy = Boolean(wiz.smokeBusy[`q:${c.name}`]);
      const needLogin = c.lastSmoke?.kind === 'need_login' || c.status === 'need_login';
      const loginCmd = c.loginMeta?.loginCommand || `${c.name} login`;
      const quotaLine = !c.disabled ? formatQuotaLine(c) : '';
      const canCheckQuota = !c.disabled && Boolean(c.accountSummary?.canReadQuota ?? c.accountSummary?.hasQuotaCommand);
      return `<div class="wiz-cli-row">
        <div class="wiz-cli-main">
          <div><b>${esc(c.displayName || c.name)}</b> <span class="badge ${info.cls}">${esc(info.label)}</span>
            <span class="meta">${c.disabled ? '停用了，不会用它干活' : `${esc(c.version || c.name)}${c.billingMode?.label ? ` · ${esc(c.billingMode.label)}` : ''}`}</span></div>
          ${!c.disabled && !c.lastSmoke && c.localAuth?.detected ? `<div class="meta">${esc(c.localAuth.label)}</div>` : ''}
          ${quotaLine ? `<div class="meta" style="color:var(--fg);">${esc(quotaLine)}</div>` : ''}
          ${needLogin && !c.disabled ? `<div class="wiz-inline-cmd">登录命令：<code>${esc(loginCmd)}</code> <button type="button" class="sm" data-copy-cli="${esc(loginCmd)}">复制</button></div>` : ''}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${canCheckQuota ? `<button type="button" class="sm" data-quota-cli="${esc(c.name)}" data-quota-acct="${esc(c.accountSummary?.activeAccountId || 'default')}"${qBusy ? ' disabled' : ''}>${qBusy ? '查询中...' : '刷新额度'}</button>` : ''}
          ${c.disabled ? '' : `<button type="button" class="sm primary" data-smoke-cli="${esc(c.name)}"${busy ? ' disabled' : ''}>${busy ? '测试中...' : '测试能不能用'}</button>`}
          <button type="button" class="sm" data-toggle-cli="${esc(c.name)}" data-toggle-dis="${c.disabled ? '0' : '1'}">${c.disabled ? '启用' : '停用'}</button>
          ${helpTip('“测试能不能用”会真的用一下这个工具，花一点点额度；“刷新额度”只看不花；“停用”后不再用它干活。')}
        </div>
      </div>`;
    };

    panel.innerHTML = `${head}
      <p class="guide-sub">${activeMode === 'hub'
        ? '点“测试能不能用”，让它真的算一道题、写一个文件，确认能干活。'
        : '点“测试能不能用”，让它真的算一道题、写一个文件，确认能干活。显示没登录的先登录。'}</p>
      ${allInstalled.length === 0 ? '<div class="wiz-banner warn">没有可用的 AI 工具，装好一个再点「重新扫描检测」。</div>' :
        `<div class="sub-box">${allInstalled.map(renderRow).join('')}</div>`}
      ${disabledClis.length ? `<details class="wiz-details" style="margin-top:8px;"><summary>停用的 AI 工具 (${disabledClis.length})</summary><div class="sub-box" style="margin-top:8px;">${disabledClis.map(renderRow).join('')}</div></details>` : ''}
      ${discovered.length ? `<div class="wiz-banner warn" style="margin-top:10px;">发现 ${discovered.length} 个没接入的 AI 工具（${esc(discovered.map(d => d.name).join(', '))}），可前往 <a href="/">控制台 → AI 工具</a> 添加。</div>` : ''}
<div class="sub-box" style="margin-top:10px;"><h3>要哪些功能</h3><p>勾上要的，看清每一项会做什么，再点最下面的按钮。不勾就不会开。</p><div id="wizPlugins"></div></div>
      ${(acSum && Number(acSum.totalAccounts) > 0) || (siSum && Number(siSum.eligible) > 0) ? `<div class="wiz-btn-row" style="margin-top:10px;">
        ${acSum && Number(acSum.totalAccounts) > 0 ? `<span class="wiz-chip"><b>账号</b> ${Number(acSum.totalAccounts)} 个${Number(acSum.rateLimitedCount) > 0 ? ` · ${acSum.rateLimitedCount} 受限` : ''}</span>` : ''}
        ${siSum && Number(siSum.eligible) > 0 ? `<span class="wiz-chip"><b>今日签到</b> ${Number(siSum.done ?? 0)}/${Number(siSum.eligible)}</span>` : ''}
      </div>` : ''}`;

    wizPlugins?.stop();
    wizPlugins = FleetPlugins.mount(document.getElementById('wizPlugins'), {
      picks: wizPicks,
      toast: (msg, tone = 'ok') => setStepMsg(msg, tone),
      onChange: () => scanEnvironment({ silent: true }),
      restart: restartAndWait,
    });

    panel.querySelectorAll('[data-copy-cli]').forEach(b => {
      b.onclick = () => copyText(b.dataset.copyCli, b);
    });
    panel.querySelectorAll('[data-quota-cli]').forEach(btn => {
      btn.onclick = async () => {
        const cli = btn.dataset.quotaCli;
        const accountId = btn.dataset.quotaAcct || 'default';
        wiz.smokeBusy[`q:${cli}`] = true;
        renderWizard();
        try {
          const res = await apiPost('/api/accounts/check', { cli, accountId, mode: 'quota' });
          setStepMsg(res.ok ? '额度已更新' : '这次没读到额度，显示的还是上次的', res.ok ? 'ok' : 'warn');
        } catch (err) {
          setStepMsg(`没读到额度：${err.message}`, 'bad');
        } finally {
          wiz.smokeBusy[`q:${cli}`] = false;
          await scanEnvironment({ silent: true });
        }
      };
    });
    panel.querySelectorAll('[data-smoke-cli]').forEach(btn => {
      btn.onclick = async () => {
        const name = btn.dataset.smokeCli;
        wiz.smokeBusy[name] = true;
        renderWizard();
        try {
          const res = await apiPost('/api/config/adapter/smoke', { name });
          const r = res.result || {};
          const msg = r.ok ? `${name} 实测通过（${r.kind || 'ready_code'}）` : `${name} 实测未通过：${r.conclusion || r.kind || '请检查登录态或额度'}`;
          setStepMsg(msg, r.ok ? 'ok' : 'warn');
        } catch (err) {
          setStepMsg(`${name} 测试失败：${err.message}`, 'bad');
        } finally {
          wiz.smokeBusy[name] = false;
          await scanEnvironment({ silent: true });
        }
      };
    });
    panel.querySelectorAll('[data-toggle-cli]').forEach(btn => {
      btn.onclick = async () => {
        const name = btn.dataset.toggleCli;
        const disabled = btn.dataset.toggleDis === '1';
        try {
          await apiPost('/api/config/adapter/toggle', { name, disabled });
          setStepMsg(`${disabled ? '已停用' : '已启用'} ${name}`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`操作失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    });
  }

  async function ensureGithubReposLoaded() {
    if (wiz.ghRepos !== null || wiz.ghReposLoading || !wiz.github?.loggedIn) return;
    wiz.ghReposLoading = true;
    const res = await apiGet('/api/github-repos');
    wiz.ghRepos = res && res.available && Array.isArray(res.repos) ? res.repos : [];
    wiz.ghReposLoading = false;
    renderWizard();
  }

  function renderProjectsStep(panel, head, activeMode) {
    const cfg = wiz.config && !wiz.config.__err ? wiz.config : {};
    const projects = Array.isArray(cfg.projects) ? cfg.projects : [];
    const defaultCli = pickDefaultCli();
    if (wiz.github?.loggedIn && wiz.ghRepos === null && !wiz.ghReposLoading) {
      setTimeout(ensureGithubReposLoaded, 0);
    }
    const repos = Array.isArray(wiz.ghRepos) ? wiz.ghRepos : [];
    const templates = cfg.teamTemplates ?? [];
    const clis = wiz.doctor?.clis ?? [];
    const cliName = name => clis.find(c => c.name === name)?.displayName || name;
    const low = name => clis.some(c => c.name === name && FleetTeams.isLow(c));
    // A computer that others work for only watches, unless it is the only one.
    const alone = !(cfg.peers?.length > 0);
    const team = wiz.team ?? (activeMode === 'hub' && !alone ? 'none' : templates[0]?.key ?? 'none');
    const template = templates.find(t => t.key === team);
    const roles = template ? FleetTeams.assign(template, { presets: cfg.rolePresets, clis, capabilities: wiz.status?.capabilities ?? wiz.doctor?.capabilities ?? [] }) : [];

    panel.innerHTML = `${head}
      <p class="guide-sub">${activeMode === 'hub'
        ? '主电脑可以只看进度，把项目同步给其他电脑去做。'
        : '选好项目和团队，AI 就会自己来领任务、做完交活。'}</p>
      <div class="sub-box">
        <div class="guide-row-head" style="margin-bottom:6px;">
          <h3>已接入项目 (${projects.length})</h3>
          ${activeMode === 'hub' && projects.length > 0 ? '<button type="button" class="sm primary" id="btnWizSyncProjects">同步到全部电脑</button>' : ''}
        </div>
        ${projects.length === 0 ? '<p>暂未接入项目仓库。</p>' : projects.map(p => {
          const rCount = p.roles?.length ?? 0;
          return `<div class="wiz-list-row">
            <div>
              <b>${esc(p.displayName || p.repo)}</b>
              <span class="meta">${esc(p.repo)} · 分支 ${esc(p.branch || 'dev')}</span>
              <span class="badge ${rCount > 0 ? 'ok' : 'idle'}">${rCount > 0 ? `${rCount} 个岗位` : '只看进度'}</span>
            </div>
            ${activeMode === 'worker' && rCount === 0 ? `<button type="button" class="sm primary" data-assign-default="${esc(p.repo)}">分配默认岗位 (${esc(defaultCli)})</button>` : ''}
          </div>`;
        }).join('')}
        ${wiz.syncResult ? `<div class="wiz-banner ${wiz.syncResult.ok ? 'ok' : 'warn'}" style="margin-top:8px;">${esc(wiz.syncResult.text)}</div>` : ''}
      </div>
      <div class="sub-box" style="margin-top:12px;">
        <h3>加一个项目</h3>
        <div class="wiz-form-row">
          ${repos.length > 0 ? `<label>从你的 GitHub 里选<select id="wizProjPick"><option value="">— 选一个 —</option>${repos.map(r => `<option value="${esc(r.nameWithOwner)}" ${r.nameWithOwner === wiz.pickRepo ? 'selected' : ''}>${esc(r.nameWithOwner)}</option>`).join('')}</select></label>` : ''}
          <label>${repos.length ? '或者直接填' : 'GitHub 上的项目'}<input type="text" id="wizProjRepo" placeholder="例如 your-org/my-app" value="${esc(wiz.pickRepo ?? '')}" /></label>
          <label>中文名（可不填）<input type="text" id="wizProjName" placeholder="例如 我的小店" /></label>
        </div>
        <details style="margin:6px 0;" ${wiz.github?.loggedIn ? '' : 'open'}><summary>还没有项目，或者不想用 GitHub？新建一个</summary>
          <div class="wiz-form-row"><input type="text" id="wizNewName" aria-label="新项目的英文名" placeholder="英文名，例如 my-shop" /><input type="text" id="wizNewFolder" aria-label="已有的文件夹" placeholder="已经有文件了？填文件夹的完整路径（可不填）" /></div>
          <div class="wiz-btn-row"><button type="button" class="sm primary" id="btnWizNewHere">存在这台电脑</button>${wiz.github?.loggedIn ? '<button type="button" class="sm" id="btnWizNewRepo">建在我的 GitHub</button>' : ''}</div>
          <div class="meta">存在这台电脑：不用 GitHub 账号，免费，这台电脑要开着。建在 GitHub：别人看不到的私有项目，文件夹里的东西要自己传上去。</div></details>
        <div class="wiz-btn-row" style="align-items:center;">
          <label class="wiz-chk"><input type="radio" name="wizRoleMode" value="preset"${team === 'none' ? '' : ' checked'} /> 这台电脑来干活</label>
          <label class="wiz-chk"><input type="radio" name="wizRoleMode" value="board"${team === 'none' ? ' checked' : ''} /> 只看进度，让别的电脑干</label>
        </div>
        <div id="wizTeams" style="${team === 'none' ? 'display:none;' : ''}">
          <div style="margin:8px 0 6px;">选一个团队（以后都能改）</div>
          ${FleetTeams.cards(templates, team, { blank: false })}
          <div class="meta" style="margin-top:6px;">${roles.map(r => `${esc(r.aliases?.[0] || r.id)}：${esc(cliName(r.cli))}${low(r.cli) ? '（额度快用完了，恢复后再做）' : ''}`).join('　')}</div>
        </div>
        <label class="wiz-chk" style="margin-top:10px;"><input type="checkbox" id="wizPrepare" checked /> 顺便把项目准备好（推荐）</label>
        <div class="meta">会往项目里加任务表和检查规则，已有的不动。没有它们，AI 做完的活交不上来。</div>
        <label id="wizMergeWrap"><span>做完的活由谁测试并合并</span><select id="wizMergeBy"></select></label>
        <div class="meta" id="wizMergeHint"></div>
        <details style="margin-top:8px;" ${(wiz.pickBranch || 'dev') === 'dev' ? '' : 'open'}><summary>更多设置</summary>
          <label><span>成果合到哪个分支${helpTip('AI 做完的东西先合到这里，一般用 dev。正式的 main 由你自己决定什么时候更新。')}</span><input type="text" id="wizProjBranch" value="${esc(wiz.pickBranch || 'dev')}" /></label></details>
        <div class="wiz-btn-row">
          <button type="button" class="primary" id="btnWizAddProj">加入项目</button>
          ${wiz.replaceAsk ? '<button type="button" id="btnWizReplace">换成新的，再加入</button><span class="hint">旧文件在项目的历史记录里，随时找得回来</span>' : ''}
        </div>
      </div>`;

    const keep = () => {
      wiz.pickRepo = document.getElementById('wizProjRepo').value.trim();
      wiz.pickName = document.getElementById('wizProjName').value;
      wiz.pickBranch = document.getElementById('wizProjBranch').value.trim();
    };
    document.getElementById('wizProjName').value = wiz.pickName ?? '';
    const sel = document.getElementById('wizProjPick');
    // Picking something else leaves the last error behind; a project that is already here keeps its branch.
    const picked = repo => {
      keep();
      Object.assign(wiz, { pickRepo: repo, replaceAsk: false, pickBranch: projects.find(p => p.repo === repo)?.branch ?? wiz.pickBranch });
      setStepMsg('');
      renderWizard();
    };
    if (sel) sel.onchange = () => { if (sel.value) picked(sel.value); };
    document.getElementById('wizProjRepo').onchange = e => { if (wiz.lastActionMsg || projects.some(p => p.repo === e.target.value.trim())) picked(e.target.value.trim()); };
    panel.querySelectorAll('input[name="wizRoleMode"]').forEach(r => {
      r.onchange = () => { keep(); wiz.team = r.value === 'board' ? 'none' : templates[0]?.key; renderWizard(); };
    });
    document.getElementById('wizTeams').onclick = e => {
      const key = e.target.closest('[data-team]')?.dataset.team;
      if (key) { keep(); wiz.team = key; renderWizard(); }
    };
    const createWith = (id, make) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const name = await make(document.getElementById('wizNewName').value.trim());
          keep();
          wiz.pickRepo = name;
          setStepMsg(`建好了：${name}，接着选团队、点“加入项目”`, 'ok');
        } catch (err) { setStepMsg(err.message, 'bad'); }
        renderWizard();
      };
    };
    createWith('btnWizNewHere', async name => (await apiPost('/api/store/new', { name, folder: document.getElementById('wizNewFolder').value.trim() })).repo);
    createWith('btnWizNewRepo', async name => {
      const { repo } = await apiPost('/api/github-repos', { name });
      wiz.ghRepos = [repo, ...repos];
      return repo.nameWithOwner;
    });
    const btnSync = document.getElementById('btnWizSyncProjects');
    if (btnSync) {
      btnSync.onclick = async () => {
        btnSync.disabled = true;
        try {
          const res = await apiPost('/api/peers/sync-projects', {});
          const text = `已同步 ${res.projectsCount ?? 0} 个项目：${res.peersOk ?? 0}/${res.peersTotal ?? 0} 台电脑成功`;
          wiz.syncResult = { ok: (res.peersOk ?? 0) === (res.peersTotal ?? 0), text };
          setStepMsg(text, wiz.syncResult.ok ? 'ok' : 'warn');
        } catch (err) {
          wiz.syncResult = { ok: false, text: `同步失败：${err.message}` };
          setStepMsg(wiz.syncResult.text, 'bad');
        } finally {
          renderWizard();
        }
      };
    }
    panel.querySelectorAll('[data-assign-default]').forEach(btn => {
      btn.onclick = async () => {
        const repo = btn.dataset.assignDefault;
        const proj = projects.find(p => p.repo === repo);
        if (!proj) return;
        try {
          await apiPost('/api/config/project', {
            repo: proj.repo,
            displayName: proj.displayName || '',
            branch: proj.branch || 'dev',
            taskSource: proj.taskSource || 'markdown-plan',
            roles: [{ id: 'dev-1', cli: defaultCli, aliases: ['工程师1'] }],
          });
          setStepMsg(`已为 ${proj.repo} 分配默认岗位 工程师1 (${defaultCli})`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`分配失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    });
    const addProject = async (replace = false) => {
      const repo = document.getElementById('wizProjRepo').value.trim();
      const displayName = document.getElementById('wizProjName').value.trim();
      const branch = document.getElementById('wizProjBranch').value.trim() || 'dev';
      if (!repo) return toast('先选一个项目，或者新建一个', 'warn');
      keep();
      const prepare = document.getElementById('wizPrepare').checked;
      const btn = document.getElementById('btnWizAddProj');
      btn.disabled = true;
      btn.textContent = prepare ? '正在准备项目，约半分钟...' : '正在加入...';
      try {
        const res = await apiPost('/api/config/project', {
          repo, displayName, branch, roles, ...(prepare ? { prepare: true, mergeBy: document.getElementById('wizMergeBy').value, ...(replace ? { replace: true } : {}) } : {}),
          ...(template?.reviewMode === 'manual' ? { reviewPolicy: { defaultMode: 'manual' } } : {}),
        });
        Object.assign(wiz, { pickRepo: '', pickName: '', pickBranch: '', pickMerge: '', replaceAsk: false });
        const msg = res.syncError ? `项目已保存，但首次同步提示：${res.syncError}` : `已接入项目 ${res.project?.repo || repo}`;
        setStepMsg(msg, res.syncError ? 'warn' : 'ok');
        await scanEnvironment({ silent: true });
      } catch (err) {
        wiz.replaceAsk = err.code === 'files_differ';
        setStepMsg(wiz.replaceAsk ? `先别急：${err.message}` : `没加成：${err.message}`, wiz.replaceAsk ? 'warn' : 'bad');
        renderWizard();
      }
    };
    document.getElementById('btnWizAddProj').onclick = () => addProject();
    const mergeSel = document.getElementById('wizMergeBy');
    if (mergeSel) {
      const mergeHint = document.getElementById('wizMergeHint');
      FleetMerge.fill(mergeSel, mergeHint, { by: wiz.pickMerge || currentSetup().merge, computer: 'x' }, 'x');
      mergeSel.addEventListener('change', () => { wiz.pickMerge = mergeSel.value; });
      document.getElementById('wizPrepare').onchange = e => { for (const el of [document.getElementById('wizMergeWrap'), mergeHint]) el.style.display = e.target.checked ? '' : 'none'; };
    }
    const btnReplace = document.getElementById('btnWizReplace');
    if (btnReplace) btnReplace.onclick = () => { btnReplace.disabled = true; addProject(true); };
  }

  function renderMcpStep(panel, head) {
    if (wiz.agentSetup?.__status === 403) {
      panel.innerHTML = `${head}<div class="wiz-banner warn">为了安全，这一步只能在这台电脑自己的浏览器里做。</div>`;
      return;
    }
    const ag = wiz.agentSetup && !wiz.agentSetup.__err ? wiz.agentSetup : {};
    const clients = Array.isArray(ag.clients) ? ag.clients : [];
    const detected = clients.filter(c => c.detected);
    const snippetJson = ag.mcpSnippet ? JSON.stringify(ag.mcpSnippet, null, 2) : '';

    panel.innerHTML = `${head}
      <p class="guide-sub">接入后，这些 AI 软件可以直接看进度、派任务。不会改动它们原来的设置。</p>
      <div class="sub-box">
        ${clients.length === 0 ? '<p>没找到 AI 软件。</p>' : clients.map(c => {
          const label = CLIENT_LABELS[c.id] || c.id;
          const ok = c.mcpConfigured || (c.hasSkill && !c.hasMcp && c.skillInstalled);
          const badge = !c.detected ? '<span class="badge idle">未安装</span>' : ok ? '<span class="badge ok">✅ 已配置</span>' : '<span class="badge warn">⏳ 待配置</span>';
          return `<div class="wiz-list-row">
            <label style="display:inline-flex;align-items:center;gap:6px;${c.detected ? 'cursor:pointer;' : 'opacity:0.6;'}">
              <input type="checkbox" data-wiz-mcp-target="${esc(c.id)}"${c.detected ? ' checked' : ' disabled'} style="width:auto;" />
              <b>${esc(label)}</b> <span class="meta">${c.detected ? '已安装' : '未检测到'}</span>
            </label>
            ${badge}
          </div>`;
        }).join('')}
        <div class="wiz-btn-row" style="margin-top:10px;">
          <button type="button" class="primary" id="btnWizSetupMcp"${detected.length ? '' : ' disabled'}>接入选中的软件</button>
          
          <a href="/?board=1" id="btnWizMcpEnter" style="text-decoration:none;"><button type="button">打开控制台</button></a>
        </div>
      </div>
      ${snippetJson ? `<details class="wiz-details">
        <summary>软件不在上面？手动接入</summary>
        <div class="code-box" style="margin-top:8px;"><pre>${esc(snippetJson)}</pre><button type="button" class="copy-btn sm" id="btnWizCopyMcp">复制</button></div>
      </details>` : ''}`;

    const btnMcpEnter = document.getElementById('btnWizMcpEnter');
    if (btnMcpEnter) btnMcpEnter.addEventListener('click', markGuideSeen);
    const btnSetup = document.getElementById('btnWizSetupMcp');
    if (btnSetup) {
      btnSetup.onclick = async () => {
        const targets = [...panel.querySelectorAll('input[data-wiz-mcp-target]:checked')].map(el => el.dataset.wizMcpTarget);
        if (!targets.length) return toast('先勾选一个软件', 'warn');
        btnSetup.disabled = true;
        try {
          const res = await apiPost('/api/agent-setup', { targets, dryRun: false });
          const n = (res.mcpConfigured?.length ?? 0) || (res.skillsInstalled?.length ?? 0);
          setStepMsg(`已接入 ${n} 个软件，重开它们后生效`, 'ok');
          await scanEnvironment({ silent: true });
        } catch (err) {
          setStepMsg(`接入失败：${err.message}`, 'bad');
          renderWizard();
        }
      };
    }
    const btnCopy = document.getElementById('btnWizCopyMcp');
    if (btnCopy) btnCopy.onclick = () => copyText(snippetJson, btnCopy);
  }

  // Wire header & wizard nav buttons
  const btnBackToBoard = document.getElementById('btnBackToBoard');
  if (btnBackToBoard) btnBackToBoard.addEventListener('click', markGuideSeen);
  document.getElementById('btnRunCheck').onclick = () => scanEnvironment();
  // --- CLI Quick Reference Blocks ---
  const cliSections = [
    { title: '开关和体检', code: 'soloyard up\nsoloyard install\nsoloyard doctor --smoke\nsoloyard upgrade' },
    { title: '任务', code: 'soloyard tasks list\nsoloyard tasks add --repo o/r --title "做什么" --note "怎样算做好"\nsoloyard tasks review --repo o/r --task 2 --accept\nsoloyard claim release o/r 2' },
    { title: '给项目加上任务表和检查规则（加项目时勾“顺便把项目准备好”也一样）', code: 'soloyard setup-repo <项目文件夹>' },
    { title: '加一台电脑', code: '# 在云服务器上\nsoloyard relay-node add <电脑名字>\n# 在新电脑上，粘贴上一步给出的那一行\nsoloyard join <地址> <密钥> --pc <电脑名字>' },
  ];
  const cliRoot = document.getElementById('cliBlocks');
  if (cliRoot) {
    cliRoot.innerHTML = cliSections.map(s =>
      `<div class="sub-box"><h3>${esc(s.title)}</h3><div class="code-box"><pre data-i18n>${esc(s.code)}</pre><button type="button" class="copy-btn sm" data-copy="${esc(s.code)}">复制</button></div></div>`
    ).join('');
    cliRoot.querySelectorAll('button[data-copy]').forEach(btn => {
      btn.onclick = () => copyText(btn.dataset.copy, btn);
    });
  }

  // --- FAQ live search ---
  const faqSearch = document.getElementById('faqSearch');
  if (faqSearch) {
    faqSearch.addEventListener('input', e => {
      const q = e.target.value.trim().toLowerCase();
      document.querySelectorAll('#faqTable tbody tr').forEach(tr => {
        tr.style.display = !q || tr.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    });
  }

  // --- Sidebar nav active link ---
  const navLinks = [...document.querySelectorAll('.guide-nav a')];
  navLinks.forEach(a => a.addEventListener('click', () => {
    navLinks.forEach(x => x.classList.remove('active'));
    a.classList.add('active');
  }));

  // The wizard and the manual are two views of one page: #manual and #sec-* links open the manual.
  function applyView() {
    const manual = location.hash === '#manual' || (location.hash.startsWith('#sec-') && location.hash !== '#sec-wizard');
    document.body.dataset.view = manual ? 'manual' : 'wizard';
    if (location.hash.startsWith('#sec-') && manual) document.querySelector(location.hash)?.scrollIntoView();
    else window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', applyView);
  applyView();

  // Initial auto-scan on load + live SSE / cross-tab synchronization
  renderWizard();
  scanEnvironment({ silent: true });

  let sseScanTimer = null;
  function scheduleSilentScan() {
    const active = document.activeElement;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return;
    if (Object.values(wiz.smokeBusy).some(Boolean)) return;
    clearTimeout(sseScanTimer);
    sseScanTimer = setTimeout(() => { scanEnvironment({ silent: true }); }, 400);
  }
  try {
    const es = new EventSource('/api/events');
    es.addEventListener('update', evt => {
      let payload = null;
      try { payload = JSON.parse(evt?.data || 'null'); } catch { /* ignore */ }
      if (!payload || ['config_updated', 'auth_updated', 'doctor', 'accounts_updated', 'signin_updated', 'fleet_updated', 'trigger_state'].includes(payload.type)) {
        scheduleSilentScan();
      }
    });
  } catch { /* ignore */ }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleSilentScan();
  });
  window.addEventListener('storage', e => {
    if (e.key === MODE_KEY || e.key === SKIP_KEY || e.key === THEME_KEY) {
      if (e.key === THEME_KEY) applyTheme(e.newValue || 'auto');
      else scheduleSilentScan();
    }
  });
})();
