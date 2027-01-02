// AI tools, account login, and environment settings for the selected computer.
function renderQuotaSummaryHtml(acct, signin, cliItem = null) {
  const parts = [];
  const label = acct?.accountLabel || cliItem?.localAuth?.accountLabel || '';
  if (label) parts.push(`<span>账号 <b>${esc(label)}</b></span>`);
  if (acct && (Number(acct.runsToday) > 0 || Number(acct.runsTotal) > 0)) {
    parts.push(`<span>今日 ${Number(acct.runsToday ?? 0)} / 累计 ${Number(acct.runsTotal ?? 0)} 次</span>`);
  }
  if (acct?.quota?.resetText) parts.push(`<span>${esc(acct.quota.resetText)}</span>`);
  if (acct?.coolingDown && acct?.cooldownUntil) {
    parts.push(`<span style="color:var(--warn);">暂停使用到 ${esc(fmtShortTime(acct.cooldownUntil))}</span>`);
  }
  if (signin) {
    const sTxt = signin.cliAuthReused ? '积分已同步'
      : signin.cliAuthSeparate ? '签到要另外登录'
      : (signin.status === 'already' || signin.status === 'success') ? '今日已签到'
      : signin.status === 'need_login' ? '签到待登录'
      : '签到待执行';
    const sClr = (signin.status === 'already' || signin.status === 'success' || signin.cliAuthReused) ? 'var(--ok)' : (signin.status === 'need_login' ? 'var(--warn)' : 'var(--muted)');
    parts.push(`<span style="color:${sClr};">${esc(sTxt)}</span>`);
  }
  return `${FleetQuota.block(acct)}<div class="stats" style="margin-top:3px;font-size:12px;">${parts.join('')}</div>`;
}

// Offered when the number cannot be read, or was not read so far.
function needsManualQuota(a, canRead) {
  return !canRead || a?.quotaSource === 'manual' || !FleetQuota.windowsOf(a).length;
}

function renderCliModalList() {
  const discEl = document.getElementById('cliDiscovered');
  const discovered = state.doctor?.discoveredClis ?? [];
  if (discEl) {
    if (discovered.length > 0) {
      discEl.style.display = 'flex';
      discEl.style.flexDirection = 'column';
      discEl.style.gap = '6px';
      discEl.innerHTML = `<div class="hint" style="font-weight:600;color:var(--warn);">这台电脑上还有这些 AI 工具没接入：</div>` +
        discovered.map((d, idx) =>
          `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--soft);border:1px solid var(--primary);border-radius:8px;padding:8px 10px;font-size:13px;">` +
          `<div><b>${esc(d.displayName)}</b> <span class="hint">(${esc(d.name)})</span>` +
          `<div class="hint">${esc(d.binary)}${d.version ? ` · ${esc(d.version)}` : ''}</div></div>` +
          `<div style="display:flex;gap:6px;">` +
          `<button type="button" class="sm primary" data-onboard-idx="${idx}">接入</button>` +
          `<button type="button" class="sm" data-tweak-idx="${idx}">改设置再接入</button>` +
          `</div></div>`
        ).join('');
      discEl.querySelectorAll('[data-onboard-idx]').forEach(btn => {
        btn.onclick = async () => {
          const item = discovered[Number(btn.dataset.onboardIdx)];
          if (!item) return;
          btn.disabled = true;
          btn.textContent = '接入中...';
          const res = await fetchWithTimeout(apiUrl('/api/config/adapter'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: item.name,
              displayName: item.displayName,
              binary: item.binary,
              protocol: item.protocol || 'cli',
              args: item.args,
            }),
          }, 30_000).then(async r => ({ ok: r.ok, data: await r.json() })).catch(e => ({ ok: false, data: { error: e.message } }));
          if (!res.ok) {
            btn.disabled = false;
            btn.textContent = '接入';
            return showBoxError('cliError', res.data.error || '接入失败');
          }
          if (res.data.doctor) state.doctor = res.data.doctor;
          renderCliModalList();
          render();
          showToast(`已接入 ${item.displayName}`);
        };
      });
      discEl.querySelectorAll('[data-tweak-idx]').forEach(btn => {
        btn.onclick = () => {
          const item = discovered[Number(btn.dataset.tweakIdx)];
          if (!item) return;
          document.getElementById('caName').value = item.name;
          document.getElementById('caDisplay').value = item.displayName;
          document.getElementById('caBin').value = item.binary;
          document.getElementById('caProtocol').value = item.protocol === 'acp' ? 'acp' : 'cli';
          document.getElementById('caArgs').value = (item.args || ['-p', '{prompt}']).join(' ');
          document.getElementById('cliAddDetails').open = true;
        };
      });
    } else {
      discEl.style.display = 'none';
      discEl.innerHTML = '';
    }
  }

  const el = document.getElementById('cliList');
  const node = realNode(state.activeNode);
  const all = state.doctor?.clis ?? [];
  const inUse = all.filter(c => c.installed && !c.disabled);
  const off = all.filter(c => c.disabled);
  const none = all.filter(c => !c.installed && !c.disabled);
  el.innerHTML = (inUse.length ? `<div class="acct-grid">${acctTiles(node, inUse)}</div>` : `<div class="hint">${all.length ? '这台电脑还没有能用的 AI 工具' : '还没有结果，点“重新检测”'}</div>`) +
    (off.length ? `<div class="hint">停用的</div><div class="acct-grid">${acctTiles(node, off)}</div>` : '') +
    (none.length ? `<div class="hint">没装的：${esc(none.map(c => c.displayName || c.name).join('、'))}</div>` : '');
  bindAcctTiles(el);
}

