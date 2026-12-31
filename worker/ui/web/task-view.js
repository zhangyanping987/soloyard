function findActiveRunForTask(repo, taskId, runId = '') {
  const runs = [
    ...(state.status?.activeRuns ?? []),
    ...(state.fleet?.nodes ?? []).flatMap(n => n.status?.activeRuns ?? []),
  ];
  if (runId) {
    const byId = runs.find(r => r && r.runId === runId);
    if (byId) return byId;
  }
  return runs.find(r => r && r.repo === repo && Number(r.task) === Number(taskId)) ?? null;
}

function renderLiveProgressHtml(run) {
  const p = run?.progress;
  if (!p || typeof p !== 'object') return '';
  const steps = [
    ['reading', '读代码'],
    ['editing', '改代码'],
    ['testing', '跑测试'],
    ['finishing', '收尾'],
  ];
  const pills = steps.map(([key, label]) => {
    const active = p.phase === key;
    return `<span class="pill${active ? '' : ' muted'}" style="${active ? 'font-weight:600;' : 'opacity:0.55;'}">${esc(label)}</span>`;
  }).join(' ');
  const waitPill = p.phase === 'waiting' ? ' <span class="pill warn">等待中</span>' : '';
  const diffLine = p.filesChanged > 0
    ? `<div class="hint" style="margin-top:6px;">已改 ${esc(p.filesChanged)} 个文件 · +${esc(p.insertions || 0)} / -${esc(p.deletions || 0)}</div>`
    : '';
  const filesHtml = Array.isArray(p.files) && p.files.length
    ? `<div class="hint" style="margin-top:4px;word-break:break-all;">${p.files.map(f => `<code>${esc(f)}</code>`).join('、')}</div>`
    : '';
  const tlHtml = Array.isArray(p.timeline) && p.timeline.length
    ? `<div class="hint" style="margin-top:4px;">${p.timeline.map(item => `${esc(item.label || item.phase)} (${esc(item.elapsedSec ?? 0)}s)`).join(' → ')}</div>`
    : '';
  const details = (filesHtml || tlHtml)
    ? `<details style="margin-top:6px;"><summary>进度时间线与改动文件</summary>${tlHtml}${filesHtml}</details>`
    : '';
  return `<div class="banner" data-live-progress="1"><div><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;"><b>实时进度</b> ${pills}${waitPill}</div>${diffLine}${details}</div></div>`;
}

function renderEvidenceBundleHtml(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  const testBadge = evidence.testExitCode === 0 ? '通过' : evidence.testExitCode == null ? '未配置' : `未通过 (exit ${evidence.testExitCode})`;
  const files = Array.isArray(evidence.files) ? evidence.files : [];
  const skills = Array.isArray(evidence.skillsApplied) ? evidence.skillsApplied : [];
  const skillTags = skills.length ? `<div style="margin-top:4px;">检查清单：${skills.map(s => `<span class="pill">${esc(s)}</span>`).join(' ')}</div>` : '';
  const fileList = files.length ? `<div class="hint" style="margin-top:4px;word-break:break-all;">改动文件：${files.map(f => `<code>${esc(f)}</code>`).join('、')}</div>` : '';
  const cmdLine = evidence.testCmd ? ` · <code>${esc(evidence.testCmd)}</code>` : '';
  return `<details class="detail-only" style="margin-top:6px;"><summary>交付证据包（${esc(evidence.diffSummary || `${evidence.filesChanged || files.length} files`)} · 测试：${esc(testBadge)}）</summary>` +
    `<div style="margin-top:6px;">测试：${esc(testBadge)}${cmdLine}${skillTags}${fileList}</div></details>`;
}

// Whether some computer has an AI lead or manager for this project.
function hasReviewer(t) {
  if (t.reviewStage === 'gm') return projectRoles(t.repo).some(r => r.id === 'gm' || r.key === 'gm' || (r.aliases ?? []).some(a => /总经理/.test(a)));
  const places = [state.localConfig, state.config, ...(state.fleet?.nodes ?? [])].flatMap(n => n?.projects ?? []);
  return places.filter(p => p?.repo === t.repo).some(p => (p.roles ?? []).some(r => ['lead', 'gm'].includes(r.key) || ['lead', 'gm'].includes(r.id) || (r.aliases ?? []).some(a => /负责人|总经理/.test(a))));
}

const projectRoles = repo => fleetProjects().find(p => p.repo === repo)?.roles ?? [];
const roleLabel = (id, repo) => FleetPlain.roleName(id, projectRoles(repo));
const taskWho = t => FleetPlain.whoText(t.doer || t.assignee, { roles: projectRoles(t.repo), cliName: state.pro ? cliLabel : null });
const taskNode = t => (state.activeNode === 'ALL' ? (t.sourceNode || 'local') : state.activeNode);

function sortHead(key, label) {
  const dir = state.sort.key === key ? state.sort.dir : '';
  return `<th data-col="${key}" aria-sort="${dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}"><button type="button" class="link-btn" data-sort="${key}" title="点一下排序">${label}${dir ? (dir === 'asc' ? ' ↑' : ' ↓') : ''}</button></th>`;
}

