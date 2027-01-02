// The "say what you want" half of the hand-out window: one sentence in, a list of tasks to look over, one click to send.
const goal = { state: 'idle', repo: '', text: '', job: null, plan: null, error: '', sent: new Map(), tried: [] };

function goalRoles(repo) {
  const seen = new Set();
  return (fleetProjects().find(p => p.repo === repo)?.roles ?? [])
    .filter(r => !FleetPlain.isManagerRole(r) && !seen.has(r.id) && seen.add(r.id));
}

function showTaskWay(way) {
  document.querySelectorAll('#ntWay [data-way]').forEach(b => {
    b.classList.toggle('active', b.dataset.way === way);
    b.setAttribute('aria-selected', String(b.dataset.way === way));
  });
  document.getElementById('ntGoalBox').style.display = way === 'goal' ? '' : 'none';
  document.getElementById('ntOneBox').style.display = way === 'goal' ? 'none' : '';
  if (way === 'goal') {
    if (!goal.text.trim()) goal.error = '';
    renderGoal();
  }
}
document.getElementById('ntWay').onclick = e => {
  const way = e.target.closest('[data-way]')?.dataset.way;
  if (!way) return;
  showBoxError('ntError', '');
  localStorage.setItem('af_task_way', way);
  showTaskWay(way);
};

function goalRow(t, i) {
  const sentId = goal.sent.get(i);
  const waits = t.after.map(n => `第 ${n} 条`).join('、');
  const chips = Array.isArray(t.workPaths) && t.workPaths.length
    ? `<div class="meta" style="margin-top:4px;">${t.workPaths.map(p => `<span class="tag-chip">${esc(p)}</span>`).join('')}</div>`
    : '';
  if (sentId) return `<div class="goal-row"><b>${i + 1}. ${esc(t.title)}</b> <span class="pill ok">已派 #${sentId}</span></div>`;
  return `<div class="goal-row" data-goal-row="${i}">
    <div class="goal-line">
      <input type="checkbox" class="gv-on" ${t.off ? '' : 'checked'} aria-label="派第 ${i + 1} 条" />
      <input class="gv-title" value="${esc(t.title)}" aria-label="做什么" />
      <select class="gv-role" aria-label="谁来做"><option value="">谁有空谁做</option>${goalRoles(goal.repo).map(r =>
        `<option value="${esc(r.id)}" ${r.id === t.role ? 'selected' : ''}>${esc(FleetPlain.roleName(r.id, [r]))}</option>`).join('')}</select>
    </div>
    <textarea class="gv-note" rows="2" aria-label="怎样算做好">${esc(t.note)}</textarea>
    ${chips}
    ${waits ? `<div class="hint">等${esc(waits)}做完再开始</div>` : ''}
  </div>`;
}

// What was typed into the list survives a redraw.
function readGoalRows() {
  document.querySelectorAll('#ntGoalBox [data-goal-row]').forEach(el => {
    Object.assign(goal.plan.tasks[Number(el.dataset.goalRow)], {
      off: !el.querySelector('.gv-on').checked, title: el.querySelector('.gv-title').value.trim(),
      role: el.querySelector('.gv-role').value, note: el.querySelector('.gv-note').value.trim(),
    });
  });
}