function editCustomCli(c) {
  if (c.protocol === 'webhook') return openGrokBotModal(state.activeNode, c);
  document.getElementById('caName').value = c.name;
  document.getElementById('caDisplay').value = c.displayName || c.name;
  document.getElementById('caBin').value = c.bin || c.name;
  document.getElementById('caProtocol').value = c.protocol === 'acp' ? 'acp' : 'cli';
  document.getElementById('caArgs').value = (Array.isArray(c.args) && c.args.length ? c.args : (c.protocol === 'acp' ? ['acp'] : ['-p', '{prompt}'])).join(' ');
  const det = document.getElementById('cliAddDetails');
  det.open = true;
  det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

let loginNode = 'local'; // the computer the login window is for
let activeCliLoginMode = ''; // 'input' | 'callback' | ''
let pendingAuthPopup = null;
let autoOpenedLoginUrls = new Set();

function closePendingAuthPopup() {
  if (pendingAuthPopup && !pendingAuthPopup.closed) {
    try { pendingAuthPopup.close(); } catch { /* ignore */ }
  }
  pendingAuthPopup = null;
}

function openPendingAuthTab(label = '授权') {
  closePendingAuthPopup();
  try {
    const w = window.open('about:blank', '_blank');
    if (w) {
      pendingAuthPopup = w;
      try {
        w.document.title = `正在打开 ${label} 授权页...`;
        w.document.body.innerHTML = `<div style="font-family:system-ui,sans-serif;padding:40px;text-align:center;color:#334155;"><h2>正在获取 ${esc(label)} 授权链接…</h2><p>请稍候，获取到链接后本页将自动跳转。</p></div>`;
      } catch { /* ignore */ }
    }
    return w;
  } catch {
    return null;
  }
}

function navigateAuthPopup(url) {
  if (!url || !/^https:\/\//i.test(url)) return false;
  if (autoOpenedLoginUrls.has(url)) return true;
  autoOpenedLoginUrls.add(url);
  if (pendingAuthPopup && !pendingAuthPopup.closed) {
    try {
      const w = pendingAuthPopup;
      pendingAuthPopup = null;
      w.opener = null;
      w.location.replace(url);
      w.focus?.();
      return true;
    } catch {
      pendingAuthPopup = null;
    }
  }
  try {
    const w = window.open(url, '_blank', 'noopener');
    return Boolean(w);
  } catch {
    return false;
  }
}

function stopCliLoginPoll() {
  if (cliLoginPollTimer) { clearInterval(cliLoginPollTimer); cliLoginPollTimer = null; }
}

function closeCliLoginModal() {
  stopCliLoginPoll();
  closePendingAuthPopup();
  fetch(apiUrl('/api/config/adapter/login/cancel', loginNode), { method: 'POST' }).catch(() => {});
  const modal = document.getElementById('cliLoginModal');
  if (modal?.open) modal.close();
}

function renderCliLoginKeys(cli) {
  const keysWrap = document.getElementById('clmConfiguredKeys');
  const configured = cli?.loginMeta?.configuredKeys ?? [];
  keysWrap.innerHTML = configured.length
    ? configured.map(k => `<span class="pill ok">${esc(k)} <button type="button" style="border:none;background:transparent;padding:0 2px;cursor:pointer;color:inherit;" data-rm-env="${esc(k)}">×</button></span>`).join('')
    : '<span class="hint">还没填过密钥</span>';
  keysWrap.querySelectorAll('[data-rm-env]').forEach(btn => {
    btn.onclick = async () => {
      const k = btn.dataset.rmEnv;
      const res = await fetch(apiUrl('/api/config/adapter/env', loginNode), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: cli.name, env: { [k]: '' } }),
      }).then(async r => ({ ok: r.ok, data: await r.json() }));
      if (!res.ok) return showBoxError('clmError', res.data.error || '移除失败');
      setNodeDoctor(loginNode, res.data.doctor);
      const fresh = nodeClis(loginNode).find(x => x.name === cli.name);
      renderCliLoginKeys(fresh || cli);
      refreshAcctLists();
      showToast(`已移除密钥 ${k}`);
    };
  });

  const sel = document.getElementById('clmKeySelect');
  const suggested = cli?.loginMeta?.envKeys ?? [];
  const opts = [...new Set([...suggested, 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])];
  sel.innerHTML = opts.map(k => `<option value="${esc(k)}">${esc(k)}</option>`).join('') +
    `<option value="__CUSTOM__">别的名字...</option>`;
  document.getElementById('clmCustomKeyWrap').style.display = 'none';
}

