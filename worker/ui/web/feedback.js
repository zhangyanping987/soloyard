// Every error gets a way forward: jump straight to the window that solves it, or hand it to an AI.
// Shared by the console and the setup wizard; the console plugs in `go`, elsewhere jumps open the console.
window.FleetHelp = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TARGETS = {
    login: '去登录', github: '去登录 GitHub', tools: '打开 AI 工具', accounts: '看账号与额度', signin: '打开每日签到',
    relay: '看通知连接', peers: '看电脑连接', upgrade: '去更新', project: '打开项目设置', prepare: '准备好这个项目', mergehere: '改由这台电脑合并', gc: '清理旧日志', security: '去改隔离设置', resync: '登录好了，再试一次', restart: '重启',
  };
  const BY_CODE = {
    webhook_duplicate: 'tools', cli_login: 'login', cli_version: 'tools', cli_cooldown: 'tools', quota_low: 'accounts', account_autofailover: 'accounts',
    signin_need_login: 'signin', signin_consecutive_failures: 'signin', node_offline: 'peers', disk_low: 'gc', sandbox_unavailable: 'security', project_not_ready: 'prepare', github_not_running: 'mergehere', merge_waiting: 'mergehere', merge_cannot_test: 'project', github_login_locked: 'resync', restart_needed: 'restart', task_source_unsupported: 'project',
  };
  const BY_TEXT = [
    [/github/i, /登录|授权|权限|令牌|token/i, 'github'],
    [/额度|积分/, /用完|受限|不足|不够/, 'accounts'],
    [/登录|登陆/, /没|未|过期|失效|重新|先/, 'login'],
    [/云服务器|通知/, /连不上|断|没连/, 'relay'],
    [/连不上|没有这台电脑|配对/, /./, 'peers'],
    [/没装|未安装|尚未安装|没有能用的 AI|没有这个能用的/, /./, 'tools'],
    [/版本/, /旧|不匹配|更新/, 'upgrade'],
  ];
  // Telling someone to fill in a field needs no AI.
  const INPUT_HINT = /^(请|先|还没(填|选|写)|至少|代号只能|没有选|要选|填|选)/;

  let go = (target, { cli = '', node = '', repo = '' } = {}) => {
    location.href = `/?board=1#go=${encodeURIComponent(target)}&${new URLSearchParams({ cli, node, repo })}`;
  };
  let whereAmI = () => ({ node: 'local', where: '安装向导' });
  let lastFailed = null;
  let items = [];
  let timer = null;
  let openId = null;

  function jumpFor({ error = '', code = '', cli = '' }) {
    const [kind, arg] = String(code).split(':');
    const target = BY_CODE[kind] ?? BY_TEXT.find(([a, b]) => a.test(error) && b.test(error))?.[2] ?? '';
    return target ? { target, cli: cli || (kind.startsWith('cli_') ? arg ?? '' : '') } : null;
  }

  function goButton(target, data = {}) {
    if (!TARGETS[target]) return '';
    return `<button type="button" class="sm" data-help-go="${esc(JSON.stringify({ target, ...data }))}">${TARGETS[target]}</button>`;
  }

  function buttons(problem) {
    const error = String(problem.error ?? '').trim();
    if (!error || INPUT_HINT.test(error)) return '';
    const jump = jumpFor(problem);
    return `<span class="help-btns">${jump ? goButton(jump.target, { cli: jump.cli, node: problem.node, repo: problem.repo }) : ''}` +
      `<button type="button" class="sm" data-help-ai="${esc(JSON.stringify(problem))}">让 AI 处理</button></span>`;
  }

  const ALL = '/api/feedback?all=1';
  async function call(path, body) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), body ? 45_000 : 15_000);
    try {
      const res = await fetch(path, {
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '没成功，再试一次');
      if (path === ALL) items = data.items;
      return data;
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error('请求超时，请点重试');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const STATES = {
    checking: ['AI 正在查', ''], answered: ['查到了', 'ok'], gm: ['AI 没解决', 'warn'], fixed: ['已处理，看看好了没', 'ok'], done: ['已解决', 'ok'],
  };
  const clock = iso => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  function row(r) {
    const [label, cls] = STATES[r.state] ?? [r.state, ''];
    const res = r.result;
    const act = (action, name, primary = '') => `<button type="button" class="sm ${primary}" data-help-act="${action}" data-id="${esc(r.id)}">${esc(name)}</button>`;
    const btns = [];
    if (r.state === 'answered' && res?.who === 'fix' && r.fixLabel) btns.push(act('fix', r.fixLabel, 'primary'));
    if (r.state === 'answered' && res?.go) btns.push(goButton(res.go, { cli: res.goCli || r.cli, node: r.node, repo: r.task?.repo }));
    if (['answered', 'fixed'].includes(r.state)) btns.push(act('done', '好了'), act('gm', '还是不行'));
    if (r.state === 'gm') btns.push(/没有能用的 AI/.test(r.reason ?? '') ? goButton('tools', { node: r.node }) : act('retry', '再让 AI 查一次', 'primary'), act('copy', '复制这个问题'), act('done', '已经好了'));
    return `<details class="help-item" data-item="${esc(r.id)}" ${r.id === openId || ['checking', 'answered', 'fixed'].includes(r.state) ? 'open' : ''}>` +
      `<summary><span class="pill ${cls}">${esc(label)}</span> ${esc(r.error)}</summary>` +
      `<div class="hint">${esc([r.nodeName, r.where, r.task?.id ? `任务 #${r.task.id}` : '', clock(r.at)].filter(Boolean).join(' · '))}</div>` +
      (r.state === 'checking' ? `<div>${r.ai ? `${esc(r.ai)} 正在查，` : ''}一般 1～5 分钟，可以先关掉这个窗口</div>` : '') +
      (res?.cause ? `<div><b>原因：</b>${esc(res.cause)}</div>` : r.reason ? `<div>${esc(r.reason)}</div>` : '') +
      (res?.steps?.length ? `<ol>${res.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : '') +
      (r.state === 'gm' ? `<div class="hint">${r.hasPatch ? 'AI 已经写好一份改法，要检查过才能用。' : ''}可以再查一次，或者点“复制这个问题”，发给你平时聊天的 AI。它接上 soloyard 的话，跟它说一句“看反馈”就行。</div>` : '') +
      (r.note ? `<div><b>总经理：</b>${esc(r.note)}</div>` : '') +
      (r.onNode ? '<div class="hint">这条反馈来自另一台电脑，请在那台电脑上处理。</div>' : btns.length ? `<div class="help-btns">${btns.join('')}</div>` : '') + '</details>';
  }

  function dialog() {
    let dlg = document.getElementById('helpModal');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'helpModal';
      dlg.innerHTML = '<div class="modal-head"><strong>问题反馈</strong><button type="button" class="close-x" aria-label="关闭">✕</button></div>' +
        '<div class="err-box" id="helpError"></div><p class="hint" style="margin:0 0 10px;">AI 只查原因，花一点额度；要改什么都等你点。</p><div id="helpList"></div>';
      document.body.appendChild(dlg);
      dlg.querySelector('.close-x').onclick = () => dlg.close();
    }
    return dlg;
  }

  function showError(msg) {
    const el = document.getElementById('helpError');
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? 'block' : 'none';
  }

  function draw() {
    const list = document.getElementById('helpList');
    if (list) list.innerHTML = items.length ? items.map(row).join('') : '<div class="hint">还没有反馈。网页上报错时，点旁边的“让 AI 处理”就会出现在这里。</div>';
    clearTimeout(timer);
    if (items.some(r => r.state === 'checking')) timer = setTimeout(poll, 4000);
  }

  async function poll() {
    const before = new Set(items.filter(r => r.state === 'checking').map(r => r.id));
    await call(ALL).catch(() => {});
    const fresh = items.find(r => before.has(r.id) && r.state !== 'checking');
    if (fresh) {
      openId = fresh.id;
      if (!dialog().open) api.notify?.(`${fresh.result?.cause ? `查到了：${fresh.result.cause}` : '这个问题 AI 没解决'}。在“问题反馈”里看`);
    }
    draw();
  }

  async function open(id = null) {
    if (id) openId = id;
    const dlg = dialog();
    if (!dlg.open) dlg.showModal();
    showError('');
    draw();
    await call(ALL).catch(err => showError(err.message));
    draw();
  }

  document.addEventListener('click', async e => {
    const btn = e.target.closest?.('[data-help-go],[data-help-ai],[data-help-act]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    if (btn.dataset.helpGo) {
      const { target, ...rest } = JSON.parse(btn.dataset.helpGo);
      document.getElementById('helpModal')?.close();
      return void go(target, rest);
    }
    btn.disabled = true;
    try {
      if (btn.dataset.helpAi) {
        const p = JSON.parse(btn.dataset.helpAi);
        const at = whereAmI();
        const request = lastFailed && Date.now() - lastFailed.at < 60_000 ? lastFailed : null;
        const out = await call('/api/feedback', { ...p, node: p.node || at.node, where: p.where || at.where, request });
        await open(out.id);
      } else {
        const { helpAct: action, id } = btn.dataset;
        openId = id;
        if (action === 'copy') {
          const r = items.find(x => x.id === id);
          const text = [`soloyard 出了问题：${r.error}`, r.where && `在哪里：${r.where}`, r.task?.id && `任务：${r.task.repo} #${r.task.id} ${r.task.title ?? ''}`,
            r.result?.cause && `AI 查到的原因：${r.result.cause}`, r.reason, `反馈编号：${r.id}`].filter(Boolean).join('\n');
          await navigator.clipboard.writeText(text);
          btn.textContent = '已复制';
          return;
        }
        await call(action === 'fix' ? '/api/feedback/fix' : '/api/feedback/update', { id, action });
        await call(ALL);
        showError('');
        draw();
      }
    } catch (err) {
      await open().catch(() => {});
      showError(err.message);
    } finally {
      btn.disabled = false;
    }
  }, true);

  // Remembered so the AI knows which call went wrong, not just the sentence on screen.
  const plainFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const path = String(input?.url ?? input).split('?')[0];
    const method = init?.method ?? 'GET';
    try {
      const res = await plainFetch(input, init);
      if (!res.ok) lastFailed = { method, path, status: res.status, at: Date.now() };
      return res;
    } catch (err) {
      lastFailed = { method, path, status: 0, at: Date.now() };
      throw err;
    }
  };

  const api = {
    buttons, goButton, open, jumpFor, notify: null,
    connect(opts) {
      if (opts.go) go = opts.go;
      if (opts.whereAmI) whereAmI = opts.whereAmI;
      if (opts.notify) api.notify = opts.notify;
      const m = location.hash.match(/^#go=([a-z]+)(?:&(.*))?$/);
      if (!m || !opts.go) return;
      history.replaceState(null, '', location.pathname);
      if (m[1] === 'feedback') open(); else if (TARGETS[m[1]]) go(m[1], Object.fromEntries(new URLSearchParams(m[2] ?? '')));
    },
  };
  return api;
})();
