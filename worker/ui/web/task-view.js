function findActiveRunsForTask(repo, taskId, runId = '') {
  const localPc = state.status?.pc || state.localConfig?.pc || nodeName('local');
  const raw = [
    ...(state.status?.activeRuns ?? []).map(r => (r ? { ...r, pc: r.pc || localPc } : null)),
    ...(state.fleet?.nodes ?? []).flatMap(n => (n.status?.activeRuns ?? []).map(r => (r ? { ...r, pc: r.pc || n.name || n.id } : null))),
  ].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const match = (runId && r.runId === runId) || (r.repo === repo && Number(r.task) === Number(taskId));
    if (!match) continue;
    const key = r.runId || `${r.kind || 'task'}:${r.pc}:${r.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function findActiveRunForTask(repo, taskId, runId = '') {
  const list = findActiveRunsForTask(repo, taskId, runId);
  if (runId) {
    const byId = list.find(r => r.runId === runId);
    if (byId) return byId;
  }
  return list[0] ?? null;
}

function nodeIdForPc(pc) {
  if (!pc) return null;
  if (state.localConfig?.pc === pc || state.status?.pc === pc || pc === 'local') return 'local';
  const node = (state.fleet?.nodes ?? []).find(n => n.id === pc || n.name === pc || n.status?.pc === pc);
  return node?.id ?? null;
}

function formatModelInfo(cli, model, pc = '') {
  const id = String(model ?? '').trim();
  const nodeId = nodeIdForPc(pc);
  const findName = target => (cli ? (FleetModels.modelsOf(cli, nodeId).find(m => m.id === target)?.name || FleetModels.modelsOf(cli).find(m => m.id === target)?.name || target) : target);
  if (id && id !== 'default') return { text: findName(id), badge: '' };
  const profModel = cli ? nodeProfilesForPc(pc)?.[cli]?.defaultModel : '';
  if (profModel) return { text: findName(profModel), badge: '默认' };
  const def = cli ? (FleetModels.defaultOf(cli, nodeId) ?? FleetModels.defaultOf(cli)) : null;
  return def?.name ? { text: def.name, badge: '默认' } : { text: '工具自定', badge: '' };
}

function formatModelLabel(cli, model, pc = '') {
  const { text, badge } = formatModelInfo(cli, model, pc);
  return badge ? `${text}（${badge}）` : text;
}

function formatEffortInfo(cli, model, effort, pc = '') {
  const e = String(effort ?? '').trim();
  if (e) return { text: FleetModels.effortName(e), badge: '' };
  const nodeId = nodeIdForPc(pc);
  const prof = cli ? nodeProfilesForPc(pc)?.[cli] : null;
  if (prof?.effort) return { text: FleetModels.effortName(prof.effort), badge: '默认' };
  const effModelId = (model && model !== 'default' ? model : '') || prof?.defaultModel || '';
  const m = cli
    ? (effModelId
      ? (FleetModels.modelsOf(cli, nodeId).find(x => x.id === effModelId) ?? FleetModels.modelsOf(cli).find(x => x.id === effModelId))
      : (FleetModels.defaultOf(cli, nodeId) ?? FleetModels.defaultOf(cli)))
    : null;
  return m?.effort ? { text: FleetModels.effortName(m.effort), badge: '默认' } : { text: '工具自定', badge: '' };
}

function formatEffortLabel(cli, model, effort, pc = '') {
  const { text, badge } = formatEffortInfo(cli, model, effort, pc);
  return badge ? `${text}（${badge}）` : text;
}

function nodeProfilesForPc(pc) {
  if (!pc) return state.localConfig?.modelProfiles ?? {};
  const node = (state.fleet?.nodes ?? []).find(n => n.id === pc || n.name === pc || n.status?.pc === pc);
  if (node?.config?.modelProfiles) return node.config.modelProfiles;
  if (state.localConfig?.pc === pc || state.status?.pc === pc) return state.localConfig?.modelProfiles ?? {};
  return state.localConfig?.modelProfiles ?? {};
}

function inferTaskExecMeta(t) {
  const note = String(t.note ?? '');
  const matches = [...note.matchAll(/执行[：:]\s*([^\s（(,，；;@]+)@([^\s（(,，；;]+)(?:[（(]([^）)]+)[）)])?/g)];
  const lastNote = matches.length ? matches[matches.length - 1] : null;
  const doerStr = String(t.claim?.role ? `${t.claim.role}@${t.claim.pc || ''}` : (t.doer || ''));
  const dm = doerStr.match(/^([^@\s]+)@([^\s]+)$/);
  const isDone = ['review', 'done'].includes(t.status);
  const roleId = t.claim?.role || (isDone && lastNote ? lastNote[1] : '') || dm?.[1] || t.assignee || '';
  const pcRaw = t.claim?.pc || (isDone && lastNote ? lastNote[2] : '') || dm?.[2] || t.targetPc || '';
  const roles = projectRoles(t.repo);
  const candidates = !pcRaw
    ? [...new Set(roles.filter(r => (roleId ? (r.id === roleId || (r.aliases ?? []).includes(roleId)) : !['lead', 'gm'].includes(r.id))).map(r => r.nodeName).filter(Boolean))]
    : [];
  const pcText = pcRaw || (candidates.length ? candidates.join(' / ') : '自动分配');
  const pcBadge = !pcRaw && candidates.length ? '自动' : '';
  const pcLookup = pcRaw || candidates[0] || '';
  const roleMatch = roles.find(r => (r.id === roleId || (r.aliases ?? []).includes(roleId)) && (!pcLookup || r.nodeName === pcLookup))
    || roles.find(r => r.id === roleId || (r.aliases ?? []).includes(roleId))
    || null;
  const cli = (isDone && lastNote?.[3] ? lastNote[3].trim() : '') || t.modelCli || roleMatch?.cli || '';
  const profiles = nodeProfilesForPc(pcLookup || roleMatch?.nodeName);
  const primary = !roleMatch?.cli || !cli || roleMatch.cli === cli;
  const taskMatchesCli = t.modelCli ? t.modelCli === cli : primary;
  const model = (taskMatchesCli && t.model) || (primary && roleMatch?.model) || profiles?.[cli]?.defaultModel || '';
  const effort = (taskMatchesCli && t.effort) || (primary && roleMatch?.effort) || profiles?.[cli]?.effort || '';
  return {
    tag: isDone && (lastNote || dm) ? '执行记录' : '预计配置',
    pc: pcLookup,
    pcText,
    pcBadge,
    cli,
    model,
    effort,
  };
}

function renderTaskStepperHtml(t) {
  const steps = ['待做', '执行', '验收', '完成'];
  let activeIdx = 0;
  let allDone = false;
  let isBad = false;
  let isCancelled = false;
  if (t.status === 'todo') activeIdx = 0;
  else if (t.status === 'running') activeIdx = 1;
  else if (t.status === 'review') activeIdx = 2;
  else if (t.status === 'done') { activeIdx = 3; allDone = true; }
  else if (t.status === 'blocked') { activeIdx = t.claim || t.lastRunId ? 1 : 0; isBad = true; }
  else if (t.status === 'cancelled') isCancelled = true;
  const items = [];
  steps.forEach((label, i) => {
    let cls = '';
    let text = label;
    if (isCancelled) {
      cls = 'muted';
      if (i === 0) text = '已放弃';
    } else if (allDone || i < activeIdx) {
      cls = 'done';
    } else if (i === activeIdx) {
      cls = isBad ? 'bad' : 'cur';
      if (isBad) text = t.question ? '待回答' : '卡住';
    }
    items.push(`<span class="step-node ${cls}"><span class="step-dot"></span><span>${esc(text)}</span></span>`);
    if (i < steps.length - 1) {
      items.push(`<span class="step-line ${!isCancelled && (allDone || i < activeIdx) ? 'done' : ''}"></span>`);
    }
  });
  return `<div class="task-stepper" aria-label="任务进度">${items.join('')}</div>`;
}

function renderTaskExecMetaHtml(t, { liveRuns = [], envelope = null } = {}) {
  const rows = [];
  const liveIds = new Set();
  for (const r of liveRuns) {
    if (r.runId) liveIds.add(r.runId);
    rows.push({
      tag: r.kind === 'review' ? '当前验收' : '当前执行',
      pc: r.pc || '',
      cli: r.cli || '',
      model: r.model || '',
      effort: r.effort || '',
    });
  }
  if (envelope && (!envelope.runId || !liveIds.has(envelope.runId))) {
    rows.push({
      tag: '实际执行',
      pc: envelope.pc || '',
      cli: envelope.cli || '',
      model: envelope.model || '',
      effort: envelope.effort || '',
    });
  }
  if (!rows.length) rows.push(inferTaskExecMeta(t));
  const rowHtml = r => {
    const modelInfo = formatModelInfo(r.cli, r.model, r.pc);
    const effortInfo = formatEffortInfo(r.cli, r.model, r.effort, r.pc);
    const cell = (k, text, badge = '') =>
      `<div class="exec-meta-item"><span class="exec-meta-k">${esc(k)}</span><span class="exec-meta-v"><span>${esc(text)}</span>${badge ? `<span class="meta-badge">${esc(badge)}</span>` : ''}</span></div>`;
    return `<div class="exec-meta-row">` +
      `<span class="pill exec-meta-tag">${esc(r.tag)}</span>` +
      `<div class="exec-meta-grid">` +
        cell('设备', r.pcText || r.pc || '自动分配', r.pcBadge || '') +
        cell('软件', r.cli ? cliLabel(r.cli) : '未指定') +
        cell('模型', modelInfo.text, modelInfo.badge) +
        cell('思考', effortInfo.text, effortInfo.badge) +
      `</div></div>`;
  };
  return `<div class="exec-meta-box">${rows.map(rowHtml).join('')}</div>`;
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
  const top = el.scrollTop;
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
  el.scrollTop = top;
}

let activeStatsView = null;
function openStatsModal() {
  activeStatsView = FleetStats.mount(document.getElementById('statsBody'), {
    pro: state.pro, repo: state.repo === 'ALL' ? '' : state.repo,
    names: { cli: cliLabel, repo: projectDisplayLabel, role: id => FleetPlain.roleName(id, fleetProjects().flatMap(p => p.roles).filter(r => r.id === id)) },
    onOpen: (repo, id) => (state.tasks.some(t => t.repo === repo && t.id === id) ? openTask(repo, id) : showToast('这个任务已经归档，在项目的 docs/tasks/done.md 里', 'warn')),
  });
  document.getElementById('statsModal').showModal();
}

// How many proposed lines wait for a yes, as the computers last read it.
const memoryOf = repo => (state.memory?.[repo]?.until > Date.now() ? state.memory[repo] : null) ?? [state.status, ...(state.fleet?.nodes ?? []).map(n => n.status)].map(s => s?.memory?.[repo]).find(Boolean) ?? null;
let activeMemoryView = null;

function paintMemoryBadgeAndOption(repo, counts) {
  const waiting = Number(counts?.waiting ?? 0);
  const active = Number(counts?.active ?? 0);
  const pick = document.getElementById('memoryRepo');
  if (pick) {
    const opt = [...pick.options].find(o => o.value === repo);
    if (opt) opt.textContent = `${projectDisplayLabel(repo)}${waiting ? `（${waiting} 条待确认）` : ''}`;
  }
  const badge = document.getElementById('memorySummaryBadge');
  if (badge && document.getElementById('memoryModal')?.open && pick?.value === repo) {
    badge.textContent = waiting ? `已定 ${active} 条 · ${waiting} 条待确认` : `已定 ${active} 条`;
  }
}

function applyMemoryCounts(repo, counts) {
  const next = { enabled: counts?.enabled !== false, active: Number(counts?.active ?? 0), waiting: Number(counts?.waiting ?? 0) };
  state.memory = { ...state.memory, [repo]: { ...next, until: Date.now() + 6 * 60_000 } };
  if (state.status) {
    state.status.memory = { ...(state.status.memory ?? {}), [repo]: next };
  }
  if (state.fleet?.nodes?.length) {
    for (const n of state.fleet.nodes) {
      if (n?.isLocal && n.status) n.status.memory = { ...(n.status.memory ?? {}), [repo]: next };
    }
  }
  paintMemoryBadgeAndOption(repo, next);
}

function syncMemoryState(repo, mem) {
  const counts = {
    enabled: mem?.enabled !== false,
    active: (mem?.records ?? []).filter(x => x.status === 'active').length,
    waiting: (mem?.records ?? []).filter(x => x.status === 'candidate').length,
  };
  applyMemoryCounts(repo, counts);
  render();
}

function openMemoryModal(repo = '') {
  const projects = fleetProjects();
  if (!projects.length) return showToast('先加入一个项目', 'warn');
  const pick = document.getElementById('memoryRepo');
  const want = repo || (state.repo !== 'ALL' ? state.repo : '') || [...projects].sort((a, b) => (memoryOf(b.repo)?.waiting ?? 0) - (memoryOf(a.repo)?.waiting ?? 0))[0].repo;
  pick.innerHTML = projects.map(p => `<option value="${esc(p.repo)}" ${p.repo === want ? 'selected' : ''}>${esc(projectDisplayLabel(p.repo))}${memoryOf(p.repo)?.waiting ? `（${memoryOf(p.repo).waiting} 条待确认）` : ''}</option>`).join('');
  pick.style.display = projects.length > 1 ? '' : 'none';
  const show = () => {
    const cur = memoryOf(pick.value);
    const badge = document.getElementById('memorySummaryBadge');
    if (badge) badge.textContent = cur ? (cur.waiting ? `已定 ${Number(cur.active ?? 0)} 条 · ${cur.waiting} 条待确认` : `已定 ${Number(cur.active ?? 0)} 条`) : '';
    // A fresh box, so an answer for the project shown before cannot land in this one.
    const box = document.createElement('div');
    document.getElementById('memoryBody').replaceChildren(box);
    activeMemoryView = FleetMemory.mount(box, {
      repo: pick.value, branch: getProjectMeta(pick.value)?.branch || 'dev', toast: showToast,
      onChange: syncMemoryState,
    });
  };
  pick.onchange = show;
  const dlg = document.getElementById('memoryModal');
  if (!dlg.open) dlg.showModal();
  show();
  return dlg;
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
    const what = { answer: 'AI 有事问你', decide: '有件事要你定', stuck: '有任务卡住了', held: '有任务开不了工', nobody: '有任务没人能接', deadwait: '有任务一直等不到', loop: '有任务互相在等', accept: '有任务做完了，等你验收' }[need];
    try {
      const n = new Notification(fresh.length > 1 ? `有 ${fresh.length} 件事要你处理` : what, { body: `${projectDisplayLabel(t.repo)} #${t.id} ${t.title}`, tag: 'agent-fleet' });
      n.onclick = () => { window.focus(); openTask(t.repo, t.id); n.close(); };
    } catch { /* some phones only allow it from a service worker */ }
  }
  return new Set([...keys.keys()].filter(k => !inboxSeen.has(k)));
}
const needOf = t => FleetPlain.needsYou(t, hasReviewer(t), t.status === 'todo' ? taskWhy(t) : null);
function seenInbox(t) {
  const k = inboxKey(t, needOf(t));
  if (!inboxSeen || inboxSeen.has(k)) return;
  inboxSeen.add(k);
  try { localStorage.setItem('af_seen', JSON.stringify([...inboxSeen].slice(-300))); } catch { /* private window */ }
  renderInbox();
}