function renderCliLoginSnapshot(snap) {
  const statusBox = document.getElementById('clmStatusBox');
  const qrBox = document.getElementById('clmQrBox');
  const urlsEl = document.getElementById('clmUrls');
  const codeBox = document.getElementById('clmCodeBox');
  const outEl = document.getElementById('clmOutput');
  const cancelBtn = document.getElementById('clmCancelBtn');

  if (snap.state === 'running') {
    cancelBtn.style.display = 'inline-flex';
    if (snap.qrDataUrl) {
      closePendingAuthPopup();
      statusBox.innerHTML = '<div class="banner"><div>用手机扫码，扫完这里会自动更新</div></div>';
    } else if (snap.urls && snap.urls.length > 0) {
      const opened = navigateAuthPopup(snap.urls[0]);
      statusBox.innerHTML = opened
        ? `<div class="banner"><div>已打开登录页，${snap.userCode ? '把下面的验证码填进去，再' : '在那边'}点同意；没弹出来就点下面的链接</div></div>`
        : '<div class="banner"><div>浏览器拦了弹窗，点下面的“打开登录页”</div></div>';
    } else {
      statusBox.innerHTML = '<div class="banner"><div>正在准备登录页，好了会自动弹出...</div></div>';
    }
  } else if (snap.state === 'success') {
    closePendingAuthPopup();
    cancelBtn.style.display = 'none';
    const k = snap.check;
    statusBox.innerHTML = !k || k.state === 'testing'
      ? '<div class="banner ok"><div>登录成功，正在自动测试，一般 5～20 秒。可以先关掉窗口</div></div>'
      : k.state === 'ok' && k.kind === 'ready_code'
        ? '<div class="banner ok"><div>都好了：登录成功，测试通过，能写代码。第一次还会在后台自查 1～5 分钟，不用等</div></div>'
        : `<div class="banner ${k.state === 'ok' ? '' : 'bad'}"><div>登录成功，但${k.state === 'ok' ? '它只能聊天，写不了文件' : `测试没通过：${esc([k.conclusion, k.action].filter(Boolean).join('。'))}`}</div>${k.state === 'ok' ? '' : FleetHelp.buttons({ error: k.conclusion, cli: snap.name })}</div>`;
  } else if (snap.state === 'error') {
    closePendingAuthPopup();
    cancelBtn.style.display = 'none';
    statusBox.innerHTML = `<div class="banner bad"><div>${/error sending request|ENOTFOUND|ETIMEDOUT|ECONNRE|timed? ?out|fetch failed/i.test(snap.output ?? '') ? `${esc(nodeName(loginNode))} 连不上登录要用的网站。等一会再点“开始登录”；一直不行就看看它的网络或代理。` : `没登录成。复制下面的命令，到 ${esc(nodeName(loginNode))} 的终端里运行试试。`}</div></div>`;
  } else {
    closePendingAuthPopup();
    cancelBtn.style.display = 'none';
    statusBox.innerHTML = '';
  }

  if (snap.qrDataUrl && snap.state === 'running') {
    qrBox.style.display = 'block';
    qrBox.innerHTML = `<div style="display:inline-flex;flex-direction:column;align-items:center;gap:8px;background:#fff;padding:12px;border-radius:12px;border:1px solid var(--border);">` +
      `<img src="${esc(snap.qrDataUrl)}" alt="登录二维码" style="width:220px;height:220px;object-fit:contain;" />` +
      `</div><div class="hint" style="margin-top:6px;">请使用手机 App 扫码登录（扫码完成后此处会自动提示成功）</div>`;
  } else {
    qrBox.style.display = 'none';
    qrBox.innerHTML = '';
  }

  urlsEl.innerHTML = (snap.urls || []).map(u =>
    `<a class="btn-link" href="${esc(u)}" target="_blank" rel="noopener">打开登录页</a>`
  ).join('');

  if (snap.userCode && snap.state === 'running') {
    codeBox.style.display = 'block';
    codeBox.innerHTML = `<div class="code-box"><span class="code-val">${esc(snap.userCode)}</span><button type="button" class="sm" id="clmCopyCodeBtn">复制验证码</button></div>`;
    document.getElementById('clmCopyCodeBtn').onclick = async () => {
      const ok = await copyCmd(snap.userCode);
      showToast(ok ? '已复制验证码' : '复制失败', ok ? 'ok' : 'warn');
    };
  } else {
    codeBox.style.display = 'none';
    codeBox.innerHTML = '';
  }

  const backBox = document.getElementById('clmBackBox');
  const backInput = document.getElementById('clmBackUrl');
  const wantInput = Boolean(snap.needsInput);
  const away = !wantInput && Boolean(snap.needsCallback) && loginNode !== 'local';
  backBox.style.display = (wantInput || away) ? 'block' : 'none';
  if (wantInput) {
    activeCliLoginMode = 'input';
    document.getElementById('clmBackHint').textContent =
      '在打开的网页里点同意后，把页面给的授权码（或完整回调网址）粘贴到这里：';
    backInput.placeholder = '粘贴授权码（如 4/0A...）或回调网址';
  } else if (away) {
    activeCliLoginMode = 'callback';
    document.getElementById('clmBackHint').textContent =
      `点同意后，网页会显示打不开，这是正常的：把那一页地址栏里的整个网址粘到这里，交给 ${nodeName(loginNode)}。`;
    backInput.placeholder = 'http://127.0.0.1:…';
  } else {
    activeCliLoginMode = '';
    backInput.value = '';
  }

  if (snap.output) {
    outEl.style.display = 'block';
    outEl.textContent = snap.output;
  } else {
    outEl.style.display = 'none';
  }
}

