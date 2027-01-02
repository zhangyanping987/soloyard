let state = {
  activeNode: 'local', // 'ALL' | 'local' | peerId
  localConfig: null,
  localGithub: null,
  fleet: null,
  status: null,
  config: null,
  tasks: [],
  doctor: null,
  signin: null,
  accounts: null,
  github: null,
  repo: 'ALL',
  statusFilter: 'ALL',
  nodeTaskScope: 'node', // 'node' | 'all'
  nodeLoading: false,
  switchingTo: null,
  search: '',
  pausing: new Map(), // computer -> true (pausing) or false (resuming), until it answers
  showDone: (() => { try { return localStorage.getItem('af_show_done') === '1'; } catch { return false; } })(),
  view: (() => { try { return localStorage.getItem('af_view') || 'board'; } catch { return 'board'; } })(),
  theme: (() => { try { return localStorage.getItem('af_theme') || 'auto'; } catch { return 'auto'; } })(),
  pro: (() => { try { return localStorage.getItem('af_mode') === 'detail'; } catch { return false; } })(),
  ghRepos: null,
  editingRepo: null,
  updateAvailable: false,
  reopenProjectAfterGh: false,
  projectTargetNode: 'local',
  sort: (() => { try { return JSON.parse(localStorage.getItem('af_sort')) || {}; } catch { return {}; } })(),
};
let ghPollTimer = null;
let cliLoginPollTimer = null;
let activeCliLoginTarget = null;
let activeCliLoginAccountId = 'default';
let autoSelectedAllOnce = false;

const knownProjects = () => [state.localConfig, state.config, ...(state.fleet?.nodes ?? [])].flatMap(n => n?.projects ?? []);

// Where a project's code really is, in words.
function placeName(repo) {
  return knownProjects().find(p => p.repo === repo && p.store)?.store.name || 'GitHub';
}

// Whether any project has anything to do with GitHub; null while there is no project to go by.
function usesGithub(projects = knownProjects()) {
  return projects.length ? projects.some(p => !p.store || p.merging?.by === 'github') : null;
}

function hasPeers() {
  return (state.localConfig?.peers?.length ?? 0) > 0;
}

// A computer that answers can still be unable to take any task; green would say all is well.
function cannotWork(node, alerts = state.fleet?.alerts ?? []) {
  if (!node?.online) return null;
  const bad = alerts.filter(a => a.nodeId === node.id && a.level === 'bad');
  const whole = bad.find(a => ['github_login_locked', 'sandbox_unavailable'].includes(a.code) || (a.code === 'plan_unreadable' && !a.repo));
  if (whole) return whole;
  const working = (node.projects ?? []).filter(p => p.roles?.length);
  const unread = repo => bad.find(a => a.code === 'plan_unreadable' && a.repo === repo);
  return working.length && working.every(p => unread(p.repo)) ? unread(working[0].repo) : null;
}

function apiUrl(subPath, targetNode = state.activeNode) {
  if (!targetNode || targetNode === 'local' || targetNode === 'ALL') return subPath;
  return `/api/node/${encodeURIComponent(targetNode)}${subPath}`;
}

const QUICK_ROLES = ['dev-1', '开发工程师1', '开发工程师2', '美术', '测试'];

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

const runLogCache = new Map();
const changesCache = new Map();

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 12_000) {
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
async function copyCmd(cmd) {
  const text = window.FleetI18n?.forCopy?.(String(cmd ?? '')) ?? String(cmd ?? '');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

let toastTimer = null;
function showToast(msg, level = 'ok') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  const help = level === 'bad' ? FleetHelp.buttons({ error: msg }) : '';
  el.insertAdjacentHTML('beforeend', help);
  el.className = `toast ${level === 'ok' ? '' : level}`;
  el.style.display = 'block';
  el.style.cursor = 'pointer';
  // Open dialogs cover the page, so the message moves into the top one.
  ([...document.querySelectorAll('dialog[open]')].pop() ?? document.body).appendChild(el);
  el.onclick = () => { el.style.display = 'none'; clearTimeout(toastTimer); };
  clearTimeout(toastTimer);
  const ms = level === 'ok' ? 4500 : help ? 20_000 : 8000;
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}

document.addEventListener('close', e => {
  const el = document.getElementById('toast');
  if (e.target.contains?.(el)) document.body.appendChild(el);
}, true);

// One press, one action: the button says so at once and cannot be pressed again until it is over.
// A failure is shown in `box`, or as a short message. Returns what fn returns, undefined after a failure.
async function withBusy(btn, text, fn, box = '') {
  if (btn?.disabled) return undefined;
  const before = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = text; }
  try {
    return await fn();
  } catch (err) {
    // fetch() itself only fails when nothing answers.
    const msg = err instanceof TypeError ? '连不上这台电脑上的服务，再试一次' : err.message;
    if (box) showBoxError(box, msg);
    else showToast(msg, 'bad');
    return undefined;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = before; }
  }
}