// One picture per project: the same number in two projects is two different tasks.
function renderDeps(el, hits) {
  const repos = [...new Set(state.tasks.map(t => t.repo))].filter(r => state.repo === 'ALL' || r === state.repo);
  const [pickRepo, pickId] = String(state.depPick ?? '').split('#');
  const had = new Map([...el.querySelectorAll('[data-dep-repo]')].map(b => [b.dataset.depRepo, b.querySelector('.dep-scroll')?.scrollLeft ?? 0]));
  el.className = 'deps';
  el.innerHTML = repos.length ? '' : '<div class="empty-state"><div>暂无任务</div></div>';
  for (const repo of repos) {
    const tasks = state.tasks.filter(t => t.repo === repo);
    const box = document.createElement('section');
    box.className = 'dep-box';
    box.dataset.depRepo = repo;
    el.append(box);
    FleetDeps.draw(box, tasks, {
      showDone: state.showDone, label: repos.length > 1 ? projectDisplayLabel(repo) : '', who: taskWho,
      pick: pickRepo === repo ? Number(pickId) : null,
      hit: hits && new Set(tasks.filter(t => hits.has(`${t.repo}#${t.id}`)).map(t => t.id)),
      onPick: id => { state.depPick = id === null ? null : `${repo}#${id}`; render(); document.querySelector(`[data-dep-repo="${CSS.escape(repo)}"] [data-dep-node="${id}"]`)?.focus({ preventScroll: true }); },
      onOpen: id => openTask(repo, id),
    });
    const scroll = box.querySelector('.dep-scroll');
    if (scroll) scroll.scrollLeft = had.has(repo) ? had.get(repo) : (scroll.scrollWidth - scroll.clientWidth) / 2;
  }
}

function openStatsModal() {
  FleetStats.mount(document.getElementById('statsBody'), {
    pro: state.pro, repo: state.repo === 'ALL' ? '' : state.repo,
    names: { cli: cliLabel, repo: projectDisplayLabel, role: id => FleetPlain.roleName(id, fleetProjects().flatMap(p => p.roles).filter(r => r.id === id)) },
    onOpen: (repo, id) => (state.tasks.some(t => t.repo === repo && t.id === id) ? openTask(repo, id) : showToast('这个任务已经归档，在项目的 docs/tasks/done.md 里', 'warn')),
  });
  document.getElementById('statsModal').showModal();
}

// How many proposed lines wait for a yes, as the computers last read it.
const memoryOf = repo => (state.memory?.[repo]?.until > Date.now() ? state.memory[repo] : null) ?? [state.status, ...(state.fleet?.nodes ?? []).map(n => n.status)].map(s => s?.memory?.[repo]).find(Boolean) ?? null;

function openMemoryModal(repo = '') {
  const projects = fleetProjects();
  if (!projects.length) return showToast('先加入一个项目', 'warn');
  const pick = document.getElementById('memoryRepo');
  const want = repo || (state.repo !== 'ALL' ? state.repo : '') || [...projects].sort((a, b) => (memoryOf(b.repo)?.waiting ?? 0) - (memoryOf(a.repo)?.waiting ?? 0))[0].repo;
  pick.innerHTML = projects.map(p => `<option value="${esc(p.repo)}" ${p.repo === want ? 'selected' : ''}>${esc(projectDisplayLabel(p.repo))}${memoryOf(p.repo)?.waiting ? `（${memoryOf(p.repo).waiting} 条待确认）` : ''}</option>`).join('');
  pick.style.display = projects.length > 1 ? '' : 'none';
  const show = () => {
    // A fresh box, so an answer for the project shown before cannot land in this one.
    const box = document.createElement('div');
    document.getElementById('memoryBody').replaceChildren(box);
    FleetMemory.mount(box, {
      repo: pick.value, branch: getProjectMeta(pick.value)?.branch || 'dev', toast: showToast,
      onChange: (r, mem) => { state.memory = { ...state.memory, [r]: { waiting: mem.records.filter(x => x.status === 'candidate').length, until: Date.now() + 6 * 60_000 } }; // the computers look again within five minutes
        render(); },
    });
  };
  pick.onchange = show;
  show();
  return document.getElementById('memoryModal').showModal();
}

// Which of them the person has already seen, kept in this browser; a new one can also pop up outside the page.
const inboxKey = (t, need) => `${t.repo}#${t.id}:${need}:${String(t.question?.text ?? t.note ?? '').length}`;
const canAskNotify = () => typeof Notification !== 'undefined' && window.isSecureContext && Notification.permission === 'default';
let inboxSeen = null;
let inboxTold = null;
function noteInbox(mine) {
  if (!inboxSeen) { try { inboxSeen = new Set(JSON.parse(localStorage.getItem('af_seen') ?? '[]')); } catch { inboxSeen = new Set(); } }
  const keys = new Map(mine.map(x => [inboxKey(x.t, x.need), x]));
  const fresh = inboxTold ? [...keys].filter(([k]) => !inboxTold.has(k) && !inboxSeen.has(k)) : [];
  // The first look at the page tells nothing: what is there is on screen already.
  inboxTold = new Set([...(inboxTold ?? []), ...keys.keys()]);
  if (fresh.length && document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    const { t, need } = fresh[0][1];
    const what = { answer: 'AI 有事问你', decide: '有件事要你定', stuck: '有任务卡住了', accept: '有任务做完了，等你验收' }[need];
    try {
      const n = new Notification(fresh.length > 1 ? `有 ${fresh.length} 件事要你处理` : what, { body: `${projectDisplayLabel(t.repo)} #${t.id} ${t.title}`, tag: 'agent-fleet' });
      n.onclick = () => { window.focus(); openTask(t.repo, t.id); n.close(); };
    } catch { /* some phones only allow it from a service worker */ }
  }
  return new Set([...keys.keys()].filter(k => !inboxSeen.has(k)));
}
function seenInbox(t) {
  const k = inboxKey(t, FleetPlain.needsYou(t, hasReviewer(t)));
  if (!inboxSeen || inboxSeen.has(k)) return;
  inboxSeen.add(k);
  try { localStorage.setItem('af_seen', JSON.stringify([...inboxSeen].slice(-300))); } catch { /* private window */ }
  renderInbox();
}