async function triggerCliLoginStart(cli) {
  if (!cli) return;
  showBoxError('clmError', '');
  autoOpenedLoginUrls = new Set();
  if (cli.loginMeta?.loginMode !== 'qr' && cli.loginMeta?.canWebLogin !== false) {
    openPendingAuthTab(cli.displayName || cli.name);
  }
  const btn = document.getElementById('clmStartBtn');
  btn.disabled = true;
  btn.textContent = '启动中...';
  try {
    const res = await fetch(apiUrl('/api/config/adapter/login/start', loginNode), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: cli.name, accountId: activeCliLoginAccountId || 'default' }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) {
      closePendingAuthPopup();
      return showBoxError('clmError', res.data.error || '无法启动登录');
    }
    renderCliLoginSnapshot(res.data);
    stopCliLoginPoll();
    const goingOn = st => st.state === 'running' || (st.state === 'success' && st.check?.state === 'testing');
    if (goingOn(res.data)) {
      cliLoginPollTimer = setInterval(async () => {
        const st = await fetch(apiUrl('/api/config/adapter/login/status', loginNode)).then(r => r.json()).catch(() => null);
        if (!st) return;
        renderCliLoginSnapshot(st);
        if (!goingOn(st)) {
          stopCliLoginPoll();
          if (st.state === 'success') {
            setNodeDoctor(loginNode, await fetch(apiUrl('/api/doctor?refresh=1', loginNode)).then(r => (r.ok ? r.json() : null)).catch(() => null));
            refreshAcctLists();
            loadAccountWindow();
          }
        }
      }, 1500);
    } else if (res.data.state === 'success') {
      setNodeDoctor(loginNode, await fetch(apiUrl('/api/doctor?refresh=1', loginNode)).then(r => (r.ok ? r.json() : null)).catch(() => null));
      refreshAcctLists();
    }
  } catch (err) {
    closePendingAuthPopup();
    showBoxError('clmError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始登录';
  }
}

function openCliLoginModal(cliName, { autoStart = false, accountId = 'default', accountLabel = '', node = state.activeNode } = {}) {
  const hook = nodeClis(realNode(node)).find(c => c.name === cliName && c.protocol === 'webhook');
  if (hook) return openGrokBotModal(node, hook);
  loginNode = realNode(node);
  const cli = nodeClis(loginNode).find(x => x.name === cliName);
  if (!cli) return;
  stopCliLoginPoll();
  closePendingAuthPopup();
  activeCliLoginTarget = cliName;
  activeCliLoginAccountId = String(accountId || 'default');
  showBoxError('clmError', '');
  const acctSuffix = activeCliLoginAccountId !== 'default' ? ` · 账号：${accountLabel || activeCliLoginAccountId}` : '';
  document.getElementById('clmTitle').textContent = `登录 ${cli.displayName || cli.name}${acctSuffix}`;
  const reuseBox = document.getElementById('clmLocalReuseBox');
  if (reuseBox) {
    if (activeCliLoginAccountId === 'default' && cli.localAuth?.detected && cli.lastSmoke?.kind !== 'need_login') {
      reuseBox.style.display = 'flex';
      reuseBox.innerHTML = `<span>${esc(cli.localAuth.label)}，不用再登录。</span>` +
        `<button type="button" class="sm primary" id="clmReuseSmokeBtn">测试能不能用</button>`;
      document.getElementById('clmReuseSmokeBtn').onclick = () => {
        document.getElementById('cliLoginModal').close();
        openAccountWindow(loginNode, cli.name, 'default').then(() => doAccount('test'));
      };
    } else {
      reuseBox.style.display = 'none';
      reuseBox.innerHTML = '';
    }
  }
  document.getElementById('clmWebSection').style.display = cli.loginMeta?.canWebLogin === false ? 'none' : 'block';
  const cmd = cli.loginMeta?.loginCommand || '';
  const cmdSec = document.getElementById('clmCmdSection');
  if (cmd) {
    cmdSec.style.display = 'flex';
    document.getElementById('clmCmdText').textContent = cmd;
    document.getElementById('clmCmdHint').textContent = `也可以在 ${nodeName(loginNode)} 的终端里运行：`;
  } else {
    cmdSec.style.display = 'none';
  }
  renderCliLoginSnapshot({ state: 'idle', urls: [], userCode: null, qrDataUrl: null, output: '' });
  renderCliLoginKeys(cli);
  const envDet = document.getElementById('clmEnvDetails');
  if (envDet) {
    envDet.open = (cli.loginMeta?.envKeys?.length ?? 0) > 0 || (cli.loginMeta?.configuredKeys?.length ?? 0) > 0 || cli.loginMeta?.canWebLogin === false;
  }
  document.getElementById('clmKeyVal').value = '';
  document.getElementById('cliLoginModal').showModal();
  if (autoStart && cli.loginMeta?.canWebLogin !== false) {
    triggerCliLoginStart(cli);
  }
}