function renderGoal() {
  const box = document.getElementById('ntGoalBox');
  const projects = fleetProjects();
  if (!projects.some(p => p.repo === goal.repo)) goal.repo = projects.find(p => p.repo === state.repo)?.repo ?? projects[0]?.repo ?? '';
  const busy = goal.state === 'running' || goal.state === 'sending';
  const left = (goal.plan?.tasks ?? []).filter((t, i) => !t.off && !goal.sent.has(i)).length;
  box.innerHTML = `
    ${projects.length > 1 ? `<div class="field"><label for="gvRepo">项目</label><select id="gvRepo" ${busy ? 'disabled' : ''}>${projects.map(p =>
      `<option value="${esc(p.repo)}" ${p.repo === goal.repo ? 'selected' : ''}>${esc(p.displayName || p.repo.split('/').pop())}</option>`).join('')}</select></div>` : ''}
    <div class="field"><label for="gvGoal">你想做到什么</label>
      <textarea id="gvGoal" rows="3" ${busy ? 'disabled' : ''} placeholder="随便说，例如：给我的手工皂小店做一个网页，能看商品、能留言，再写一篇开业的公众号文章">${esc(goal.text)}</textarea></div>
    ${goal.state === 'running' ? '<p class="hint" aria-live="polite">AI 正在看项目、拆任务，一般 1 到 3 分钟。可以先关掉这个窗口，回来还在。</p>' : ''}
    ${goal.plan ? `<p>${esc(goal.plan.summary)}</p>
      ${goal.plan.ask.length ? `<div class="banner"><div><b>要你先定</b><br>${goal.plan.ask.map(esc).join('<br>')}<div class="hint">把答案补在上面那段话里再拆一次，或者直接写进对应的任务。</div></div></div>` : ''}
      ${goal.plan.tasks.map(goalRow).join('')}` : ''}
    <div class="modal-foot"><span></span><div style="display:flex;gap:8px;">
      <button type="button" id="gvSplit" class="${goal.plan ? '' : 'primary'}" ${busy ? 'disabled' : ''}>${goal.state === 'running' ? '正在拆...' : goal.plan ? '重新拆' : '让 AI 拆成任务'}</button>
      ${goal.plan ? `<button type="button" id="gvSend" class="primary" ${busy || !left ? 'disabled' : ''}>${goal.state === 'sending' ? '正在派...' : `派出去 ${left} 条`}</button>` : ''}
    </div></div>`;
  const repoSel = document.getElementById('gvRepo');
  if (repoSel) repoSel.onchange = () => { goal.repo = repoSel.value; goal.plan = null; goal.sent = new Map(); renderGoal(); };
  document.getElementById('gvGoal').oninput = e => {
    goal.text = e.target.value;
    if (goal.error) showBoxError('ntError', goal.error = '');
  };
  document.getElementById('gvSplit').onclick = splitGoal;
  if (goal.plan) {
    document.getElementById('gvSend').onclick = sendGoal;
    box.querySelectorAll('.gv-on').forEach(el => { el.onchange = () => { readGoalRows(); renderGoal(); }; });
  }
  showBoxError('ntError', goal.error);
}

const goalShown = () => document.getElementById('newTaskModal').open && document.getElementById('ntGoalBox').style.display !== 'none';

async function splitGoal() {
  goal.error = goal.text.trim() ? '' : '先写一句想做到什么';
  if (goal.error) return renderGoal();
  Object.assign(goal, { state: 'running', plan: null, sent: new Map(), tried: [] });
  renderGoal();
  try {
    // One more AI gets a try when the first one fails.
    for (let round = 0; round < 2 && !goal.plan; round += 1) {
      let job;
      try {
        job = await postJson('/api/goal', { repo: goal.repo, goal: goal.text, tried: goal.tried });
      } catch (err) {
        if (!goal.error) goal.error = err.message;
        break;
      }
      goal.job = job.id;
      let polls = 0;
      let netFails = 0;
      while (job.state === 'running') {
        if (++polls > 150) throw new Error('拆解超时，请重试');
        await new Promise(r => { setTimeout(r, 2000); });
        let res;
        try {
          res = await fetchWithTimeout(`/api/goal?id=${encodeURIComponent(goal.job)}`, {}, 15_000);
          netFails = 0;
        } catch (err) {
          if (++netFails >= 3) throw err;
          continue;
        }
        job = await res.json();
        if (!res.ok) throw new Error(job.error);
      }
      if (job.state === 'done') Object.assign(goal, { plan: job.result, error: '' });
      else { goal.error = job.error || '没拆成，再试一次'; goal.tried.push(`${job.pc}:${job.cli}`); }
    }
  } catch (err) {
    goal.error = err.message;
  }
  goal.state = 'idle';
  if (goalShown()) renderGoal();
  else if (goal.plan) showToast('任务拆好了，点“派任务”看看');
}