// Everything that waits for the person, on top of the page, so nobody has to hunt through the board for it.
function renderInbox() {
  const el = document.getElementById('inbox');
  const rank = { answer: 0, decide: 1, stuck: 2, accept: 3 };
  const mine = state.tasks.filter(t => state.repo === 'ALL' || t.repo === state.repo)
    .map(t => ({ t, need: FleetPlain.needsYou(t, hasReviewer(t)) }))
    // Waiting for another task is nothing to act on.
    .filter(x => x.need && adviceFor(x.t)?.result?.action !== 'wait')
    .sort((a, b) => rank[a.need] - rank[b.need]);
  document.title = `${mine.length ? `(${mine.length}) ` : ''}Soloyard 控制台`;
  const unseen = noteInbox(mine);
  el.style.display = mine.length ? '' : 'none';
  if (!mine.length) { el.innerHTML = ''; return; }
  const LIMIT = 4;
  const row = ({ t, need }) => {
    const [tag, cls, go] = { answer: ['等你回答', 'warn', '自己写'], decide: ['要你定', 'warn', '去决定'], stuck: ['卡住了', 'bad', '看原因'], accept: ['等你验收', '', '去验收'] }[need];
    const why = need === 'answer' ? t.question.text
      : need === 'decide' ? FleetPlain.askReason(t.note)
        : need === 'stuck' ? (FleetPlain.noteLines(t.note, { roles: projectRoles(t.repo), cliName: cliLabel }).pop() ?? '') : '做完了，看一眼行不行';
    const adv = adviceFor(t);
    const advice = adv?.state === 'ready' ? adv : null;
    const picks = need === 'answer' ? t.question.options.slice(0, 4) : [];
    const id = `data-inbox-repo="${esc(t.repo)}" data-inbox-task="${esc(t.id)}"`;
    return `<div class="inbox-row"><div class="inbox-text"><div>${unseen.has(inboxKey(t, need)) ? '<span class="inbox-new" role="img" aria-label="还没看过" title="还没看过"></span> ' : ''}<span class="pill ${cls}">${tag}</span> <b data-no-i18n>#${esc(t.id)} ${esc(t.title)}</b> <span class="hint">${esc(projectDisplayLabel(t.repo))}</span></div>` +
      (advice ? `<div class="inbox-why"><b>主控 AI：</b>${esc(advice.result.cause)}</div>` : why ? `<div class="inbox-why">${esc(why)}</div>` : '') +
      (adv?.state === 'checking' ? '<div class="hint">主控 AI 正在看…</div>' : '') + `</div><div class="inbox-actions">` +
      (advice?.label ? `<button type="button" class="primary" ${id} data-inbox-advice="1" title="${esc(advice.result.note || '')}">按推荐解决：${esc(advice.label)}</button>` : '') +
      picks.map(o => `<button type="button" ${id} data-inbox-answer="${esc(o)}">${esc(o)}</button>`).join('') +
      `<button type="button" class="${picks.length || advice?.label ? '' : 'primary'}" ${id}>${picks.length || need !== 'answer' ? go : '去回答'}</button></div></div>`;
  };
  const shown = state.inboxAll ? mine : mine.slice(0, LIMIT);
  el.innerHTML = `<h2>要你处理 <span class="col-count">${mine.length}</span>${canAskNotify() ? ' <button type="button" class="link-btn hint" id="inboxNotify">有新的弹出来提醒我</button>' : ''}</h2>${shown.map(row).join('')}` +
    (mine.length > LIMIT ? `<button type="button" class="link-btn hint" id="inboxMore">${state.inboxAll ? '收起' : `还有 ${mine.length - LIMIT} 件，全部显示`}</button>` : '');
  el.querySelector('#inboxNotify')?.addEventListener('click', async () => {
    const got = await Notification.requestPermission();
    showToast(got === 'granted' ? '好了，这个网页开着时，有要你处理的会弹出来' : '浏览器没同意，可以在地址栏左边的网站设置里打开', got === 'granted' ? 'ok' : 'warn');
    renderInbox();
  });
  el.querySelector('#inboxMore')?.addEventListener('click', () => { state.inboxAll = !state.inboxAll; renderInbox(); });
  el.querySelectorAll('[data-inbox-task]').forEach(btn => {
    btn.onclick = () => {
      const t = state.tasks.find(x => x.repo === btn.dataset.inboxRepo && x.id === Number(btn.dataset.inboxTask));
      if (!t) return;
      if (btn.dataset.inboxAdvice) adviceCall('/api/advice/apply', t, btn);
      else if (btn.dataset.inboxAnswer) submitReview(t, { verdict: 'answer', note: btn.dataset.inboxAnswer }, btn, [...btn.parentElement.children]);
      else openTask(t.repo, t.id);
    };
  });
}

// What the AI on the main computer recommends. Advice about an earlier state of the task is not shown.
function adviceFor(t) {
  const a = state.advice?.items?.[`${t.repo}#${t.id}`];
  return a && a.state !== 'applied' && a.status === t.status && String(t.note ?? '').endsWith(a.noteEnd) ? a : null;
}

async function loadAdvice() {
  const data = await fetch('/api/advice').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!data) return;
  const changed = JSON.stringify(data) !== JSON.stringify(state.advice);
  state.advice = data;
  if (!changed) return;
  renderInbox();
  const box = document.getElementById('dAdvice');
  const t = box && state.tasks.find(x => `${x.repo}#${x.id}` === box.dataset.task);
  if (t) drawAdvice(box, t);
}

let adviceTimer = null;
function watchAdvice() {
  clearTimeout(adviceTimer);
  if (Object.values(state.advice?.items ?? {}).some(r => r.state === 'checking')) adviceTimer = setTimeout(() => loadAdvice().finally(watchAdvice), 4000);
}