document.getElementById('clmKeySelect').onchange = e => {
  document.getElementById('clmCustomKeyWrap').style.display = e.target.value === '__CUSTOM__' ? 'block' : 'none';
};

document.getElementById('clmCopyCmd').onclick = async () => {
  const ok = await copyCmd(document.getElementById('clmCmdText').textContent);
  showToast(ok ? '已复制，粘贴到终端里运行' : '复制失败', ok ? 'ok' : 'warn');
};

document.getElementById('clmStartBtn').onclick = () => {
  const cli = nodeClis(loginNode).find(x => x.name === activeCliLoginTarget);
  if (cli) triggerCliLoginStart(cli);
};

document.getElementById('clmBackSend').onclick = e => {
  showBoxError('clmError', '');
  const val = document.getElementById('clmBackUrl').value;
  return withBusy(e.currentTarget, '正在交过去...', async () => {
    if (activeCliLoginMode === 'input') {
      await postJson(apiUrl('/api/config/adapter/login/input', loginNode), { input: val });
    } else {
      await postJson(apiUrl('/api/config/adapter/login/callback', loginNode), { url: val });
    }
    document.getElementById('clmBackUrl').value = '';
    showToast('交过去了，等它确认');
  }, 'clmError');
};

document.getElementById('clmBackUrl').onkeydown = e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('clmBackSend').click();
  }
};

document.getElementById('clmCancelBtn').onclick = async () => {
  stopCliLoginPoll();
  closePendingAuthPopup();
  await fetch(apiUrl('/api/config/adapter/login/cancel', loginNode), { method: 'POST' }).catch(() => {});
  renderCliLoginSnapshot({ state: 'idle', urls: [], userCode: null, output: '' });
};

document.getElementById('clmKeySave').onclick = async () => {
  if (!activeCliLoginTarget) return;
  showBoxError('clmError', '');
  const sel = document.getElementById('clmKeySelect').value;
  const key = sel === '__CUSTOM__' ? document.getElementById('clmCustomKeyName').value.trim().toUpperCase() : sel;
  const val = document.getElementById('clmKeyVal').value.trim();
  if (!key) return showBoxError('clmError', '先选或填密钥的名字');
  if (!val) return showBoxError('clmError', '先粘贴密钥');
  const btn = document.getElementById('clmKeySave');
  btn.disabled = true;
  try {
    const res = await fetch(apiUrl('/api/config/adapter/env', loginNode), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: activeCliLoginTarget, accountId: activeCliLoginAccountId || 'default', env: { [key]: val } }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('clmError', res.data.error || '保存密钥失败');
    document.getElementById('clmKeyVal').value = '';
    setNodeDoctor(loginNode, res.data.doctor);
    const fresh = nodeClis(loginNode).find(x => x.name === activeCliLoginTarget);
    renderCliLoginKeys(fresh);
    refreshAcctLists();
    showToast(`已保存 ${key}`);
  } catch (err) {
    showBoxError('clmError', err.message);
  } finally {
    btn.disabled = false;
  }
};

// Basic tools, and what each AI found out about itself on this computer.
let envPollTimer = null;
async function loadEnvironment(post = null) {
  const node = state.activeNode;
  clearTimeout(envPollTimer);
  try {
    const url = apiUrl(`/api/environment${post?.path ?? ''}`, node);
    const data = post ? await postJson(url, post.body) : await fetch(url).then(async r => (r.ok ? r.json() : null));
    if (node !== state.activeNode) return;
    const finished = state.environment?.installingCli && !data?.installingCli;
    state.environment = data;
    if (finished) {
      const doc = await fetch(apiUrl('/api/doctor', node)).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (doc && node === state.activeNode) { state.doctor = doc; render(); }
    }
  } catch (err) {
    if (post) showBoxError('cliError', err.message);
  }
  renderEnvironment();
  if (!document.getElementById('cliModal').open) return;
  const env = state.environment;
  if (env?.installing || env?.installingCli || env?.running || env?.waiting?.length) envPollTimer = setTimeout(() => loadEnvironment(), 3000);
}

function selfCheckHtml(name, env = state.environment) {
  if (!env) return '';
  if (env.running === name) return '<div class="hint">正在自查，约 1～5 分钟...</div>';
  if (env.waiting.includes(name)) return '<div class="hint">排队等自查</div>';
  const r = env.reports[name];
  if (!r) return '';
  if (!r.ok) return `<div class="hint" style="color:var(--warn);">自查没做成：${esc(r.error)}${r.action ? `。${esc(r.action)}` : ''}${FleetHelp.buttons({ error: `自查没做成：${r.error}`, cli: name, where: 'AI 工具 · 自查' })}</div>`;
  const by = v => Object.entries(r.abilities).filter(([, x]) => x === v).map(([k]) => env.abilityLabels[k]).join('、');
  const rows = [
    ['缺', r.missing.map(m => `${m.name}（${m.why}）`).join('；')],
    ['被挡住', r.blocked.join('；')],
    ['技能', r.skills.join('、')],
    ['桌面软件', r.desktopApps.map(a => `${a.name} ${a.version}`.trim()).join('、')],
    ['模型', r.model],
  ].filter(([, v]) => v);
  return `<div class="hint">能：${esc(by('yes'))}${by('no') ? ` · 不能：${esc(by('no'))}` : ''}${by('untested') ? ` · 没试：${esc(by('untested'))}` : ''}</div>` +
    `<details class="self-report"><summary>自查结果${r.missing.length ? `（缺 ${r.missing.length} 样）` : ''}</summary>` +
    `<div class="hint">${esc(r.summary)}（${esc(fmtLocalTime(r.checkedAt))}）</div>` +
    rows.map(([k, v]) => `<div class="hint"><b>${k}：</b>${esc(v)}</div>`).join('') + '</details>';
}

