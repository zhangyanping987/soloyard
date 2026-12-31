// How much each AI tool has left, shown the way its platform counts: percent or credits.
// Credits of different platforms are not the same thing, so they are never added up.
window.FleetQuota = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = n => Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const pctText = p => `${p > 0 && p < 1 ? '不到 1' : Math.floor(p)}%`;
  const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

  function when(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return d.toDateString() === new Date().toDateString() ? `今天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }

  // Computers on an older version send only the raw numbers.
  function windowsOf(a) {
    if (Array.isArray(a?.quotaWindows)) return a.quotaWindows;
    const q = a?.quota ?? {};
    const unit = q.unit || '积分';
    const out = [];
    if (isNum(q.remaining) && Number(q.limit) > 0) {
      out.push({ label: '', remaining: Number(q.remaining), limit: Number(q.limit), unit, remainingPct: Math.max(0, Math.min(100, (q.remaining / q.limit) * 100)) });
    }
    if (isNum(a?.credits) && Number(a.credits) !== Number(q.remaining)) out.push({ label: out.length ? '合计' : '', remaining: Number(a.credits), unit });
    return out;
  }

  const isBack = w => Boolean(w.resetAt) && Date.parse(w.resetAt) <= Date.now();
  const cls = w => (isBack(w) || !isNum(w.remainingPct) ? '' : w.remainingPct < 10 ? 'bad' : w.remainingPct < 30 ? 'warn' : 'ok');
  const amount = w => (w.unlimited ? '不限量' : isNum(w.remaining) ? `${num(w.remaining)} ${w.unit || '积分'}` : pctText(w.remainingPct));

  // One short figure for a chip. A tool with several groups of models counts as its best group.
  function short(a) {
    const ws = windowsOf(a);
    if (!ws.length) return null;
    const groups = new Map();
    for (const w of ws) {
      const cur = groups.get(w.group ?? '');
      if (!cur || (isNum(w.remainingPct) && (!isNum(cur.remainingPct) || w.remainingPct < cur.remainingPct))) groups.set(w.group ?? '', w);
    }
    const w = [...groups.values()].sort((x, y) => (y.remainingPct ?? 101) - (x.remainingPct ?? 101))[0];
    return { text: `剩 ${amount(w)}`, cls: cls(w) };
  }

  function rows(a) {
    return windowsOf(a).map(w => {
      const name = [w.group, w.label].filter(Boolean).join(' · ');
      const pct = isNum(w.remainingPct) ? Number(w.remainingPct) : null;
      const total = isNum(w.remaining) && Number(w.limit) > 0 ? `<span class="hint">共 ${num(w.limit)}</span>` : '';
      const reset = w.resetAt ? `<span class="hint">${isBack(w) ? '已到恢复时间' : `${when(w.resetAt)} 恢复`}</span>` : '';
      return `<div class="quota-row">${name ? `<span class="quota-name">${esc(name)}</span>` : ''}` +
        `<b class="quota-num ${cls(w)}">剩 ${esc(amount(w))}</b>` +
        (pct === null ? '' : `<span class="quota-bar" role="img" aria-label="剩余额度"><i class="${cls(w)}" style="width:${pct}%"></i></span>`) +
        `${total}${reset}</div>`;
    }).join('');
  }

  // The full block: figures, where they came from and when, or a plain "cannot be read".
  function block(a) {
    const body = rows(a);
    const at = a?.quotaUpdatedAt || a?.quota?.updatedAt;
    if (body) {
      const src = a?.quotaSource === 'manual' ? '手动填的' : '自动读取';
      return `<div class="quota">${body}<div class="hint">${src}${at ? ` · ${when(at)}` : ''}</div></div>`;
    }
    const why = a?.canReadQuota ? '还没读到，点“刷新”试试' : '读不到：它没有查额度的命令，可以手动填';
    return `<div class="quota"><div class="hint">${why}</div></div>`;
  }

  return { short, block, windowsOf };
})();
