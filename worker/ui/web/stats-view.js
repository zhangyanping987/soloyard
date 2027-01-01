// How each AI does: finished tasks, passed at the first review, sent back, time and real cost.
window.FleetStats = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const BY = { cli: 'AI 工具', role: '岗位', repo: '项目', pc: '电脑', model: '模型' };
  const DAYS = [['7', '最近 7 天'], ['30', '最近 30 天'], ['0', '全部时间']];

  const duration = min => (min < 1 ? '不到 1 分钟' : min < 60 ? `${Math.round(min)} 分钟` : `${Math.floor(min / 60)} 小时${Math.round(min % 60) ? ` ${Math.round(min % 60)} 分` : ''}`);
  // A percentage of two or three tasks says little, so the counts stay beside it.
  const passText = r => (r.judged ? `${Math.round((r.firstPass / r.judged) * 100)}%` : '还没有');
  function usageText(r) {
    const parts = [
      ...Object.entries(r.usage.costs).map(([cur, n]) => `${cur === 'USD' ? '$' : `${cur} `}${n.toFixed(2)}`),
      ...(r.usage.tokens !== null ? [`${r.usage.tokens.toLocaleString('en-US')} Token`] : []),
    ];
    if (!parts.length) return '未知';
    return parts.join('、') + (r.usage.runs < r.runs ? `（只有 ${r.usage.runs}/${r.runs} 次有数）` : '');
  }
  const RESULT = r => (r.verdict === 'accept' ? ['验收通过', 'ok'] : r.verdict === 'redo' ? ['被打回', 'warn']
    : { done: ['交了，等验收', ''], running: ['正在做', 'ok'], blocked: ['卡住', 'bad'], asked: ['有事要问', ''], env_error: ['没做成，重来', ''], aborted: ['中途停了', ''], quota_wait: ['等额度恢复', ''], interrupted: ['中途断了', ''] }[r.status] ?? [r.status, '']);

  const tr = (zh, en) => window.FleetI18n?.getLang() === 'en' ? en : zh;
  const elapsed = ms => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const s = Math.floor(ms / 1000);
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
  };
  function clock(value, approx = false) {
    if (!Number.isFinite(Date.parse(value))) return '—';
    const d = new Date(value);
    const pad = n => String(n).padStart(2, '0');
    return (approx ? '≈ ' : '') + pad(1 + d.getMonth()) + '/' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + (approx ? '' : ':' + pad(d.getSeconds()));
  }

  function timingDetails(r) {
    const t = r.timing;
    if (!t) return '';
    const fields = [
      tr('开始', 'Start') + ' ' + (r.noDuration ? '—' : clock(r.startedAt, t.source === 'plan')),
      tr('结束', 'End') + ' ' + clock(r.endedAt, t.source === 'plan'),
      tr('同机间隔', 'Machine gap') + ' ' + (t.overlap ? tr('并行', 'Overlap') : elapsed(t.gapMs)),
    ];
    if (r.handoffAt && r.delivered) fields.push(tr('交付记录', 'Handoff log') + ' ' + clock(r.handoffAt));
    if (t.reviewedAt) {
      fields.push(tr('验收结论', 'Decision') + ' ' + clock(t.reviewedAt, t.reviewSource === 'plan'));
      if (t.toReviewMs != null && t.reviewSource === 'audit' && t.source === 'audit') fields.push(tr('结束至结论', 'End to decision') + ' ' + elapsed(t.toReviewMs));
    }
    const labels = {
      node_pause: tr('暂停接活', 'Paused'), node_resume: tr('恢复接活', 'Resumed'),
      task_dispatch: tr('派出', 'Dispatched'), dispatch_error: tr('调度出错', 'Dispatch failed'),
      review_error: tr('前项验收出错', 'Prior review failed'), redo: tr('打回', 'Sent back'),
      accept: tr('前项验收通过', 'Prerequisite accepted'),
    };
    const reasons = { quota: tr('额度或频率限制', 'Quota or rate limit'), network: tr('网络中断', 'Network unavailable') };
    const events = t.events.map(e => [clock(e.ts), e.task ? '#' + e.task : '', labels[e.event], reasons[e.reason]].filter(Boolean).join(' '));
    return '<br><span class="hint">' + esc(fields.join(' · ')) +
      (events.length ? '<br>' + esc(tr('间隔内记录', 'Events in gap') + ' · ' + (t.omitted ? '… ' : '') + events.join(' · ')) : '') + '</span>';
  }

  function devicesView(devices) {
    if (!devices?.length) return '';
    const rows = devices.map(d => {
      const percent = d.utilization == null ? null : (d.utilization * 100).toFixed(1) + '%';
      const label = {
        missing: tr('未获取数据', 'Unavailable'), unknown: tr('缺少记录', 'Unknown'),
        partial: tr('记录不全', 'Incomplete'), empty: tr('无任务记录', 'No activity'),
      }[d.state];
      return '<tr><td>' + esc(d.pc) + '<div class="hint">' + clock(d.from) + '</div></td>' +
        '<td>' + esc(percent ?? '—') + (label ? '<div class="hint">' + esc(label) + '</div>' : '') + '</td>' +
        '<td>' + (d.state === 'partial' ? '≥ ' : '') + elapsed(d.busyMs) + '</td><td>' + elapsed(d.unoccupiedMs) + '</td></tr>';
    });
    return '<details class="stat-how"><summary>' + tr('设备利用率与空闲时长', 'Device utilization and idle time') + '</summary>' +
      '<div style="overflow:auto"><table class="stat-table"><thead><tr>' +
      [tr('电脑 / 统计起点', 'Device / From'), tr('利用率', 'Utilization'), tr('工作时长', 'Busy'), tr('无执行记录', 'Unoccupied')].map(s => '<th>' + esc(s) + '</th>').join('') +
      '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div><div class="hint">' +
      tr('按所选时段统计全部项目，从本机可见的第一条记录起算。执行、验收和回答的重叠时间只算一次。无执行记录的时间可能包含离线时间。展开下表可查看同一台电脑前后两次执行之间的间隔和相关事件。≈ 表示任务表的约数，— 表示没有足够数据。',
         'All projects in the selected period, starting at the first available record for each device. Overlapping work, reviews and answers count once. Unoccupied time may include offline periods. Expand the table below to see gaps between tasks on the same device and events in those gaps. ≈ indicates approximate plan times and — means insufficient data.') +
      '</div></details>';
  }

  const statsCache = new Map();

  function mount(box, { names = {}, pro = false, repo = '', onOpen = () => {} } = {}) {
    const f = { by: 'cli', days: '30', repo, cli: '', role: '', pc: '', model: '' };
    let data = null;
    let error = '';
    let open = null;
    let seq = 0;
    const nameOf = (kind, key) => (key === '' ? (kind === 'model' ? '默认（没指定）' : '不清楚') : names[kind]?.(key) ?? key);

    async function load(fresh = false) {
      const mine = ++seq;
      const baseQ = new URLSearchParams({ ...f }).toString();
      if (!fresh && statsCache.has(baseQ)) {
        data = statsCache.get(baseQ);
        error = '';
        render();
      }
      box.classList.add('loading');
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      try {
        const q = new URLSearchParams({ ...f, ...(fresh ? { fresh: '1' } : {}) });
        const res = await fetch(`/api/stats?${q}`, { signal: ac.signal });
        const out = await res.json();
        if (mine !== seq) return;
        if (!res.ok) throw new Error(out.error || '没读到');
        data = out;
        statsCache.set(baseQ, out);
        error = '';
      } catch (err) {
        if (mine !== seq) return;
        error = err?.name === 'AbortError' ? '请求超时，请点重试' : err.message;
      } finally {
        clearTimeout(timer);
      }
      box.classList.remove('loading');
      render();
    }

    const pickList = (key, all) => {
      const values = data?.options?.[key] ?? [];
      if (values.length < 2 && !f[key]) return '';
      return `<select data-stat="${key}" aria-label="${BY[key]}"><option value="">${all}</option>${values.map(v => `<option value="${esc(v || 'unknown')}" ${f[key] === (v || 'unknown') ? 'selected' : ''}>${esc(nameOf(key, v))}</option>`).join('')}</select>`;
    };

    function recordRows(key) {
      const rows = data.records.filter(r => (r[f.by] || '') === key);
      const line = r => {
        const [text, cls] = RESULT(r);
        const min = r.endedAt && !r.noDuration ? duration((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 60000) : r.status === 'running' ? '还没做完' : '用时未知';
        const who = [f.by === 'role' ? '' : nameOf('role', r.role), f.by === 'pc' ? '' : r.pc, f.by === 'cli' ? '' : nameOf('cli', r.cli)].filter(Boolean).join(' · ');
        return `<button type="button" class="stat-run" data-stat-task="${esc(r.repo)}#${r.task}"><span><b>#${r.task} ${esc(r.title || '（任务表里没有了）')}</b> <span class="hint">${esc([f.by === 'repo' ? '' : nameOf('repo', r.repo), who, r.timing ? '' : FleetPlain.shortTime(r.startedAt), min].filter(Boolean).join(' · '))}</span>${timingDetails(r)}</span><span class="pill ${cls}">${esc(text)}</span></button>`;
      };
      return `<div class="stat-runs">${rows.slice(0, 40).map(line).join('') || '<span class="hint">没有明细</span>'}${rows.length > 40 ? `<span class="hint">只列最近 40 次，共 ${rows.length} 次</span>` : ''}</div>`;
    }

    function render() {
      const filters = `<div class="stat-filters"><div class="seg" role="group" aria-label="怎么分组">${['cli', 'role', 'repo', ...(pro ? ['pc', 'model'] : [])].map(k => `<button type="button" data-stat-by="${k}" class="${f.by === k ? 'active' : ''}" aria-pressed="${f.by === k}">按${/^[A-Z]/.test(BY[k]) ? ' ' : ''}${BY[k]}</button>`).join('')}</div>` +
        `<select data-stat="days" aria-label="时间">${DAYS.map(([v, t]) => `<option value="${v}" ${f.days === v ? 'selected' : ''}>${t}</option>`).join('')}</select>` +
        `${pickList('repo', '全部项目')}${pickList('cli', '全部 AI')}${pickList('role', '全部岗位')}${pro ? pickList('pc', tr('全部电脑', 'All devices')) : ''}${pro ? pickList('model', '全部模型') : ''}<button type="button" class="sm" data-stat-fresh>刷新</button></div>`;
      if (!data) { box.innerHTML = filters + (error ? `<div class="hint" style="color:var(--bad);">没读到：${esc(error)} <button type="button" class="sm" data-stat-fresh>再试一次</button></div>` : '<div class="hint">正在向各台电脑要记录...</div>'); bind(); return; }
      const missing = data.missing.length ? `<div class="hint">${esc(data.missing.map(m => m.name).join('、'))} ${data.missing.every(m => m.old) ? '还是旧版本' : '现在连不上'}，中途失败重来的次数会漏掉，交上来的任务不受影响。</div>` : '';
      const table = data.rows.length ? `<table class="stat-table"><thead><tr><th>${BY[f.by]}</th><th>任务</th><th>一次通过</th><th>返工</th><th>平均用时</th><th class="stat-wide">花费</th></tr></thead><tbody>${data.rows.map(r => {
        const on = open === r.key;
        return `<tr class="${on ? 'on' : ''}"><td><button type="button" class="link-btn" data-stat-row="${esc(r.key)}" aria-expanded="${on}">${on ? '▾' : '▸'} ${esc(nameOf(f.by, r.key))}</button></td>` +
          `<td>${r.tasks}<div class="hint">通过 ${r.accepted}</div></td><td>${passText(r)}<div class="hint">${r.judged ? `${r.firstPass}/${r.judged} 个` : '验收过的'}</div></td>` +
          `<td>${r.redo}<div class="hint">${[r.blocked ? `卡住 ${r.blocked}` : '', r.retries ? `重来 ${r.retries}` : ''].filter(Boolean).join('，') || '次'}</div></td>` +
          `<td>${r.timedRuns ? duration(r.minutes / r.timedRuns) : '未知'}<div class="hint">共 ${r.runs} 次</div></td><td class="stat-wide">${esc(usageText(r))}</td></tr>` +
          (on ? `<tr class="stat-more"><td colspan="6">${recordRows(r.key)}</td></tr>` : '');
      }).join('')}</tbody></table>` : '<div class="empty-state"><span>这段时间没有记录</span></div>';
      const few = data.rows.some(r => r.judged > 0 && r.judged < 5) ? '验收过的不到 5 个时，通过率只能当参考。' : '';
      box.innerHTML = filters + missing + devicesView(data.devices) + (error ? `<div class="hint" style="color:var(--bad);">刷新没成功：${esc(error)}</div>` : '') + table +
        `<details class="stat-how"><summary>这些数怎么算的</summary><div class="hint">` +
        '任务：做过几个不同的任务，同一个任务做几次只算一个。<br>一次通过：第一次有验收结论的那次交活，直接通过的占多少，算给交活的那个 AI。<br>返工：交上来后被打回的次数；卡住后重新派的不算。<br>' +
        '重来：额度用完、断网、中途停了这类，不是做错。<br>平均用时：每次开工到交活，不含验收。<br>花费：只列 AI 工具自己报出来的，不估算；没报的写“未知”。' +
        (data.reviews.runs ? `<br>另外 AI 验收和回答了 ${data.reviews.runs} 次${data.reviews.failed ? `，其中 ${data.reviews.failed} 次没做成` : ''}，不算在上面。` : '') + `</div></details>` + (few ? `<div class="hint">${few}</div>` : '') +
        `<section class="stat-reports" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">` +
        `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;"><b>${tr('整批汇报', 'Batch Reports')}</b><button type="button" class="sm" data-gen-report>${tr('生成当前汇报', 'Generate report')}</button></div>` +
        `<div id="statReportList" class="hint">${tr('正在读取汇报...', 'Loading reports...')}</div></section>`;
      bind();
      loadReports();
    }

    async function loadReports() {
      const listEl = box.querySelector('#statReportList');
      if (!listEl) return;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      try {
        const q = f.repo ? `?repo=${encodeURIComponent(f.repo)}` : '';
        const res = await fetch(`/api/reports/batch${q}`, { signal: ac.signal });
        if (!res.ok) { listEl.textContent = tr('暂无整批汇报', 'No batch reports yet'); return; }
        const json = await res.json();
        const reports = json.reports ?? [];
        if (!reports.length) {
          listEl.textContent = tr('暂无整批汇报；一批任务全部完成后会自动生成，也可点右上角按钮立即生成。', 'No reports yet. Generated automatically when a batch finishes, or click Generate report.');
          return;
        }
        listEl.innerHTML = reports.slice(0, 8).map((r, i) =>
          `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);">` +
          `<span><b>${esc(r.repo)}</b> · ${esc(clock(r.generatedAt))} · ${esc(`${r.counts?.done ?? 0}/${r.counts?.total ?? 0}`)}${r.reworkCount ? ` · ${tr('返工', 'Rework')} ${r.reworkCount}` : ''}</span>` +
          `<button type="button" class="sm" data-copy-report="${i}">${tr('复制 Markdown 汇报', 'Copy Markdown')}</button></div>`
        ).join('');
        listEl.querySelectorAll('[data-copy-report]').forEach(btn => {
          btn.onclick = async () => {
            const md = reports[Number(btn.dataset.copyReport)]?.markdown || '';
            try { await navigator.clipboard.writeText(md); btn.textContent = tr('已复制', 'Copied'); } catch { btn.textContent = tr('复制失败', 'Failed'); }
          };
        });
      } catch {
        listEl.textContent = tr('暂无整批汇报', 'No batch reports yet');
      } finally {
        clearTimeout(timer);
      }
    }

    function bind() {
      box.querySelectorAll('[data-stat]').forEach(el => { el.onchange = () => { f[el.dataset.stat] = el.value; open = null; load(); }; });
      box.querySelectorAll('[data-stat-by]').forEach(el => { el.onclick = () => { f.by = el.dataset.statBy; open = null; load(); }; });
      box.querySelectorAll('[data-stat-row]').forEach(el => { el.onclick = () => { open = open === el.dataset.statRow ? null : el.dataset.statRow; render(); }; });
      box.querySelectorAll('[data-stat-task]').forEach(el => { el.onclick = () => { const [r, id] = el.dataset.statTask.split('#'); onOpen(r, Number(id)); }; });
      const again = box.querySelector('[data-stat-fresh]');
      if (again) again.onclick = () => load(true);
      const genBtn = box.querySelector('[data-gen-report]');
      if (genBtn) genBtn.onclick = async () => {
        genBtn.disabled = true;
        try {
          await fetch('/api/reports/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: f.repo || '' }) });
          await loadReports();
        } finally {
          genBtn.disabled = false;
        }
      };
    }

    render();
    load();
    return { reload: load };
  }

  return { mount, duration, usageText, passText };
})();