function renderEnvironment() {
  const box = document.getElementById('envBox');
  const env = state.environment;
  if (!env) { box.innerHTML = ''; return; }
  const missing = env.base.items.filter(i => !i.ok);
  const auto = missing.filter(i => i.auto);
  const busy = Boolean(env.running || env.waiting.length);
  const failed = env.installFailed.map(f => `<div class="hint" style="color:var(--bad);">没装上 ${esc(f.label)}：${esc(f.error)}${f.command ? `。可以手动装：<code>${esc(f.command)}</code>` : ''}${FleetHelp.buttons({ error: `没装上 ${f.label}：${f.error}`, where: 'AI 工具 · 基础工具' })}</div>`).join('');
  const lacking = (env.recommended ?? []).map(r => r.label).join('、');
  const cliRows = `<div class="env-row"><div><b>插件</b><div class="hint">${lacking ? `${esc(lacking)} 还缺命令行，装了才能自动接活` : '装命令行、读额度，要哪个开哪个'}</div></div>` +
    `<button type="button" class="sm ${lacking ? 'primary' : ''}" data-open-plugins>${env.installingCli ? '正在装...' : lacking ? '去装' : '选功能'}</button></div>`;
  const otherRows = otherNodesLackingClis().map(n => `<div class="env-row"><div><b>${esc(n.name)} 还缺命令行</b><div class="hint">${esc(n.doctor.recommendedClis.map(r => r.label).join('、'))}</div></div>` +
    `<button type="button" class="sm primary" data-clis-node="${esc(n.id)}">去 ${esc(n.name)} 装</button></div>`).join('');
  box.innerHTML = `<div class="env-row"><div><b>基础工具</b> ` +
    (missing.length
      ? missing.map(i => `<div class="hint">缺 ${esc(i.label)}：${esc(i.why)}${i.auto ? `（约 ${i.sizeMb}MB，${esc(i.source)}）` : i.command ? `，要手动装：<code>${esc(i.command)}</code>` : ''}</div>`).join('')
      : '<span class="hint">都装好了</span>') + failed + '</div>' +
    (auto.length ? `<button type="button" class="sm primary" id="envInstall" ${env.installing ? 'disabled' : ''}>${env.installing ? '正在装...' : `补上 ${auto.length} 样`}</button>` : '') +
    `</div>${cliRows}${otherRows}` +
    `<div class="env-row"><div><b>Grok Bot</b><div class="hint">通过网址接活，每个 Bot 只接一次</div></div><button type="button" class="sm" data-connect-grokbot>添加 Bot</button></div>` +
    `<div class="env-row"><div><b>让 AI 自查</b><div class="hint">每个 AI 自己试一遍能做什么、缺什么，花一点额度</div></div>` +
    `<button type="button" class="sm" id="envCheck" ${busy || !env.clis.length ? 'disabled' : ''}>${busy ? `正在查 ${esc(cliLabel(env.running || env.waiting[0]))}` : '全部自查'}</button></div>`;
  bindCliNodeButtons(box);
  box.querySelectorAll('[data-connect-grokbot]').forEach(b => { b.onclick = openGrokBotModal; });
  box.querySelector('[data-open-plugins]').onclick = () => openPluginsModal();
  if (auto.length) document.getElementById('envInstall').onclick = () => loadEnvironment({ path: '/install', body: {} });
  document.getElementById('envCheck').onclick = () => loadEnvironment({ path: '/self-check', body: {} });
  renderCliModalList();
}

let pluginsView = null;
function openPluginsModal() {
  const node = realNode(state.activeNode);
  pluginsView?.stop();
  document.getElementById('pluginsNode').textContent = `· ${nodeName(node)}`;
  const modal = document.getElementById('pluginsModal');
  if (!modal.open) modal.showModal();
  pluginsView = FleetPlugins.mount(document.getElementById('pluginsBox'), {
    url: p => apiUrl(p, node),
    toast: showToast,
    onChange: () => { refresh(); if (document.getElementById('cliModal').open) loadEnvironment(); },
    restart: () => restartService({ reload: node === 'local', targetNode: node }),
    hasPage: id => id !== 'signin' || Boolean(document.getElementById('btnSigninMenu')),
  });
}
document.getElementById('pluginsModal').addEventListener('close', () => pluginsView?.stop());

