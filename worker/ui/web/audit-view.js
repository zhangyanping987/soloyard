let auditCache = [];
let auditFilter = 'all';

const AUDIT_EVENTS = {
  account_failover: '自动换账号', account_switch: '换账号', account_switch_api: '换账号', claim_rejected: '没抢到任务',
  cli_disable: '停用 AI 工具', cli_enable: '启用 AI 工具',
  dispatch_error: '没能开工', evaluate_error: '读不到任务表', intervene: '换人接手', intervene_force_release: '强制换人',
  maintenance_gc: '清理旧日志', node_pause: '暂停接活', node_resume: '恢复接活', node_role_update: '改电脑用途',
  peers_sync_projects: '把项目加到别的电脑', project_import: '导入项目', project_move: '项目换电脑', project_remove: '移除项目',
  late_delivery_dropped: '旧成果没交', release_claim: '放开任务', run_end: '做完', run_start: '开始做', session_rename_failed: '会话没改成名', signal: '收到新改动通知',
  sent_back: '让它接着改', signin: '签到', task_edit: '改任务', task_dispatch: '派任务', task_dispatch_denied: '派任务被拒', task_review: '验收',
};
const AUDIT_VALUES = {
  accept: '通过', redo: '打回', answer: '回答了提问', asked: '有事要问', done: '做完了', partial: '做了一部分', blocked: '卡住了', env_error: '登录、额度或环境有问题', aborted: '中途停了', quota_wait: '等额度恢复',
  nothing_to_do: '没有要做的', dispatched: '开工了', paused: '暂停着', disk_low: '硬盘不够', sandbox_unavailable: '文件隔离用不了', busy: '忙不过来', success: '成功', already: '签过了',
  need_login: '要登录', failed: '失败', sent_back: '没合进去，让它接着改', drop: '不做了', restore: '放回待做', reassign: '换人', unwait: '不再干等', true: '是', false: '否',
};

function auditText(e) {
  const say = v => AUDIT_VALUES[String(v)] ?? String(v);
  const parts = [];
  if (e.repo) parts.push(projectDisplayLabel(e.repo));
  if (e.task) parts.push(`#${e.task}${e.title ? ` ${stripTitlePrefix(e.title, e.task)}` : ''}`);
  const who = e.role || e.assignee;
  if (who) parts.push(e.cli ? `${who}（${cliLabel(e.cli)}）` : who);
  else if (e.cli) parts.push(cliLabel(e.cli));
  if (e.from && e.to) parts.push(`${nodeName(e.from)} → ${nodeName(e.to)}`);
  const result = e.status ?? e.verdict ?? e.outcome;
  if (result !== undefined) parts.push(say(result));
  const why = e.error || e.reason || e.message || e.note;
  if (why) parts.push(say(why));
  if (e.operator) parts.push(`${e.operator} 操作`);
  return parts.join(' · ');
}
const AUDIT_SOURCES = { ui: '网页', api: '网页', mcp: '外部 AI', cli: '命令行', bell: '自动', poll: '自动' };

function isBadAudit(e) {
  return /denied|rejected|failed|error|aborted|busy|full/.test(`${e.event || ''} ${e.outcome || ''} ${e.status || ''}`);
}

function fmtLocalTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderAuditTable() {
  const wrap = document.getElementById('auditTableWrap');
  if (!wrap) return;
  const rows = auditCache.filter(e => {
    const ev = String(e.event || '');
    if (auditFilter === 'intervene') return /intervene|release_claim|claim/.test(ev);
    if (auditFilter === 'tasks') return /^task_/.test(ev);
    if (auditFilter === 'denied') return isBadAudit(e);
    return true;
  });
  if (!rows.length) {
    wrap.innerHTML = '<div class="hint" style="padding:18px;text-align:center;">没有记录</div>';
    return;
  }
  wrap.innerHTML = `<table class="audit-table"><thead><tr><th>时间</th><th>来源</th><th>事件</th><th>详情</th></tr></thead><tbody>${
    rows.map(e => {
      if (e.raw) return `<tr><td colspan="4"><code>${esc(e.raw)}</code></td></tr>`;
      const ev = String(e.event || '');
      const cls = isBadAudit(e) ? 'bad' : e.status === 'done' ? 'ok' : /force_release/.test(ev) ? 'warn' : '';
      const details = auditText(e);
      const raw = Object.entries(e)
        .filter(([k]) => !['ts', 'pc', 'event', 'source'].includes(k))
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join(' · ');
      return `<tr>` +
        `<td class="hint" style="white-space:nowrap;">${esc(fmtLocalTime(e.ts))}</td>` +
        `<td>${esc(AUDIT_SOURCES[e.source] ?? (e.source || '自动'))}</td>` +
        `<td><span class="audit-tag ${cls}" title="${esc(ev)}">${esc(AUDIT_EVENTS[ev] ?? ev)}</span></td>` +
        `<td style="word-break:break-word;">${esc(details || '-')}${raw ? `<div class="hint pro-only">${esc(raw)}</div>` : ''}</td>` +
        `</tr>`;
    }).join('')
  }</tbody></table>`;
}

async function openAuditModal() {
  const modal = document.getElementById('auditModal');
  const wrap = document.getElementById('auditTableWrap');
  if (!modal || !wrap) return;
  if (!modal.open) modal.showModal();
  document.getElementById('auditHint').textContent = `${nodeName('local')} 最近 150 条，只能看不能改。${hasPeers() ? '别的电脑的记录要到那台上看。' : ''}`;
  if (auditCache.length > 0) renderAuditTable();
  else wrap.innerHTML = '<div class="hint" style="padding:14px;">正在读取...</div>';
  try {
    const res = await fetchWithTimeout('/api/audit?limit=150', {}, 10_000).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) { wrap.innerHTML = `<div class="hint" style="padding:14px;color:var(--bad);">读取失败：${esc(res.data.error || '未知错误')}</div>`; return; }
    auditCache = res.data.entries || [];
    renderAuditTable();
  } catch (err) {
    if (!auditCache.length) wrap.innerHTML = `<div class="hint" style="padding:14px;color:var(--bad);">读取失败：${esc(err.message)}</div>`;
    else showToast(err.message, 'warn');
  }
}

async function runMaintenanceGc() {
  if (!await askConfirm(`清理 ${nodeName('local')} 的旧日志？`, '14 天以前的运行日志会删掉，最近 200 次的留着。项目和代码不动。', { okText: '清理' })) return;
  const btn = document.getElementById('btnGc');
  if (btn) { btn.disabled = true; btn.textContent = '清理中...'; }
  try {
    const res = await fetch('/api/control/gc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 14, maxRuns: 200, pruneGitMirrors: true }),
    }).then(async r => ({ ok: r.ok, data: await r.json() }));
    if (!res.ok) return showToast(res.data.error || '清理失败', 'bad');
    const mb = ((res.data.runtime?.freedBytes || 0) / (1024 * 1024)).toFixed(2);
    const removed = res.data.runtime?.removed || 0;
    showToast(removed ? `清掉 ${removed} 份旧日志，腾出 ${mb} MB` : '没有要清理的旧日志');
    refresh();
  } catch (err) {
    showToast(err.message, 'bad');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '清理旧日志'; }
  }
}

document.getElementById('auditRefreshBtn')?.addEventListener('click', openAuditModal);
document.getElementById('auditCopyBtn')?.addEventListener('click', async () => {
  const text = auditCache.map(e => (e.raw ? e.raw : JSON.stringify(e))).join('\n');
  const ok = await copyCmd(text);
  showToast(ok ? '已复制' : '复制失败', ok ? 'ok' : 'warn');
});
document.querySelectorAll('[data-audit-cat]').forEach(btn => {
  btn.onclick = () => {
    auditFilter = btn.dataset.auditCat || 'all';
    document.querySelectorAll('[data-audit-cat]').forEach(b => b.classList.toggle('active', b === btn));
    renderAuditTable();
  };
});