// One small dialog for every question. `onOk` may throw: its message is shown and the dialog stays open.
function openAsk({ title, html = '', okText = '确定', cancelText = '取消', danger = false, onOk = () => true }) {
  return new Promise(resolve => {
    const dlg = document.createElement('dialog');
    dlg.className = 'ask-dialog';
    dlg.innerHTML = `<form method="dialog"><div class="modal-head"><strong>${esc(title)}</strong></div>` +
      `<div class="err-box"></div><div class="ask-body">${html}</div>` +
      `<div class="modal-foot"><span></span><div style="display:flex;gap:8px;"><button type="button" data-ask="no">${esc(cancelText)}</button>` +
      `<button type="submit" class="${danger ? 'danger' : 'primary'}">${esc(okText)}</button></div></div></form>`;
    document.body.appendChild(dlg);
    let result = null;
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    dlg.querySelector('[data-ask="no"]').onclick = () => dlg.close();
    dlg.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const ok = dlg.querySelector('[type=submit]');
      const err = dlg.querySelector('.err-box');
      err.style.display = 'none';
      ok.disabled = true;
      ok.textContent = '请稍等...';
      try {
        result = await onOk(dlg);
        dlg.close();
      } catch (ex) {
        err.innerHTML = `${esc(ex.message || '没成功，再试一次')}${FleetHelp.buttons({ error: ex.message, where: title })}`;
        err.style.display = 'block';
        ok.disabled = false;
        ok.textContent = okText;
      }
    };
    dlg.showModal();
    dlg.querySelector('.ask-body input:not([type=checkbox]):not([type=radio]), .ask-body textarea')?.focus();
  });
}

async function askConfirm(title, text = '', { okText = '确定', danger = false } = {}) {
  return Boolean(await openAsk({ title, html: text ? `<p>${esc(text)}</p>` : '', okText, danger }));
}

function askText({ title, hint = '', placeholder = '', okText = '保存', submit }) {
  return openAsk({
    title,
    okText,
    html: `<p class="hint">${esc(hint)}</p><input name="value" aria-label="${esc(title)}" placeholder="${esc(placeholder)}" />`,
    onOk: async dlg => {
      const value = dlg.querySelector('[name=value]').value.trim();
      await submit?.(value);
      return value;
    },
  });
}

async function postJson(url, body, method = 'POST', timeoutMs = null) {
  const isLong = /\/api\/(control\/upgrade|config\/adapter\/(smoke|info)|accounts\/(check|refresh))/.test(String(url));
  const ms = timeoutMs ?? (isLong ? 120_000 : 45_000);
  const res = await fetchWithTimeout(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }, ms);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '没成功，再试一次'), { code: data.code });
  return data;
}

function nodeName(id) {
  if (!id || id === 'local') return state.localConfig?.pc || '这台电脑';
  return (state.localConfig?.peers ?? []).find(p => p.id === id)?.name || id;
}

// The AI tools of the computer being talked about, which is not always the one on screen.
function nodeClis(id) {
  if (id && id !== 'ALL' && id !== state.activeNode) {
    const node = (state.fleet?.nodes ?? []).find(n => n.id === id);
    if (node?.doctor) return node.doctor.clis ?? [];
  }
  return state.doctor?.clis ?? [];
}

function nodeCapabilities(id) {
  const node = (state.fleet?.nodes ?? []).find(n => n.id === id);
  if (id && id !== state.activeNode && node) return node.doctor?.capabilities ?? node.status?.capabilities ?? [];
  return state.doctor?.capabilities ?? state.status?.capabilities ?? [];
}

function nodeProject(id, repo) {
  if (id && id !== 'ALL' && id !== state.activeNode) {
    const node = (state.fleet?.nodes ?? []).find(n => n.id === id);
    if (node) return (node.projects ?? []).find(p => p.repo === repo) ?? null;
    if (id === 'local') return (state.localConfig?.projects ?? []).find(p => p.repo === repo) ?? null;
    return null;
  }
  return (state.config?.projects ?? []).find(p => p.repo === repo) ?? null;
}

function showBoxError(id, msg, problem = {}) {
  const el = document.getElementById(id);
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.innerHTML = `${esc(msg)}${FleetHelp.buttons({ error: msg, ...problem })}`;
  el.style.display = 'block';
  // Long windows are scrolled down to their button when something goes wrong.
  el.scrollIntoView({ block: 'nearest' });
}

function relayBadgeInfo() {
  const mode = state.status?.triggerMode || state.config?.trigger?.mode || 'direct';
  const ts = state.status?.triggerState || '';
  if (mode === 'bell-sse') {
    if (ts === 'RELAY_CONNECTED') return { cls: 'ok', text: '通知正常' };
    if (ts === 'RELAY_DEGRADED') return { cls: 'warn', text: '通知重连中' };
    return { cls: 'bad', text: '通知断了' };
  }
  return { cls: 'ok', text: '每分钟看一次' };
}

function fmtVersion(ver, shaFallback) {
  let appVersion = '';
  let sha = '';
  if (ver && typeof ver === 'object') {
    appVersion = String(ver.appVersion || '').trim();
    sha = String(ver.sha || shaFallback || '').trim();
  } else {
    appVersion = String(ver || '').trim();
    sha = String(shaFallback || '').trim();
  }
  const v = appVersion ? (appVersion.startsWith('v') ? appVersion : `v${appVersion}`) : '';
  if (v && sha) return `${v} (${sha})`;
  return v || sha || '';
}

function isLocalExecutiveNode() {
  const cfg = state.localConfig ?? state.config;
  const role = cfg?.effectiveNodeRole ?? state.status?.nodeRole ?? 'standalone';
  return role !== 'worker';
}