// GitHub's own allowance: dollars for automatic checks, and calls to its API.
const ghQuotas = new Map(); // node -> { at, data, error }
const usd = n => `$${Number(n).toFixed(2)}`;
async function loadGhQuota(node = realNode(state.activeNode), { force = false } = {}) {
  const had = ghQuotas.get(node);
  if (!force && had && Date.now() - had.at < 10 * 60_000) return;
  ghQuotas.set(node, { ...had, at: Date.now() });
  try {
    const res = await fetchWithTimeout(apiUrl(`/api/github/quota${force ? '?refresh=1' : ''}`, node), {}, 20_000);
    const data = await res.json();
    if (!res.ok) throw new Error(res.status === 404 ? '这台电脑的版本太旧，先更新它' : data.error);
    ghQuotas.set(node, { at: Date.now(), data });
  } catch (err) {
    ghQuotas.set(node, { ...had, at: Date.now(), error: err.message || '没读到' });
  }
  renderGhQuota();
  render();
}

function ghQuotaChip(node) {
  const q = ghQuotas.get(node)?.data;
  if (!q?.loggedIn || usesGithub() === false) return '';
  const left = q.actions?.remaining;
  const text = left !== undefined && left !== null ? `GitHub 剩 ${usd(left)}` : q.needPermission ? 'GitHub 额度' : '';
  return text && `<button type="button" class="sm" id="btnGhQuota" onclick="openGithubModal()">${esc(text)}</button>`;
}

function renderGhQuota() {
  const box = document.getElementById('ghQuotaBox');
  const hit = ghQuotas.get(realNode(state.activeNode));
  const q = hit?.data;
  const a = q?.actions;
  const rows = [];
  if (a) {
    rows.push(`<div class="env-row"><div><b>自动检查</b> 这个月${a.limit === null ? `用了 ${usd(a.used)}` : `剩 ${usd(a.remaining)} / ${usd(a.limit)}`}` +
      `<div class="hint">跑了 ${a.minutes} 分钟。只有私有项目会用掉它，公开项目不算${a.paid > 0 ? `。另外要付 ${usd(a.paid)}` : ''}</div>` +
      (a.byRepo.length ? `<details><summary class="hint">哪个项目用的</summary>${a.byRepo.map(r => `<div class="hint">${esc(r.repo)}：${usd(r.usd)}</div>`).join('')}</details>` : '') + '</div></div>');
  } else if (q?.needPermission) {
    rows.push(q.source === 'gh'
      ? '<div class="env-row"><div><b>自动检查的额度</b><div class="hint">看账单要多给一个 GitHub 权限（user）。它也能看和改你的 GitHub 个人资料；这里只拿来读账单</div></div><button type="button" class="sm primary" id="ghBillingBtn">去 GitHub 同意</button></div>'
      : '<div class="env-row"><div><b>自动检查的额度</b><div class="hint">这台电脑的 GitHub 登录看不了账单，去 GitHub 网页看</div></div><a class="btn-link" href="https://github.com/settings/billing" target="_blank" rel="noopener">打开账单</a></div>');
  }
  if (q?.calls) rows.push(`<div class="env-row"><div><b>接口调用</b> 剩 ${q.calls.remaining} / ${q.calls.limit} 次<div class="hint">${esc(fmtLocalTime(q.calls.resetAt))} 重新算</div></div></div>`);
  if (hit?.error) rows.push(`<div class="hint" style="color:var(--bad);">额度没读到：${esc(hit.error)}</div>`);
  box.innerHTML = `${rows.join('') || '<div class="hint">正在读额度...</div>'}<div id="ghBillingCode"></div>`;
  const btn = document.getElementById('ghBillingBtn');
  if (btn) btn.onclick = askGhBilling;
}

let ghBillingTimer = null;
async function askGhBilling() {
  const node = realNode(state.activeNode);
  const btn = document.getElementById('ghBillingBtn');
  btn.disabled = true;
  showBoxError('ghError', '');
  openPendingAuthTab('GitHub');
  try {
    const out = await postJson(apiUrl('/api/github/login/start', node), { billing: true });
    copyCmd(out.userCode).catch(() => false);
    const opened = navigateAuthPopup(out.verificationUri);
    document.getElementById('ghBillingCode').innerHTML = `<div class="code-box"><span class="code-val">${esc(out.userCode)}</span></div><div class="hint">验证码已复制。${opened ? '在弹出的 GitHub 页面里粘贴，再点同意' : `<a href="${esc(out.verificationUri)}" target="_blank" rel="noopener">打开 GitHub 授权页</a>，粘贴验证码，再点同意`}</div>`;
    clearInterval(ghBillingTimer);
    ghBillingTimer = setInterval(async () => {
      const st = await fetch(apiUrl('/api/github/status', node)).then(r => r.json()).catch(() => null);
      const s = st?.activeLogin?.state;
      if (s !== 'success' && s !== 'error') return;
      clearInterval(ghBillingTimer);
      closePendingAuthPopup();
      if (s === 'error') showBoxError('ghError', st.activeLogin.error || '没授权成');
      await loadGhQuota(node, { force: true });
    }, 2500);
  } catch (err) {
    closePendingAuthPopup();
    btn.disabled = false;
    showBoxError('ghError', err.message);
  }
}

// Other computers whose apps still lack a command line, with a button that opens the right window.
function otherNodesLackingClis() {
  const here = state.activeNode === 'ALL' ? 'local' : state.activeNode;
  return (state.fleet?.nodes ?? []).filter(n => n.online && n.id !== here && n.doctor?.recommendedClis?.length);
}