// Everything that waits for the person, on top of the page, so nobody has to hunt through the board for it.
function renderInbox() {
  const el = document.getElementById('inbox');
  const rank = { held: 0, answer: 1, decide: 2, stuck: 3, nobody: 3, deadwait: 3, loop: 3, accept: 4 };
  const mine = state.tasks.filter(t => state.repo === 'ALL' || t.repo === state.repo)
    .map(t => ({ t, need: needOf(t) }))
    // Waiting for another task is nothing to act on, as long as that wait still stands.
    .filter(x => x.need && !(adviceFor(x.t)?.result?.action === 'wait' && waitStands(x.t)))
    .sort((a, b) => rank[a.need] - rank[b.need]);
  document.title = `${mine.length ? `(${mine.length}) ` : ''}Soloyard 控制台`;
  const unseen = noteInbox(mine);
  el.style.display = mine.length ? '' : 'none';
  if (!mine.length) { el.innerHTML = ''; return; }
  const LIMIT = 4;
  const row = ({ t, need }) => {
    const [tag, cls, go] = { answer: ['等你回答', 'warn', '自己写'], decide: ['要你定', 'warn', '去决定'], stuck: ['卡住了', 'bad', '看原因'], held: ['开不了工', 'bad', '看原因'], nobody: ['没人能接', 'bad', '去解决'], deadwait: ['一直等不到', 'bad', '去解决'], loop: ['互相在等', 'bad', '去解决'], accept: ['等你验收', '', '去验收'] }[need];
    const why = need === 'answer' ? t.question.text
      : need === 'decide' ? FleetPlain.askReason(t.note)
        : need === 'stuck' ? taskWhy(t).text.replace(/^卡住原因：/, '') : ['held', 'nobody', 'deadwait', 'loop'].includes(need) ? taskWhy(t).text : '做完了，看一眼行不行';
    const adv = adviceFor(t);
    const advice = adv?.state === 'ready' ? adv : null;
    const picks = need === 'answer' ? t.question.options.slice(0, 4) : [];
    const id = `data-inbox-repo="${esc(t.repo)}" data-inbox-task="${esc(t.id)}"`;
    return `<div class="inbox-row"><div class="inbox-text"><div>${unseen.has(inboxKey(t, need)) ? '<span class="inbox-new" role="img" aria-label="还没看过" title="还没看过"></span> ' : ''}<span class="pill ${cls}">${tag}</span> <b data-no-i18n>#${esc(t.id)} ${esc(t.title)}</b> <span class="hint">${esc(projectDisplayLabel(t.repo))}</span></div>` +
      (advice ? `<div class="inbox-why"><b>主控 AI：</b>${esc(advice.result.cause)}</div>` : why ? `<div class="inbox-why">${esc(why)}</div>` : '') +
      (adv?.state === 'checking' ? '<div class="hint">主控 AI 正在看…</div>' : '') + `</div><div class="inbox-actions">` +
      (advice?.label ? `<button type="button" class="primary" ${id} data-inbox-advice="1" title="${esc(advice.result.note || '')}">按推荐解决：${esc(advice.label)}</button>` : '') +
      (need === 'held' ? `<button type="button" class="primary" ${id} data-inbox-close="1">关掉它们并开工</button>` : '') +
      picks.map(o => `<button type="button" ${id} data-inbox-answer="${esc(o)}">${esc(o)}</button>`).join('') +
      `<button type="button" class="${picks.length || advice?.label || need === 'held' ? '' : 'primary'}" ${id}>${picks.length || need !== 'answer' ? go : '去回答'}</button></div></div>`;
  };
  const shown = state.inboxAll ? mine : mine.slice(0, LIMIT);
  const at = el.querySelector('.inbox-rows')?.scrollTop ?? 0;
  el.innerHTML = `<h2>要你处理 <span class="col-count">${mine.length}</span>${canAskNotify() ? ' <button type="button" class="link-btn hint" id="inboxNotify">有新的弹出来提醒我</button>' : ''}</h2><div class="inbox-rows">${shown.map(row).join('')}</div>` +
    (mine.length > LIMIT ? `<button type="button" class="link-btn hint" id="inboxMore">${state.inboxAll ? '收起' : `还有 ${mine.length - LIMIT} 件，全部显示`}</button>` : '');
  el.querySelector('.inbox-rows').scrollTop = at;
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
      if (btn.dataset.inboxClose) closeHolders(t, btn);
      else if (btn.dataset.inboxAdvice) adviceCall('/api/advice/apply', t, btn);
      else if (btn.dataset.inboxAnswer) submitReview(t, { verdict: 'answer', note: btn.dataset.inboxAnswer }, {});
      else openTask(t.repo, t.id);
    };
  });
}