async function sendGoal() {
  readGoalRows();
  goal.error = goal.plan.tasks.some((t, i) => !t.off && !goal.sent.has(i) && !t.title) ? '有一条没写做什么' : '';
  if (goal.error) return renderGoal();
  const { tasks } = goal.plan;
  const repo = goal.repo;
  const jobId = goal.job;
  const picked = [];
  const origToBatch = new Map();
  for (let i = 0; i < tasks.length; i += 1) {
    const t = tasks[i];
    if (t.off || goal.sent.has(i)) continue;
    origToBatch.set(i, picked.length);
    picked.push({ origIdx: i, t });
  }
  if (!picked.length) return;
  const payloadTasks = picked.map(({ origIdx, t }) => {
    const dependsOn = [];
    const afterIndices = [];
    for (const n of t.after ?? []) {
      const refIdx = Number(n) - 1;
      if (goal.sent.has(refIdx)) dependsOn.push(goal.sent.get(refIdx));
      else if (origToBatch.has(refIdx)) afterIndices.push(origToBatch.get(refIdx));
    }
    return {
      title: t.title,
      assignee: t.role,
      note: t.note,
      dependsOn,
      afterIndices,
      ...(Array.isArray(t.workPaths) && t.workPaths.length ? { workPaths: t.workPaths } : {}),
      idempotencyKey: `goal-${jobId}-${origIdx + 1}`,
    };
  });

  const batchTag = `goal-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const placeholders = picked.map(({ t }, bi) => ({
    id: 0,
    pendingId: `${batchTag}-${bi}`,
    repo,
    title: t.title,
    status: 'todo',
    assignee: t.role,
    doer: '',
    note: t.note,
    waits: [],
    sentAt: Date.now(),
    sending: true,
  }));
  const pendingSet = new Set(placeholders.map(p => p.pendingId));
  sentTasks.push(...placeholders);
  document.getElementById('newTaskModal').close();
  state.tasks = withSentTasks(state.tasks);
  render();
  showToast(`正在派出 ${picked.length} 条…`);

  try {
    const res = await fetch('/api/tasks/add-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, tasks: payloadTasks }),
    });
    if (res.status === 404) {
      // Fallback for older servers that don't expose /api/tasks/add-batch yet.
      sentTasks = sentTasks.filter(s => !pendingSet.has(s.pendingId));
      state.tasks = withSentTasks(state.tasks);
      render();
      goal.state = 'sending';
      for (const [bi, { origIdx, t }] of picked.entries()) {
        const dependsOn = (t.after ?? []).map(n => goal.sent.get(Number(n) - 1)).filter(Boolean);
        const out = await postJson('/api/tasks/add', {
          repo, title: t.title, assignee: t.role, note: t.note, dependsOn,
          ...(Array.isArray(t.workPaths) && t.workPaths.length ? { workPaths: t.workPaths } : {}),
          idempotencyKey: `goal-${jobId}-${origIdx + 1}`,
        });
        goal.sent.set(origIdx, out.id);
        sentTasks.push({ id: out.id, repo, title: t.title, status: 'todo', assignee: t.role, doer: '', note: t.note, waits: dependsOn, sentAt: Date.now(), sending: false });
        void bi;
      }
      const n = goal.sent.size;
      Object.assign(goal, { state: 'idle', text: '', plan: null, sent: new Map() });
      showToast(`派出去 ${n} 条，进度在首页看`);
      state.tasks = withSentTasks(state.tasks);
      render();
      refresh();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '没派出去');
    const returned = Array.isArray(data.tasks) ? data.tasks : [];
    const byPending = new Map();
    picked.forEach(({ t }, bi) => {
      const got = returned[bi];
      if (!got?.id) return;
      byPending.set(placeholders[bi].pendingId, {
        id: got.id,
        repo,
        title: t.title,
        status: 'todo',
        assignee: t.role,
        doer: '',
        note: t.note,
        waits: (payloadTasks[bi].dependsOn ?? []).concat((payloadTasks[bi].afterIndices ?? []).map(idx => returned[idx]?.id).filter(Boolean)),
        sentAt: Date.now(),
        sending: false,
      });
    });
    sentTasks = sentTasks.flatMap(s => (pendingSet.has(s.pendingId) ? (byPending.has(s.pendingId) ? [byPending.get(s.pendingId)] : []) : [s]));
    Object.assign(goal, { state: 'idle', text: '', plan: null, sent: new Map() });
    state.tasks = withSentTasks(state.tasks);
    render();
    showToast(data.warning ? `派出去 ${returned.length} 条。${data.warning}` : `派出去 ${returned.length} 条，进度在首页看`, data.warning ? 'warn' : 'ok');
    refresh();
  } catch (err) {
    sentTasks = sentTasks.filter(s => !pendingSet.has(s.pendingId));
    state.tasks = withSentTasks(state.tasks);
    render();
    Object.assign(goal, { state: 'idle', error: goal.sent.size ? `前 ${goal.sent.size} 条已经派出去，后面的没派成：${err.message}` : err.message });
    if (!document.getElementById('newTaskModal').open) document.getElementById('newTaskModal').showModal();
    showTaskWay('goal');
    renderGoal();
  }
}