function bindCliNodeButtons(root) {
  root.querySelectorAll('[data-clis-node]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      btn.disabled = true;
      await switchNode(btn.dataset.clisNode);
      openCliModal();
    };
  });
}

function openCliModal() {
  showBoxError('cliError', '');
  state.environment = null;
  document.getElementById('envBox').innerHTML = '';
  setTimeout(() => loadEnvironment(), 0);
  const box = document.getElementById('cliSmokeResult');
  if (box) { box.style.display = 'none'; box.innerHTML = ''; }
  renderCliModalList();
  const modal = document.getElementById('cliModal');
  if (!modal.open) modal.showModal();
}

async function deleteCustomCli(name, node = realNode(state.activeNode)) {
  const projects = node === realNode(state.activeNode) ? state.config?.projects : (state.fleet?.nodes ?? []).find(n => n.id === node)?.projects;
  const users = [...new Set((projects ?? []).flatMap(p => (p.roles ?? []).filter(x => x.cli === name).map(x => x.id)))];
  if (!await askConfirm(`删除 ${cliLabel(name)}？`, `只是不再用它，软件不会卸载。${users.length ? `用它的岗位 ${users.join('、')} 会接不了活，要换成别的工具。` : ''}`, { okText: '删除', danger: true })) return false;
  const done = await withBusy(document.querySelector('[data-acct-do="delete"]'), '正在删除...', async () => {
    setNodeDoctor(node, (await postJson(apiUrl(`/api/config/adapter?name=${encodeURIComponent(name)}`, node), undefined, 'DELETE')).doctor);
    return true;
  }, 'acctError');
  if (!done) return false;
  refreshAcctLists();
  showToast('已删除');
  return true;
}

document.getElementById('cliSmokeAll').onclick = async () => {
  const targets = (state.doctor?.clis ?? []).filter(c => c.installed && !c.disabled);
  if (!targets.length) return showToast('没有能测试的 AI 工具', 'warn');
  const btn = document.getElementById('cliSmokeAll');
  const box = document.getElementById('cliSmokeResult');
  btn.disabled = true;
  box.style.display = 'block';
  const summary = [];
  try {
    let nextIdx = 0;
    let doneCount = 0;
    const workers = Array.from({ length: Math.min(3, targets.length) }, async () => {
      while (nextIdx < targets.length) {
        const idx = nextIdx++;
        const t = targets[idx];
        btn.textContent = `测试中 (${doneCount}/${targets.length})...`;
        box.innerHTML = `<div class="banner"><div>正在并行测试 ${targets.length} 个工具（已完成 ${doneCount}/${targets.length}），最新：<b>${esc(t.displayName || t.name)}</b>...</div></div>`;
        const res = await fetchWithTimeout(apiUrl('/api/config/adapter/smoke'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: t.name }),
        }, 110_000).then(async r => ({ ok: r.ok, data: await r.json() })).catch(e => ({ ok: false, data: { error: e.message } }));
        doneCount += 1;
        if (res.ok && res.data.result) {
          const r = res.data.result;
          summary[idx] = `${r.displayName}: ${r.label || (r.ok ? '通过' : '失败')}`;
          if (res.data.doctor) {
            state.doctor = res.data.doctor;
            renderCliModalList();
            render();
          }
        } else {
          summary[idx] = `${t.displayName || t.name}: 请求失败`;
        }
        btn.textContent = `测试中 (${doneCount}/${targets.length})...`;
      }
    });
    await Promise.all(workers);
    box.innerHTML = `<div class="banner ok"><div>都测完了：${esc(summary.filter(Boolean).join(' · '))}</div></div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '全部测试';
  }
};

document.getElementById('cliRescan').onclick = e => withBusy(e.currentTarget, '正在重新检测...', async () => {
  const res = await fetchWithTimeout(apiUrl('/api/doctor?refresh=1'), {}, 30_000);
  if (!res.ok) throw new Error('没检测成，再试一次');
  state.doctor = await res.json();
  renderCliModalList();
  render();
  showToast('检测完了');
});

document.getElementById('caSave').onclick = async () => {
  showBoxError('cliError', '');
  const payload = {
    name: document.getElementById('caName').value.trim(),
    displayName: document.getElementById('caDisplay').value.trim(),
    binary: document.getElementById('caBin').value.trim(),
    protocol: document.getElementById('caProtocol').value,
    args: document.getElementById('caArgs').value.trim(),
  };
  const btn = document.getElementById('caSave');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const res = await fetch(apiUrl('/api/config/adapter'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('cliError', res.data.error || '保存失败');
    if (res.data.doctor) state.doctor = res.data.doctor;
    document.getElementById('caName').value = '';
    document.getElementById('caDisplay').value = '';
    document.getElementById('caBin').value = '';
    document.getElementById('caProtocol').value = 'cli';
    renderCliModalList();
    render();
    showToast(`已添加 ${res.data.adapter.displayName || res.data.adapter.name}`);
    document.getElementById('cliAddDetails').open = false;
  } catch (err) {
    showBoxError('cliError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存';
  }
};