async function adviceCall(path, t, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在处理...';
  try {
    state.advice = await postJson(path, { repo: t.repo, task: t.id });
    watchAdvice();
    if (path.endsWith('/apply')) {
      document.getElementById('drawer').close();
      showToast(`#${t.id} 已按推荐处理`);
      refresh();
    }
    renderInbox();
    const box = document.getElementById('dAdvice');
    if (box) drawAdvice(box, t);
  } catch (err) {
    showToast(err.message, 'bad');
    btn.disabled = false;
    btn.textContent = label;
  }
}

function drawAdvice(box, t) {
  if (!state.advice?.usable) { box.innerHTML = ''; return; }
  const a = adviceFor(t);
  const r = a?.result;
  const askBtn = name => `<button type="button" class="sm" data-advice="ask">${name}</button>`;
  let body;
  if (a?.state === 'checking') body = '<div class="hint">主控 AI 正在看，一般 1～5 分钟，可以先关掉这个窗口</div>';
  else if (a?.state === 'ready') {
    body = `<div><b>主控 AI 的意见：</b>${esc(r.cause)}</div>` +
      (r.note ? `<div class="hint">${r.action === 'answer' ? '答案' : '要求'}：${esc(r.note)}</div>` : '') +
      (r.steps?.length ? `<ol style="margin:0;padding-left:20px;">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : '') +
      (r.checked?.length ? `<details><summary>它查了什么</summary>${r.checked.map(c => `<div class="hint">${esc(c)}</div>`).join('')}</details>` : '') +
      (a.applyError ? `<div class="hint">自动处理没成功：${esc(a.applyError)}</div>` : '') +
      `<div class="review-actions">${a.label ? `<button type="button" class="primary" data-advice="apply">按推荐解决：${esc(a.label)}</button>` : ''}` +
      `${r.go ? FleetHelp.goButton(r.go, { cli: r.goCli, node: a.node, repo: t.repo }) : ''}${askBtn('重新看一遍')}${r.sure || !a.label ? '' : '<span class="hint">它没有十足把握</span>'}</div>`;
  } else if (a?.state === 'failed') body = `<div>主控 AI 没看成：${esc(a.error)}</div><div class="review-actions">${askBtn('再试一次')}${a.noAi ? FleetHelp.goButton('tools', { node: 'local' }) : ''}</div>`;
  else body = `<div class="review-actions">${askBtn('让主控 AI 出意见')}<span class="hint">查清原因，给出推荐的处理办法</span></div>`;
  box.innerHTML = `<div class="review-box">${body}</div>`;
  box.querySelectorAll('[data-advice]').forEach(btn => {
    btn.onclick = () => adviceCall(btn.dataset.advice === 'apply' ? '/api/advice/apply' : '/api/advice', t, btn);
  });
}

async function submitReview(t, { verdict, note = '', selected = [] }, btn, buttons = [btn]) {
  const label = btn.textContent;
  const nodeId = taskNode(t);
  buttons.forEach(b => { b.disabled = true; });
  btn.textContent = '正在提交...';
  try {
    // This console writes plan.md on GitHub itself; the working computer picks the change up from there.
    await postJson('/api/tasks/review', { repo: t.repo, branch: getProjectMeta(t.repo)?.branch || 'dev', task: t.id, verdict, note, selected });
    document.getElementById('drawer').close();
    showToast(verdict === 'accept' ? `#${t.id} 已验收` : verdict === 'answer' ? `已回答，#${t.id} 会接着做` : `#${t.id} 已重新派出去`);
    if (nodeId !== 'local') await fetch(apiUrl('/api/control/resync', nodeId), { method: 'POST' }).catch(() => {});
    refresh();
  } catch (err) {
    showToast(err.message, 'bad');
  } finally {
    buttons.forEach(b => { b.disabled = false; });
    btn.textContent = label;
  }
}

function quotaWaitLabel(t) {
  return t.claim?.status === 'quota_wait' ? '等额度恢复' : '';
}

function taskPhaseChip(t) {
  const waiting = quotaWaitLabel(t);
  if (waiting) return `<span class="pill warn">${waiting}</span>`;
  if (t.phase === 'unsent') return '<span class="pill warn">做完了，等网络好了交上去</span>';
  return t.phase === 'merging' ? '<span class="pill ok">等着测试合并</span>' : '';
}

async function releaseTaskClaim(repo, task, nodeId = state.activeNode) {
  const expectedSha = state.tasks.find(t => t.repo === repo && t.id === task)?.claim?.sha;
  if (!await askConfirm(`放开任务 #${task}？`, '别的电脑可以重新接它。如果现在有电脑正在做，它的成果不会被采用。', { okText: '放开', danger: true })) return;
  try {
    await postJson(apiUrl('/api/control/release-claim', nodeId), { repo, task, expectedSha });
    document.getElementById('drawer').close();
    showToast(`#${task} 已放开，会重新排队`);
  } catch (err) {
    showToast(`没放开：${err.message}`, 'bad');
  }
  refresh();
}

async function openTask(repo, id) {
  const t = state.tasks.find(x => x.repo === repo && x.id === id);
  if (!t) return;
  seenInbox(t);
  const nodeId = taskNode(t);
  document.getElementById('dTitle').textContent = `#${t.id} ${t.title}`;
  const statusText = { todo: '待做', running: '正在做', review: '做完了，等验收', blocked: t.question ? '有事要问' : '卡住了', done: '已验收', cancelled: '已放弃' }[t.status] || t.status;
  const stText = quotaWaitLabel(t) || statusText;
  const branch = getProjectMeta(t.repo)?.branch || 'dev';
  let html = `<p class="meta">${esc(projectDisplayLabel(t.repo))} · <b>${esc(stText)}</b> · ${esc(taskWho(t) || '谁有空谁做')}</p>`;
  const schedChips = renderTaskScheduleChips(t);
  if (schedChips) html += `<div class="meta" style="margin:4px 0 8px;">${schedChips}</div>`;
  if (t.claim?.status === 'quota_wait') {
    const qw = t.quotaWait || {};
    const qwNext = qw.nextCheckAt ? new Date(qw.nextCheckAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
    html += `<div class="banner"><div><b>等额度恢复</b> · <span>${esc(qw.reasonText || '正在等待 Codex 额度恢复后自动续接')}</span>` +
      (qwNext ? `<div class="hint"><span>下次自动检查</span>: <span data-no-i18n>${esc(qwNext)}</span></div>` : '') +
      (qw.manualAction ? `<div class="hint">${esc(qw.manualAction)}</div>` : '') +
      `</div></div>`;
  }
  const need = FleetPlain.needsYou(t, hasReviewer(t));
  const reason = need === 'decide' ? FleetPlain.askReason(t.note) : '';
  if (reason) html += `<div class="banner"><div><b>要你定：</b>${esc(reason)}</div></div>`;
  const lines = FleetPlain.noteLines(t.note, { roles: projectRoles(t.repo), cliName: cliLabel, hideQuestion: Boolean(t.question) });
  if (['review', 'blocked'].includes(t.status)) html += `<div id="dAdvice" data-task="${esc(`${t.repo}#${t.id}`)}"></div>`;
  html += `<div class="task-result">${lines.length ? lines.map(l => `<div>${esc(l)}</div>`).join('') : '没有说明'}</div>`;
  if (t.claim) html += `<div style="margin:8px 0;"><button type="button" class="sm" data-release-repo="${esc(t.repo)}" data-release-task="${esc(t.id)}" data-release-node="${esc(nodeId)}">放开这个任务</button> <span class="hint">一直没动静时用</span></div>`;
  let lr = {};
  const rid = t.claim?.runId || t.lastRunId;
  html += `<div id="dRun">${rid ? '<div class="hint">正在读取这次做了什么...</div>' : ''}</div>`;
  const canAccept = t.status === 'review';
  if (t.question) {
    html += `<div class="review-box"><b>${esc(FleetPlain.whoText(t.question.by || t.doer, { roles: projectRoles(t.repo) }) || 'AI')} 问：</b><div style="margin:6px 0 10px;">${esc(t.question.text)}</div>` +
      (t.question.options.length ? `<div class="review-actions" style="margin-bottom:8px;">${t.question.options.map(o => `<button type="button" data-review="answer" data-answer="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : '') +
      `<textarea id="rvNote" rows="2" aria-label="你的回答" placeholder="${t.question.options.length ? '都不合适就在这里写你的答案' : '写你的答案'}"></textarea>` +
      `<div class="review-actions"><button type="button" class="primary" data-review="answer">按写的回答</button>` +
      `<span class="hint">${t.reviewingBy ? 'AI 正在回答，你也可以直接定' : '回答后它会接着做'}</span></div></div>`;
  } else if (canAccept || t.status === 'blocked') {
    html += `<div class="review-box">` +
      `<div id="dArts"></div>` +
      `<textarea id="rvNote" rows="2" aria-label="要改的地方" placeholder="${canAccept ? '打回时写清楚哪里要改；验收通过可以不写' : '有要补充的写这里；原因已经处理好的话可以不写'}"></textarea>` +
      `<div class="review-actions">` +
        (canAccept ? `<button type="button" class="primary" data-review="accept">验收通过</button>` : '') +
        `<button type="button" data-review="redo">${canAccept ? '打回返工' : '重新派出去'}</button>` +
        (canAccept ? '' : FleetHelp.buttons({ error: `任务卡住：${String(t.note || '没有写原因').slice(-300)}`, node: nodeId, repo: t.repo, where: '任务详情', task: { repo: t.repo, id: t.id, title: t.title, runId: rid || '' } })) +
      `</div></div>`;
  }
  // What it changed: always there once something was handed in, also after it was accepted.
  if (['review', 'blocked', 'done'].includes(t.status)) html += '<details id="dChanges"><summary>看改了什么</summary><div style="margin-top:8px;"></div></details>';
  html += '<div id="dLog"></div>';

  const projCfg = nodeProject(nodeId, t.repo);
  const projRoles = projCfg?.roles ?? [];
  const ivRole = projRoles.find(r => [r.id, ...(r.aliases ?? [])].includes(t.assignee)) ?? projRoles[0];
  const ivCliChoices = getCliChoices(ivRole?.cli || '', nodeId);
  const autoForceRel = Boolean(t.status === 'blocked' || t.isStaleRunning);
  html += `<details><summary>换一个 AI 马上接手</summary><div style="margin-top:8px;">` +
    (hasPeers() ? `<div class="hint" style="margin-bottom:6px;">在 ${esc(nodeName(nodeId))} 上做</div>` : '') +
    `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">` +
      `<select id="ivCli" aria-label="用哪个 AI">${ivCliChoices.map(c => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('')}</select>` +
      `<select id="ivRole" aria-label="用哪个岗位">` +
        projRoles.map(r => `<option value="${esc(r.id)}" ${r.id === ivRole?.id ? 'selected' : ''}>${esc(roleLabel(r.id, t.repo))}</option>`).join('') +
        `<option value="intervene">临时帮忙</option>` +
      `</select>` +
    `</div>` +
    `<div id="ivModelPick" class="detail-only" style="margin-bottom:8px;">${FleetModels.html({ cli: ivCliChoices[0]?.value ?? '', node: nodeId })}</div>` +
    `<textarea id="ivInstruction" rows="3" placeholder="告诉它哪里有问题、要怎么做" style="margin-bottom:8px;"></textarea>` +
    `<label class="hint" style="display:flex;gap:6px;align-items:center;margin-bottom:10px;">` +
      `<input type="checkbox" id="ivForceRelease" ${autoForceRel ? 'checked' : ''} /> 有电脑正在做也马上换人` +
    `</label>` +
    `<div style="display:flex;gap:8px;flex-wrap:wrap;">` +
      `<button type="button" class="primary sm" id="btnRunIntervene">马上接手</button>` +
      `<button type="button" class="sm" id="btnCopyHandoff">复制给别的 AI 软件</button>` +
    `</div>` +
  `</div></details>`;

  if (state.pro) {
    html += `<h4>技术细节</h4><pre>${esc(JSON.stringify(t, null, 2))}</pre>`;
  }
  const dBody = document.getElementById('dBody');
  dBody.innerHTML = html;
  const adviceBox = document.getElementById('dAdvice');
  if (adviceBox) drawAdvice(adviceBox, t);
  dBody.querySelectorAll('[data-review]').forEach(btn => {
    btn.onclick = () => {
      const verdict = btn.dataset.review;
      const note = btn.dataset.answer || document.getElementById('rvNote').value.trim();
      if (verdict === 'answer' && !note) {
        document.getElementById('rvNote').focus();
        return showToast('先写答案', 'warn');
      }
      if (verdict === 'redo' && !note && t.status !== 'blocked') {
        document.getElementById('rvNote').focus();
        return showToast('先写一句要改什么', 'warn');
      }
      submitReview(t, { verdict, note, selected: [...dBody.querySelectorAll('.art-check:checked')].map(el => el.value) }, btn, [...dBody.querySelectorAll('[data-review]')]);
    };
  });
  const runIvBtn = document.getElementById('btnRunIntervene');
  if (runIvBtn) {
    document.getElementById('ivCli').onchange = e => { document.getElementById('ivModelPick').innerHTML = FleetModels.html({ cli: e.target.value, node: nodeId }); };
    runIvBtn.onclick = async () => {
      const forceRelease = document.getElementById('ivForceRelease').checked;
      if (forceRelease && !await askConfirm('马上换人？', '如果现在有电脑正在做，它的成果不会被采用。', { okText: '换人', danger: true })) {
        return;
      }
      runIvBtn.disabled = true;
      runIvBtn.textContent = '正在交接...';
      try {
        const res = await fetch(apiUrl('/api/control/intervene', nodeId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repo: t.repo,
            task: t.id,
            cli: document.getElementById('ivCli').value,
            roleId: document.getElementById('ivRole').value,
            ...FleetModels.read(document.getElementById('ivModelPick')),
            instruction: document.getElementById('ivInstruction').value.trim(),
            forceRelease,
          }),
        }).then(async r => ({ ok: r.ok, data: await r.json() }));
        if (!res.ok) return showToast(res.data.error || '没能接手', 'bad');
        document.getElementById('drawer').close();
        showToast(`${cliLabel(res.data.cli)} 已接手 #${t.id}`);
        refresh();
      } catch (err) {
        showToast(err.message, 'bad');
      } finally {
        runIvBtn.disabled = false;
        runIvBtn.textContent = '马上接手';
      }
    };
  }
  const handoffBtn = document.getElementById('btnCopyHandoff');
  if (handoffBtn) {
    handoffBtn.onclick = async () => {
      const instruction = document.getElementById('ivInstruction')?.value.trim() || '请检查问题并完成修复';
      const cliPick = document.getElementById('ivCli')?.value || '';
      const bundle = [
        `请接手处理 Soloyard 任务：`,
        `- 仓库：${t.repo}`,
        `- 任务：#${t.id} ${t.title}（当前状态：${t.status}）`,
        t.note ? `- 说明：${t.note}` : '',
        lr.envelope ? `- 最近运行摘要：${lr.envelope.summary || ''}（测试退出码：${lr.envelope.localTestExitCode ?? '未配置'}）` : '',
        lr.log ? `- 最近日志尾部：\n\`\`\`\n${String(lr.log).slice(-1200)}\n\`\`\`` : '',
        `- 要做什么：${instruction}`,
        `- 可直接调用 MCP 工具 fleet_intervene 或命令行：`,
        `  soloyard tasks intervene --repo ${t.repo} --task ${t.id}${cliPick ? ` --cli ${cliPick}` : ''} --instruction ${JSON.stringify(instruction)} --force-release`,
      ].filter(Boolean).join('\n');
      const ok = await copyCmd(bundle);
      showToast(ok ? '已复制，粘贴给别的 AI 软件就行' : '复制失败', ok ? 'ok' : 'warn');
    };
  }
  dBody.querySelectorAll('[data-release-repo]').forEach(btn => {
    btn.onclick = () => releaseTaskClaim(btn.dataset.releaseRepo, Number(btn.dataset.releaseTask), btn.dataset.releaseNode);
  });
  const chg = document.getElementById('dChanges');
  if (chg) chg.ontoggle = () => { if (chg.open && !chg.dataset.read) { chg.dataset.read = '1'; showChanges(t, chg.querySelector('div')); } };
  const drawer = document.getElementById('drawer');
  drawer.dataset.repo = repo;
  drawer.dataset.taskId = String(id);
  const liveRun = findActiveRunForTask(repo, id, rid);
  if (liveRun?.progress) {
    document.getElementById('dRun').innerHTML = renderLiveProgressHtml(liveRun);
  }
  drawer.showModal();
  dBody.scrollTop = 0;
  if (!rid) return;

  // The log may sit on another computer, so it is filled in once it arrives.
  const token = `${repo}#${id}#${Date.now()}`;
  drawer.dataset.task = token;
  lr = await fetch(apiUrl(`/api/logs/${encodeURIComponent(rid)}`, nodeId)).then(r => (r.ok ? r.json() : {})).catch(() => ({}));
  if (!drawer.open || drawer.dataset.task !== token) return;
  const ev = lr.envelope;
  const testBadge = ev?.localTestExitCode === 0 ? '通过' : ev?.localTestExitCode == null ? '这个项目没设测试' : '没通过';
  const liveHtml = !ev ? renderLiveProgressHtml(findActiveRunForTask(repo, id, rid)) : '';
  document.getElementById('dRun').innerHTML = ev
    ? `<div class="banner"><div><b>${esc(roleLabel(ev.role, t.repo))}</b> 在 ${esc(ev.pc)} 上用 ${esc(cliLabel(ev.cli))} 做的 · 改了 ${esc(ev.filesChanged)} 个文件 · 测试：${esc(testBadge)}` +
      (ev.summary && ev.summary !== ev.headline ? `<details><summary>AI 的完整说明</summary><div style="white-space:pre-wrap;">${esc(ev.summary)}</div></details>` : '') +
      renderEvidenceBundleHtml(ev.evidence) +
      (ev.risks?.length ? `<br/>要留意：${esc(ev.risks.join('；'))}` : '') + `</div></div>`
    : (liveHtml || (t.status === 'running' ? '<div class="hint">正在做，做完这里会有说明</div>' : `<div class="hint">这次的记录在 ${esc(nodeName(nodeId))} 上没找到，可能已经清理掉了</div>`));
  const artsEl = document.getElementById('dArts');
  const arts = ev?.artifacts ?? [];
  if (artsEl && arts.length) {
    artsEl.innerHTML = `<div class="hint">${canAccept ? '勾选要留用的图，再点验收通过' : '这次交的图'}</div><div class="art-grid">${
      arts.map(a => {
        const p = typeof a === 'string' ? a : a.path;
        const src = apiUrl(`/api/artifact?repo=${encodeURIComponent(t.repo)}&path=${encodeURIComponent(p)}`, nodeId);
        return `<label><img src="${src}" alt="${esc(p)}" /><span>${canAccept ? `<input type="checkbox" class="art-check" value="${esc(p)}" /> ` : ''}${esc(p.split('/').pop())}</span></label>`;
      }).join('')
    }</div>`;
  }
  if (lr.log) {
    document.getElementById('dLog').innerHTML = `<details><summary>运行日志</summary><div style="margin:8px 0;"><button type="button" class="sm" id="btnCopyDrawerLog">复制日志</button></div><pre>${esc(lr.log)}</pre></details>`;
    document.getElementById('btnCopyDrawerLog').onclick = async () => {
      const ok = await copyCmd(lr.log);
      showToast(ok ? '已复制' : '复制失败', ok ? 'ok' : 'warn');
    };
  }
}

// --- New Task Dispatch Modal ---
function refreshNtRoles() {
  const proj = fleetProjects().find(p => p.repo === document.getElementById('ntRepo').value);
  const byRole = new Map();
  for (const r of proj?.roles ?? []) byRole.set(r.id, [...(byRole.get(r.id) ?? []), r]);
  document.getElementById('ntAssignee').innerHTML = '<option value="">谁有空谁做</option>' +
    [...byRole].map(([id, rs]) => `<option value="${esc(id)}">${esc(FleetPlain.roleName(id, rs))}（${esc(rs.map(r => [cliLabel(r.cli), r.nodeName].filter(Boolean).join(' · ')).join('；'))}）</option>`).join('');
}
// Only the tools that could really get this task: those of the chosen role, or of any role in the project.
function refreshNtModelTools() {
  const roles = fleetProjects().find(p => p.repo === document.getElementById('ntRepo').value)?.roles ?? [];
  const role = document.getElementById('ntAssignee').value;
  const clis = [...new Set(roles.filter(r => !role || r.id === role).flatMap(r => [r.cli, ...(r.fallbackClis ?? [])]).filter(Boolean))];
  const sel = document.getElementById('ntModelCli');
  sel.innerHTML = '<option value="">按岗位的设置</option>' + clis.map(c => `<option value="${esc(c)}">${esc(cliLabel(c))}</option>`).join('');
  sel.onchange = () => {
    document.getElementById('ntModelPick').innerHTML = sel.value ? FleetModels.html({ cli: sel.value, inherit: '按岗位的设置' }) : '<div class="hint">先在左边选 AI</div>';
  };
  sel.onchange();
}
function cliLabel(name) {
  const all = [...(state.doctor?.clis ?? []), ...(state.fleet?.nodes ?? []).flatMap(n => n.doctor?.clis ?? [])];
  return shortCliName(all.find(c => c.name === name)?.displayName || name || '');
}
// A task just handed out shows on the board at once, not only after the other computers have read it from GitHub.
let sentTasks = [];
function withSentTasks(tasks) {
  sentTasks = sentTasks.filter(s => Date.now() - s.sentAt < 120_000 && !tasks.some(t => t.repo === s.repo && t.id === s.id));
  return [...tasks, ...sentTasks];
}

function updateReviewOptions() {
  const mode = document.getElementById('ntReviewMode').value;
  const help = {
    auto: '交付后就能接着做下一项，AI 在后台验收。',
    manager: '直接交给总经理岗位，执行人不能自己验收。',
    manual: '任务交付后等你确认，不影响 AI 接手下一项。',
    step: '高度依赖的任务：下游必须等这项验收通过后才会开始。',
    concentrated: '先连续做完这一批，本项先暂缓单独验收，留到整批复核统一检查。',
    batch: '这是单独的复核任务。选定复核岗位，填写本批任务号和报告要求。全部通过后再检查整批成果。',
  };
  document.getElementById('ntReviewHelp').textContent = help[mode] ?? '';
  const wait = document.getElementById('ntDependsAccepted');
  if (mode === 'batch') {
    document.getElementById('ntMore').open = true;
    if (!wait.disabled) wait.dataset.previous = String(wait.checked);
    wait.checked = true;
  } else if (wait.disabled) {
    wait.checked = wait.dataset.previous === 'true';
  }
  wait.disabled = mode === 'batch';
}
document.getElementById('ntReviewMode').onchange = updateReviewOptions;

function openNewTaskModal() {
  showBoxError('ntError', '');
  if (!isLocalExecutiveNode()) return showToast('这台电脑只干活，请到主电脑上派任务', 'warn');
  const projects = fleetProjects();
  if (!projects.length) {
    openProjectModal(null);
    showToast('先加入一个项目，才能派任务', 'warn');
    return;
  }
  const repoSel = document.getElementById('ntRepo');
  repoSel.innerHTML = projects.map(p => `<option value="${esc(p.repo)}">${esc(p.displayName || p.repo.split('/').pop())}</option>`).join('');
  if (state.repo !== 'ALL' && projects.some(p => p.repo === state.repo)) repoSel.value = state.repo;
  refreshNtRoles();
  const names = [...new Set([state.localConfig?.pc, ...(state.localConfig?.peers ?? []).map(p => p.name || p.id)].filter(Boolean))];
  document.getElementById('ntTargetPc').innerHTML = '<option value="">哪台都行</option>' +
    names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  refreshNtReviewMode();
  document.getElementById('ntMore').open = false;
  updateReviewOptions();
  refreshNtModelTools();
  for (const id of ['ntDependsAccepted', 'ntNeedGpu', 'ntNeedComfy', 'ntNeedUnity', 'ntNeedRam', 'ntSlotHeavy', 'ntParallel']) document.getElementById(id).checked = false;
  for (const id of ['ntTitle', 'ntDepends', 'ntNote', 'ntWorkPaths']) document.getElementById(id).value = '';
  document.getElementById('newTaskModal').showModal();
  const way = localStorage.getItem('af_task_way') ?? (state.pro ? 'one' : 'goal');
  showTaskWay(way);
  setTimeout(() => document.getElementById(way === 'one' ? 'ntTitle' : 'gvGoal').focus(), 40);
}
document.getElementById('btnNewTask').onclick = openNewTaskModal;
function refreshNtReviewMode() {
  const repo = document.getElementById('ntRepo')?.value;
  const proj = (state.localConfig?.projects ?? []).find(p => p.repo === repo);
  const rawDef = proj?.reviewPolicy?.defaultMode || state.localConfig?.reviewPolicy?.defaultMode || 'auto';
  const defMode = rawDef === 'auto+batch' ? 'auto' : rawDef;
  document.getElementById('ntReviewMode').value = defMode;
}
document.getElementById('ntAssignee').addEventListener('change', () => refreshNtModelTools());
document.getElementById('ntRepo').onchange = () => { refreshNtRoles(); refreshNtModelTools(); refreshNtReviewMode(); updateReviewOptions(); };

document.getElementById('ntSubmit').onclick = async () => {
  showBoxError('ntError', '');
  const val = id => document.getElementById(id).value.trim();
  const checked = id => document.getElementById(id).checked;
  const title = val('ntTitle');
  if (!title) return showBoxError('ntError', '先写一句要做什么');
  const depends = val('ntDepends').split(/[,，\s、#]+/).filter(Boolean);
  if (depends.some(d => !/^[1-9]\d*$/.test(d))) return showBoxError('ntError', '“等哪几个任务做完”只能填任务号，例如：1, 2');
  const reviewMode = val('ntReviewMode');
  if (reviewMode === 'batch' && !val('ntAssignee')) return showBoxError('ntError', '请选择负责整批复核的岗位');
  if (reviewMode === 'batch' && !depends.length) return showBoxError('ntError', '整批复核需要填写当前任务表中的任务号');
  const picked = FleetModels.read(document.getElementById('ntModelPick'));
  const btn = document.getElementById('ntSubmit');
  btn.disabled = true;
  btn.textContent = '正在派...';
  try {
    // Always handed out by this console, whichever computer is being looked at; the others pick it up from GitHub.
    const res = await fetch('/api/tasks/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo: val('ntRepo'),
        title,
        assignee: val('ntAssignee'),
        note: val('ntNote'),
        reviewMode,
        ...(picked.model || picked.effort ? { ...picked, modelCli: val('ntModelCli') } : {}),
        ...(val('ntWorkPaths') ? { workPaths: val('ntWorkPaths') } : {}),
        dependsOn: depends.map(Number),
        dependsAccepted: checked('ntDependsAccepted'),
        needs: [['ntNeedGpu', 'gpu'], ['ntNeedComfy', 'comfyui'], ['ntNeedUnity', 'unity'], ['ntNeedRam', 'ram:high']].filter(([id]) => checked(id)).map(([, n]) => n),
        slots: checked('ntSlotHeavy') ? ['heavy'] : [],
        parallelGroup: checked('ntParallel') ? 'A' : '',
        targetNode: val('ntTargetPc'),
      }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showBoxError('ntError', res.data.error || '没派出去');
    document.getElementById('newTaskModal').close();
    sentTasks.push({ id: res.data.id, repo: val('ntRepo'), title, status: 'todo', assignee: val('ntAssignee'), doer: '', note: val('ntNote'), waits: depends.map(Number), sentAt: Date.now() });
    state.tasks = withSentTasks(state.tasks);
    render();
    showToast(res.data.warning ? `#${res.data.id} 已派出去。${res.data.warning}` : `#${res.data.id} 已派出去`, res.data.warning ? 'warn' : 'ok');
    await refresh();
  } catch (err) {
    showBoxError('ntError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '派出去';
  }
};