// Same rule as knownAdvice: asked to be there in person, or not started and something it names is unfinished.
function waitStands(t) {
  if (t.inPerson) return true;
  if (/执行[：:]|(?:开始|完成) \d{4}-/.test(t.note ?? '')) return false;
  return (t.waits ?? []).some(id => state.tasks.some(x => x.repo === t.repo && x.id === id && !(t.waitsAccepted?.includes(id) ? ['done'] : ['done', 'review']).includes(x.status)));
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
  if (path.endsWith('/apply')) {
    const action = adviceFor(t)?.result?.action;
    return decide(t, action === 'accept' ? 'done' : 'todo', async () => {
      state.advice = await postJson(path, { repo: t.repo, task: t.id });
      return `#${t.id} 已按推荐处理`;
    });
  }
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在处理...';
  try {
    state.advice = await postJson(path, { repo: t.repo, task: t.id });
    watchAdvice();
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

// Every button that moves a task goes through here: the card moves the moment it is pressed, and back if it did not work.
// `texts`: what was written in the window, by field id, so that nothing typed is lost then.
// Kept until the window is open again, which may be later when another one is open now.
const keptTexts = new Map();
async function decide(t, status, send, texts = {}) {
  const key = taskKey(t);
  const before = decidedTasks.get(key);
  if (before?.sending) {
    showToast(`#${t.id} 正在提交，稍等一下`, 'warn');
    return false;
  }
  const now = state.tasks.find(x => taskKey(x) === key) ?? t;
  decidedTasks.set(key, { was: now.status, note: now.note, claim: claimId(now), status, at: Date.now(), sending: true });
  state.tasks = withSentTasks(state.tasks);
  document.getElementById('drawer').close();
  render();
  try {
    const said = await send();
    keptTexts.delete(key);
    decidedTasks.set(key, { ...decidedTasks.get(key), at: Date.now(), sending: false });
    state.tasks = withSentTasks(state.tasks);
    render();
    showToast(said);
    refresh();
    return true;
  } catch (err) {
    // An earlier decision the list has not caught up with still holds.
    if (before) decidedTasks.set(key, before);
    else decidedTasks.delete(key);
    state.tasks = state.tasks.map(x => (taskKey(x) === key ? now : x));
    render();
    showToast(`#${t.id} 没成功，已退回原样：${err.message}`, 'bad');
    if (Object.values(texts).some(Boolean)) {
      keptTexts.set(key, texts);
      // Not awaited: the fields are there at once, only the run log is still on its way.
      if (!document.querySelector('dialog[open]')) openTask(t.repo, t.id);
    }
    refresh();
    return false;
  }
}

function submitReview(t, { verdict, note = '', selected = [] }, texts = { rvNote: note }) {
  const nodeId = taskNode(t);
  return decide(t, verdict === 'accept' ? 'done' : 'todo', async () => {
    // This console writes plan.md on GitHub itself; the working computer picks the change up from there.
    const out = await postJson('/api/tasks/review', { repo: t.repo, branch: getProjectMeta(t.repo)?.branch || 'dev', task: t.id, verdict, note, selected, startNow: true });
    if (nodeId !== 'local') fetch(apiUrl('/api/control/resync', nodeId), { method: 'POST' }).catch(() => {});
    return out.already === 'same' ? `#${t.id} 刚才已经打回过了` : out.already === 'added' ? `#${t.id} 刚才已经打回过了，这句已补进要求里`
      : verdict === 'accept' ? `#${t.id} 已验收` : verdict === 'answer' ? `已回答，#${t.id} 会接着做` : `#${t.id} 已重新派出去`;
  }, texts);
}

function quotaWaitLabel(t) {
  return t.claim?.status === 'quota_wait' ? '等额度恢复' : '';
}

const STEP_WORDS = { sent: '派出', start: '开始', done: '交回', blocked: '卡住', redo: '打回', answer: '回答', ask: '提问', again: '系统让它接着改', dropped: '不做了', restored: '放回待做', reassigned: '换人', accept: '验收通过', passUp: '交给总经理', askUser: '要你定' };
const STEP_ICONS = { accept: ['✓', 'ok'], redo: ['↩', 'warn'], blocked: ['!', 'bad'], askUser: ['!', 'bad'], done: ['▶', 'primary'], start: ['▶', 'primary'] };
const STEPS_SHOWN = 3;

// What happened when, one line each, the newest last.
function timelineHtml(t) {
  const { events, totalMs } = FleetPlain.timeline(t);
  if (!events.length) return '';
  const row = e => {
    const who = e.who ? FleetPlain.whoText(e.who, { roles: projectRoles(t.repo), cliName: cliLabel }) : '';
    const [glyph, tone] = STEP_ICONS[e.kind] ?? ['•', ''];
    const isLong = e.text && e.text.length > 80;
    return `<li><span class="step-icon ${tone}">${glyph}</span><span data-no-i18n>${esc(FleetPlain.clock(e.at))}</span> <b>${STEP_WORDS[e.kind]}</b>` +
      (who ? ` · <span>${esc(who)}</span>` : '') +
      (e.durMs ? ` · <span>${esc(`用时 ${FleetPlain.spanText(e.durMs)}`)}</span>` : '') +
      (e.text ? `<div class="step-text${isLong ? ' clamped' : ''}"${isLong ? ' title="点击展开/收起"' : ''} data-no-i18n>${esc(e.text)}</div>` : '') + '</li>';
  };
  const older = events.slice(0, -STEPS_SHOWN);
  return `<h4>经过</h4>` +
    (older.length ? `<details><summary>${esc(`更早的 ${older.length} 条`)}</summary><ul class="steps">${older.map(row).join('')}</ul></details>` : '') +
    `<ul class="steps">${events.slice(-STEPS_SHOWN).map(row).join('')}</ul>` +
    (totalMs ? `<div class="hint">${esc(`一共做了 ${FleetPlain.spanText(totalMs)}`)}</div>` : '');
}

async function releaseTaskClaim(repo, task, nodeId = state.activeNode) {
  const expectedSha = state.tasks.find(t => t.repo === repo && t.id === task)?.claim?.sha;
  if (!await askConfirm(`放开任务 #${task}？`, '别的电脑可以重新接它。如果现在有电脑正在做，它的成果不会被采用。', { okText: '放开', danger: true })) return;
  const t = state.tasks.find(x => x.repo === repo && x.id === task) ?? { repo, id: task, status: 'running' };
  await decide(t, 'todo', async () => {
    await postJson(apiUrl('/api/control/release-claim', nodeId), { repo, task, expectedSha });
    return `#${task} 已放开，会重新排队`;
  });
}

// Only the repo and the task are sent: the computer with the folder works out the programs itself.
async function closeHolders(t, btn) {
  const node = t.held.node ?? state.activeNode;
  if (!await askConfirm('关掉这些程序？', `${t.held.pc} 上的 ${t.held.programs.join('、')} 会被强制关掉，里面没保存的内容会丢。`, { okText: '关掉并开工', danger: true })) return;
  await withBusy(btn, '正在关...', async () => {
    await postJson(apiUrl('/api/control/close-holders', node), { repo: t.repo, task: t.id });
    delete (state.tasks.find(x => taskKey(x) === taskKey(t)) ?? t).held;
    showToast(`#${t.id} 占着的程序关掉了，马上开工`);
    render();
    scheduleRefresh({ fresh: true });
  });
}

// Drop, bring back, hand over, stop waiting. Updates the UI immediately and rolls back on error.
async function editTask(t, body, btn, said) {
  const key = taskKey(t);
  const before = decidedTasks.get(key);
  if (before?.sending) {
    showToast(`#${t.id} 正在提交，稍等一下`, 'warn');
    return;
  }
  const now = state.tasks.find(x => taskKey(x) === key) ?? t;
  const nextStatus = body.action === 'drop' ? 'cancelled'
    : body.action === 'restore' ? 'todo'
      : body.action === 'unwait' ? now.status
        : (now.status === 'blocked' && now.question) ? 'blocked' : 'todo';
  const optWaits = body.action === 'unwait' ? (now.waits ?? []).filter(id => id !== body.waitFor) : now.waits;
  const optPatch = {
    waits: optWaits,
    ...(body.action === 'unwait' ? { waitLoop: null, parallelWait: '' } : {}),
    ...(body.action === 'reassign' ? { assignee: body.assignee, targetPc: body.targetPc && now.targetPc ? body.targetPc : now.targetPc, question: nextStatus === 'blocked' ? now.question : null } : {}),
  };
  decidedTasks.set(key, { was: now.status, note: now.note, claim: claimId(now), status: nextStatus, at: Date.now(), sending: true, patch: optPatch });
  state.tasks = withSentTasks(state.tasks);
  render();
  const drawer = document.getElementById('drawer');
  if (drawer.open && drawer.dataset.repo === t.repo && Number(drawer.dataset.taskId) === t.id) openTask(t.repo, t.id);
  try {
    const out = await postJson('/api/tasks/edit', { repo: t.repo, branch: getProjectMeta(t.repo)?.branch || 'dev', task: t.id, seenNote: now.note ?? '', ...body });
    const status = { 放弃: 'cancelled', 阻塞: 'blocked', 已做: now.status }[out.status] ?? 'todo';
    decidedTasks.set(key, {
      was: now.status, note: now.note, claim: claimId(now), status, at: Date.now(), sending: false,
      patch: { note: out.note, waits: optWaits, waitLoop: null, parallelWait: '', ...(body.action === 'reassign' ? { assignee: body.assignee, targetPc: body.targetPc && now.targetPc ? body.targetPc : now.targetPc, question: status === 'blocked' ? now.question : null } : {}) },
    });
    state.tasks = withSentTasks(state.tasks);
    render();
    if (drawer.open && drawer.dataset.repo === t.repo && Number(drawer.dataset.taskId) === t.id) openTask(t.repo, t.id);
    showToast(said);
    refresh();
  } catch (err) {
    if (before) decidedTasks.set(key, before);
    else decidedTasks.delete(key);
    state.tasks = state.tasks.map(x => (taskKey(x) === key ? now : x));
    render();
    if (drawer.open && drawer.dataset.repo === t.repo && Number(drawer.dataset.taskId) === t.id) openTask(t.repo, t.id);
    showToast(`没改成，已退回原样：${err.message}`, 'bad');
  }
}

async function dropTask(t, btn) {
  const waiting = state.tasks.filter(x => x.repo === t.repo && !['done', 'cancelled'].includes(x.status) && x.waits?.includes(t.id));
  const note = await askText({
    title: `不做了：#${t.id} ${t.title}`,
    hint: `${waiting.length ? `还有 ${waiting.map(x => `#${x.id}`).join('、')} 在等它，要到那几个任务里点“不等了”才会开始。` : '没有别的任务在等它。'}以后可以放回来。原因可以不写：`,
    okText: '不做了',
  });
  if (note === null || note === undefined) return;
  editTask(t, { action: 'drop', note }, btn, `#${t.id} 不做了`);
}

// The nodes that could matter for who takes a task, as `why` sees them.
function fixHtml(t, why, pick) {
  if (!isLocalExecutiveNode() || t.sending) return '';
  if (why?.fix === 'unwait') return `<div id="dFix" class="review-actions" style="margin:0 0 10px;"><button type="button" class="primary" data-unwait="${esc(why.waitFor)}">${esc(`不等 #${why.waitFor} 了`)}</button></div>` +
    (why.loop ? `<div class="hint" style="margin:-4px 0 10px;">${esc(`点了之后 #${t.id} 先做，其余的照旧等它。`)}</div>` : '');
  if (why?.fix !== 'reassign' && !pick) return '';
  const list = FleetPlain.takers(t, { nodes: whyNodes(t), cliName: cliLabel }).filter(x => x.role !== pick?.not);
  return `<div id="dFix" class="review-box"><b>换人做</b>` + (list.length
    ? `<div class="review-actions" style="margin-top:6px;">${list.map(x => `<button type="button" data-take="${esc(x.role)}" data-take-pc="${esc(x.pc)}">${esc([FleetPlain.roleName(x.role, projectRoles(t.repo)), x.pc, cliLabel(x.cli)].filter(Boolean).join(' · '))}</button>`).join('')}</div>`
    : '<div class="hint">现在没有岗位能接：到项目设置里加一个岗位，或者点“不做了”。</div>') + '</div>';
}

const STATUS_WORDS = { todo: '待做', running: '正在做', review: '待验收', blocked: '卡住了', done: '已验收', cancelled: '已放弃' };
const statusWord = t => (t.status === 'blocked' && t.question ? '有事要问' : STATUS_WORDS[t.status] || t.status);
const drawnAs = t => JSON.stringify([t.status, t.note, claimId(t), t.question?.text, t.held?.programs]);

// The open window keeps up with its task. It is only redrawn when nothing of the reader's would be lost.
function followDrawer() {
  const drawer = document.getElementById('drawer');
  if (!drawer.open || !drawer.dataset.drawn) return;
  const { repo } = drawer.dataset;
  const id = Number(drawer.dataset.taskId);
  const t = state.tasks.find(x => x.repo === repo && x.id === id);
  const body = document.getElementById('dBody');
  let banner = document.getElementById('dStale');
  if (t && drawnAs(t) === drawer.dataset.drawn) return banner?.remove();
  const busy = [...body.querySelectorAll('textarea')].some(el => el.value.trim()) || body.querySelector('.art-check:checked, details[open]');
  if (t && !busy) {
    const at = [drawer.scrollTop, body.scrollTop];
    openTask(repo, id, drawer.dataset.replace ? { not: drawer.dataset.replace } : null);
    [drawer.scrollTop, body.scrollTop] = at;
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'dStale';
    banner.className = 'banner warn';
    body.prepend(banner);
  }
  const now = t ? drawnAs(t) : '';
  if (banner.dataset.now === now && banner.firstChild) return;
  banner.dataset.now = now;
  banner.innerHTML = t
    ? `<div>这个任务刚刚变了：现在是<b>${esc(statusWord(t))}</b></div><button type="button" class="sm">看最新的</button>`
    : '<div>这个任务已经不在任务表里了</div>';
  const look = banner.querySelector('button');
  if (look) look.onclick = () => openTask(repo, id);
}

async function openTask(repo, id, pick = null) {
  const t = state.tasks.find(x => x.repo === repo && x.id === id);
  if (!t) return;
  seenInbox(t);
  const nodeId = taskNode(t);
  document.getElementById('dTitle').textContent = `#${t.id} ${t.title}`;
  const stText = quotaWaitLabel(t) || statusWord(t);
  const branch = getProjectMeta(t.repo)?.branch || 'dev';
  const liveRuns = findActiveRunsForTask(repo, id, t.claim?.runId || t.lastRunId || '');
  let html = `<p class="meta">${esc(projectDisplayLabel(t.repo))} · <b>${esc(stText)}</b> · ${esc(taskWho(t) || '谁有空谁做')}</p>`;
  html += renderTaskStepperHtml(t);
  html += `<div id="dExecMeta">${renderTaskExecMetaHtml(t, { liveRuns })}</div>`;
  const schedChips = renderTaskScheduleChips(t);
  if (schedChips) html += `<div class="meta" style="margin:4px 0 8px;">${schedChips}</div>`;
  if (!t.question) html += whyHtml(t).replace(/<button[^>]*card-fix[^]*?<\/button>/, '');
  if (['todo', 'blocked'].includes(t.status) && !t.claim) html += fixHtml(t, taskWhy(t), pick);
  document.getElementById('drawer').dataset.replace = pick?.not ?? '';
  if (t.status === 'todo' && t.held) html += '<div style="margin:0 0 10px;"><button type="button" class="primary" id="btnCloseHolders">关掉它们并开工</button></div>';
  html += timeHtml(t);
  if (t.claim?.status === 'quota_wait' && t.quotaWait?.manualAction) html += `<div class="banner"><div>${esc(t.quotaWait.manualAction)}</div></div>`;
  const lineOpts = { roles: projectRoles(t.repo), cliName: cliLabel, hideQuestion: Boolean(t.question) };
  // The steps have their own list; here stays what was asked for, and the whole record behind a fold.
  const asked = FleetPlain.noteLines(FleetPlain.timeline(t).rest, lineOpts);
  const lines = FleetPlain.noteLines(t.note, lineOpts);
  if (['review', 'blocked'].includes(t.status)) html += `<div id="dAdvice" data-task="${esc(`${t.repo}#${t.id}`)}"></div>`;
  const block = list => `<div class="task-result">${list.map(l => `<div>${esc(l)}</div>`).join('')}</div>`;
  const askedText = asked.join('\n');
  const clampBrief = askedText.length > 150 || asked.length > 3;
  if (asked.length) {
    html += clampBrief
      ? `<div class="task-brief"><div class="task-result clamped">${asked.map(l => `<div>${esc(l)}</div>`).join('')}</div><button type="button" class="brief-toggle" data-brief-toggle>展开全部</button></div>`
      : block(asked);
  } else if (!lines.length && !liveRuns.length && !FleetPlain.timeline(t).events.length) {
    html += '<div class="task-result">没有说明</div>';
  }
  html += timelineHtml(t);
  if (lines.length > asked.length) html += `<details><summary>看完整记录</summary>${block(lines)}</details>`;
  if (t.claim) html += `<div style="margin:8px 0;"><button type="button" class="sm" data-release-repo="${esc(t.repo)}" data-release-task="${esc(t.id)}" data-release-node="${esc(nodeId)}">放开这个任务</button> <span class="hint">一直没动静时用</span></div>`;
  let lr = {};
  const rid = t.claim?.runId || t.lastRunId;
  html += `<div id="dRun">${rid ? '<div class="hint">读取执行记录…</div>' : ''}</div>`;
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
  html += `<details ${t.status === 'cancelled' ? 'hidden' : ''}><summary>换一个 AI 马上接手</summary><div style="margin-top:8px;">` +
    (hasPeers() ? `<div class="hint" style="margin-bottom:6px;">在 ${esc(nodeName(nodeId))} 上做</div>` : '') +
    `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">` +
      `<select id="ivCli" aria-label="用哪个 AI">${ivCliChoices.map(c => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('')}</select>` +
      `<select id="ivRole" aria-label="用哪个岗位">` +
        projRoles.map(r => `<option value="${esc(r.id)}" ${r.id === ivRole?.id ? 'selected' : ''}>${esc(roleLabel(r.id, t.repo))}</option>`).join('') +
        `<option value="intervene">临时帮忙</option>` +
      `</select>` +
    `</div>` +
    `<div id="ivModelPick" class="detail-only" style="margin-bottom:8px;">${FleetModels.html({ cli: ivCliChoices[0]?.value ?? '', node: nodeId, fallbackModel: ivRole?.model ?? '', fallbackEffort: ivRole?.effort ?? '' })}</div>` +
    `<textarea id="ivInstruction" rows="3" placeholder="告诉它哪里有问题、要怎么做" style="margin-bottom:8px;"></textarea>` +
    `<label class="hint" style="display:flex;gap:6px;align-items:center;margin-bottom:10px;">` +
      `<input type="checkbox" id="ivForceRelease" ${autoForceRel ? 'checked' : ''} /> 有电脑正在做也马上换人` +
    `</label>` +
    `<div style="display:flex;gap:8px;flex-wrap:wrap;">` +
      `<button type="button" class="primary sm" id="btnRunIntervene">马上接手</button>` +
      `<button type="button" class="sm" id="btnCopyHandoff">复制给别的 AI 软件</button>` +
    `</div>` +
  `</div></details>`;

  if (isLocalExecutiveNode() && !t.claim && !t.reviewingBy && !t.sending && ['todo', 'blocked', 'review'].includes(t.status)) {
    html += '<div style="margin:8px 0;"><button type="button" class="sm" id="btnDrop">不做了</button></div>';
  } else if (isLocalExecutiveNode() && t.status === 'cancelled') {
    html += '<div style="margin:8px 0;"><button type="button" class="primary" id="btnRestore">重新放回待做</button></div>';
  }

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
      // A ready-made answer was not typed: only what stands in the box is put back.
      submitReview(t, { verdict, note, selected: [...dBody.querySelectorAll('.art-check:checked')].map(el => el.value) }, { rvNote: document.getElementById('rvNote').value });
    };
  });
  const runIvBtn = document.getElementById('btnRunIntervene');
  if (runIvBtn) {
    document.getElementById('ivCli').onchange = e => {
      const r = projRoles.find(x => x.id === document.getElementById('ivRole').value);
      const same = r?.cli === e.target.value;
      document.getElementById('ivModelPick').innerHTML = FleetModels.html({ cli: e.target.value, node: nodeId, fallbackModel: same ? r?.model ?? '' : '', fallbackEffort: same ? r?.effort ?? '' : '' });
    };
    runIvBtn.onclick = async () => {
      const forceRelease = document.getElementById('ivForceRelease').checked;
      if (forceRelease && !await askConfirm('马上换人？', '如果现在有电脑正在做，它的成果不会被采用。', { okText: '换人', danger: true })) {
        return;
      }
      const body = {
        repo: t.repo,
        task: t.id,
        cli: document.getElementById('ivCli').value,
        roleId: document.getElementById('ivRole').value,
        ...FleetModels.read(document.getElementById('ivModelPick')),
        instruction: document.getElementById('ivInstruction').value.trim(),
        forceRelease,
      };
      decide(t, 'running', async () => {
        const out = await postJson(apiUrl('/api/control/intervene', nodeId), body);
        return `${cliLabel(out.cli)} 已接手 #${t.id}`;
      }, { ivInstruction: body.instruction });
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
  dBody.querySelector('[data-unwait]')?.addEventListener('click', e => {
    const waitFor = Number(e.currentTarget.dataset.unwait);
    editTask(t, { action: 'unwait', waitFor }, e.currentTarget, `#${t.id} 不再等 #${waitFor}`);
  });
  dBody.querySelectorAll('[data-take]').forEach(btn => {
    btn.onclick = () => editTask(t, { action: 'reassign', assignee: btn.dataset.take, targetPc: btn.dataset.takePc }, btn, `#${t.id} 换人做了`);
  });
  document.getElementById('btnDrop')?.addEventListener('click', e => dropTask(t, e.currentTarget));
  document.getElementById('btnRestore')?.addEventListener('click', e => editTask(t, { action: 'restore' }, e.currentTarget, `#${t.id} 放回待做了`));
  const closeBtn = document.getElementById('btnCloseHolders');
  if (closeBtn) closeBtn.onclick = () => closeHolders(t, closeBtn);
  dBody.querySelectorAll('[data-release-repo]').forEach(btn => {
    btn.onclick = () => releaseTaskClaim(btn.dataset.releaseRepo, Number(btn.dataset.releaseTask), btn.dataset.releaseNode);
  });
  dBody.querySelector('[data-brief-toggle]')?.addEventListener('click', e => {
    const btn = e.currentTarget;
    const box = btn.previousElementSibling;
    const clamped = box.classList.toggle('clamped');
    btn.textContent = clamped ? '展开全部' : '收起';
  });
  dBody.querySelectorAll('.step-text.clamped').forEach(el => {
    el.onclick = () => el.classList.toggle('expanded');
  });
  const chg = document.getElementById('dChanges');
  if (chg) chg.ontoggle = () => { if (chg.open && !chg.dataset.read) { chg.dataset.read = '1'; showChanges(t, chg.querySelector('div')); } };
  const drawer = document.getElementById('drawer');
  drawer.dataset.repo = repo;
  drawer.dataset.taskId = String(id);
  drawer.dataset.drawn = drawnAs(t);
  const liveRun = findActiveRunForTask(repo, id, rid);
  if (liveRun?.progress) {
    document.getElementById('dRun').innerHTML = renderLiveProgressHtml(liveRun);
  }
  for (const [field, text] of Object.entries(keptTexts.get(taskKey(t)) ?? {})) {
    const el = document.getElementById(field);
    if (!el) continue;
    el.value = text;
    const more = el.closest('details');
    if (more && text) more.open = true;
  }
  keptTexts.delete(taskKey(t));
  drawer.showModal();
  dBody.scrollTop = 0;
  if (!rid) return;

  // The log may sit on another computer; paint cached completed runs instantly and guard live fetches with timeout.
  const token = `${repo}#${id}#${Date.now()}`;
  drawer.dataset.task = token;
  const logCacheKey = `${nodeId}:${rid}`;

  const paintRunRecord = data => {
    if (!drawer.open || drawer.dataset.task !== token) return;
    const ev = data?.envelope;
    if (ev) {
      const execEl = document.getElementById('dExecMeta');
      if (execEl) execEl.innerHTML = renderTaskExecMetaHtml(t, { liveRuns, envelope: ev });
    }
    const testChip = ev?.localTestExitCode === 0
      ? '<span class="pill ok">测试通过 ✓</span>'
      : ev?.localTestExitCode == null
        ? '<span class="pill">无测试</span>'
        : '<span class="pill bad">测试未通过 ✕</span>';
    const liveHtml = !ev ? renderLiveProgressHtml(findActiveRunForTask(repo, id, rid)) : '';
    document.getElementById('dRun').innerHTML = ev
      ? `<div class="banner"><div><div class="run-metrics"><span class="pill">${esc(`改了 ${ev.filesChanged} 个文件`)}</span>${testChip}</div>` +
        (ev.summary && ev.summary !== ev.headline ? `<details style="margin-top:6px;"><summary>AI 汇报</summary><div style="white-space:pre-wrap;">${esc(ev.summary)}</div></details>` : '') +
        renderEvidenceBundleHtml(ev.evidence) +
        (ev.risks?.length ? `<div class="hint" style="margin-top:6px;color:var(--warn);">风险：${esc(ev.risks.join('；'))}</div>` : '') + `</div></div>`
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
    if (data?.log) {
      document.getElementById('dLog').innerHTML = `<details><summary>运行日志</summary><div style="margin:8px 0;"><button type="button" class="sm" id="btnCopyDrawerLog">复制日志</button></div><pre>${esc(data.log)}</pre></details>`;
      document.getElementById('btnCopyDrawerLog').onclick = async () => {
        const ok = await copyCmd(data.log);
        showToast(ok ? '已复制' : '复制失败', ok ? 'ok' : 'warn');
      };
    }
  };

  if (runLogCache.has(logCacheKey)) {
    paintRunRecord(runLogCache.get(logCacheKey));
    return;
  }

  const fetchRunLog = async () => {
    try {
      const res = await fetchWithTimeout(apiUrl(`/api/logs/${encodeURIComponent(rid)}`, nodeId), {}, 12_000);
      lr = res.ok ? await res.json().catch(() => ({})) : {};
      if (lr?.envelope) lruSet(runLogCache, logCacheKey, lr, 60);
      paintRunRecord(lr);
    } catch {
      if (!drawer.open || drawer.dataset.task !== token) return;
      const dRunEl = document.getElementById('dRun');
      if (dRunEl && !dRunEl.querySelector('[data-live-progress]')) {
        dRunEl.innerHTML = '<div class="hint">拉取执行记录超时 <button type="button" class="sm" data-retry-log>重试</button></div>';
        dRunEl.querySelector('[data-retry-log]')?.addEventListener('click', () => {
          dRunEl.innerHTML = '<div class="hint">读取执行记录…</div>';
          fetchRunLog();
        });
      }
    }
  };
  await fetchRunLog();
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
    const pickedRole = roles.find(r => r.id === role && (!sel.value || r.cli === sel.value));
    document.getElementById('ntModelPick').innerHTML = sel.value
      ? FleetModels.html({ cli: sel.value, inherit: '按岗位的设置', fallbackModel: pickedRole?.model ?? '', fallbackEffort: pickedRole?.effort ?? '' })
      : '<div class="hint">先在左边选 AI</div>';
  };
  sel.onchange();
}
function cliLabel(name) {
  const all = [...(state.doctor?.clis ?? []), ...(state.fleet?.nodes ?? []).flatMap(n => n.doctor?.clis ?? [])];
  return shortCliName(all.find(c => c.name === name)?.displayName || name || '');
}
// A task just handed out shows on the board at once, not only after the other computers have read it from GitHub.
let sentTasks = [];
// Same for a decision: until the list has caught up, the card must not ask for it again.
const decidedTasks = new Map();
const taskKey = t => `${t.repo}#${t.id}`;
const claimId = t => t.claim?.runId ?? t.claim?.sha ?? '';
function withSentTasks(tasks) {
  // The stand-ins for tasks just sent come back in when the list on screen is run through here again.
  const read = tasks.filter(t => !t.sentAt);
  sentTasks = sentTasks.filter(s => Date.now() - s.sentAt < 120_000 && (s.pendingId || !read.some(t => t.repo === s.repo && t.id === s.id)));
  return [...read, ...sentTasks].map(t => {
    const d = decidedTasks.get(taskKey(t));
    if (!d) return t;
    const newClaim = t.claim && claimId(t) !== d.claim; // somebody took it since: the list is newer
    if (d.sending || (Date.now() - d.at < 120_000 && (t.note === d.note || (d.patch && t.note === d.patch.note)) && !newClaim && [d.was, d.status].includes(t.status))) {
      return { ...t, ...d.patch, status: d.status, sending: Boolean(d.sending), ...(d.status === t.status ? {} : { claim: null, phase: null, question: null, reviewingBy: '' }) };
    }
    decidedTasks.delete(taskKey(t));
    return t.sending ? { ...t, sending: false } : t;
  });
}

function updateReviewOptions() {
  const mode = document.getElementById('ntReviewMode').value;
  const repo = document.getElementById('ntRepo')?.value;
  const proj = (state.localConfig?.projects ?? []).find(p => p.repo === repo);
  const resolved = proj?.reviewPolicy?.defaultMode || state.localConfig?.reviewPolicy?.defaultMode || 'auto';
  const names = {
    auto: '边做边验',
    'auto+batch': '边做边验＋二次验收',
    manager: '总经理直接验收',
    manual: '人工验收',
    step: '逐项验收',
    concentrated: '集中验收',
  };
  const help = {
    '': `当前默认：${names[resolved] ?? names.auto}（可在项目或设置中心调整）。`,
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
  document.getElementById('ntReviewMode').value = '';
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
  const repo = val('ntRepo');
  const assignee = val('ntAssignee');
  const note = val('ntNote');
  const waits = depends.map(Number);
  const payload = {
    repo,
    title,
    assignee,
    note,
    ...(reviewMode ? { reviewMode } : {}),
    ...(picked.model || picked.effort ? { ...picked, modelCli: val('ntModelCli') } : {}),
    ...(val('ntWorkPaths') ? { workPaths: val('ntWorkPaths') } : {}),
    dependsOn: waits,
    dependsAccepted: checked('ntDependsAccepted'),
    needs: [['ntNeedGpu', 'gpu'], ['ntNeedComfy', 'comfyui'], ['ntNeedUnity', 'unity'], ['ntNeedRam', 'ram:high']].filter(([id]) => checked(id)).map(([, n]) => n),
    slots: checked('ntSlotHeavy') ? ['heavy'] : [],
    parallelGroup: checked('ntParallel') ? 'A' : '',
    targetNode: val('ntTargetPc'),
  };
  const pendingId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  document.getElementById('newTaskModal').close();
  sentTasks.push({ id: 0, pendingId, repo, title, status: 'todo', assignee, doer: '', note, waits, sentAt: Date.now(), sending: true });
  state.tasks = withSentTasks(state.tasks);
  render();
  showToast('正在派出…', 'ok');
  try {
    // Always handed out by this console, whichever computer is being looked at; the others pick it up from GitHub.
    const res = await fetch('/api/tasks/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(async r => ({ ok: r.ok, data: await r.json().catch(() => ({})) }));
    if (!res.ok) {
      sentTasks = sentTasks.filter(s => s.pendingId !== pendingId);
      state.tasks = withSentTasks(state.tasks);
      render();
      if (!document.getElementById('newTaskModal').open) document.getElementById('newTaskModal').showModal();
      return showBoxError('ntError', res.data.error || '没派出去');
    }
    sentTasks = sentTasks.map(s => (s.pendingId === pendingId
      ? { id: res.data.id, repo, title, status: 'todo', assignee, doer: '', note, waits, sentAt: Date.now(), sending: false }
      : s));
    state.tasks = withSentTasks(state.tasks);
    render();
    showToast(res.data.warning ? `#${res.data.id} 已派出去。${res.data.warning}` : `#${res.data.id} 已派出去`, res.data.warning ? 'warn' : 'ok');
    refresh();
  } catch (err) {
    sentTasks = sentTasks.filter(s => s.pendingId !== pendingId);
    state.tasks = withSentTasks(state.tasks);
    render();
    if (!document.getElementById('newTaskModal').open) document.getElementById('newTaskModal').showModal();
    showBoxError('ntError', err.message);
  }
};
