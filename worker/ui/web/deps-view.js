// Which task waits for which, drawn per project. The same rules as pickNextTask in markdown-plan.mjs.
window.FleetDeps = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const OPEN = ['todo', 'blocked', 'running', 'review'];
  const list = ids => ids.map(id => `#${id}`).join('、');

  // One project's tasks in, the picture's facts out.
  function build(tasks, { showDone = false } = {}) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const maxId = Math.max(0, ...byId.keys());
    const edges = [];
    const missing = [];
    const dropped = [];
    for (const t of tasks) {
      if (!OPEN.includes(t.status) && !(showDone && t.status === 'done')) continue;
      const notStarted = ['todo', 'blocked'].includes(t.status);
      for (const from of new Set(t.waits ?? [])) {
        const accepted = Boolean(t.waitsAccepted?.includes(from));
        const dep = byId.get(from);
        // Lower numbers missing from the table were archived after acceptance; higher ones never existed.
        if (!dep) { if (from > maxId && notStarted) missing.push({ id: t.id, from }); continue; }
        if (dep.status === 'cancelled' && notStarted) dropped.push({ id: t.id, from });
        // Work that has started no longer waits, whatever became of the task before it.
        const met = !notStarted || (accepted ? ['done'] : ['done', 'review']).includes(dep.status);
        edges.push({ from, to: t.id, accepted, met });
      }
    }
    const waiting = edges.filter(e => !e.met);
    const next = new Map();
    const prev = new Map();
    for (const e of waiting) {
      next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
      prev.set(e.to, [...(prev.get(e.to) ?? []), e.from]);
    }
    const reach = (id, map) => {
      const seen = new Set();
      const todo = [...(map.get(id) ?? [])];
      while (todo.length) {
        const x = todo.pop();
        if (seen.has(x)) continue;
        seen.add(x);
        todo.push(...(map.get(x) ?? []));
      }
      return seen;
    };
    const after = new Map([...byId.keys()].map(id => [id, reach(id, next)]));
    const loops = [];
    const inLoop = new Set();
    for (const id of [...byId.keys()].sort((a, b) => a - b)) {
      if (inLoop.has(id) || !after.get(id).has(id)) continue;
      const ring = [...after.get(id)].filter(x => after.get(x).has(id)).sort((a, b) => a - b);
      ring.forEach(x => inLoop.add(x));
      loops.push(ring);
    }
    const stuck = new Set([...missing, ...dropped].map(x => x.id));
    // What to deal with first: it holds others up and nothing holds it up.
    const first = [...next.keys()].filter(id => !prev.get(id)?.length && !inLoop.has(id) && byId.get(id).status !== 'cancelled').map(id => ({
      task: byId.get(id),
      after: [...after.get(id)].sort((a, b) => a - b),
      opens: [...new Set(next.get(id))].filter(x => prev.get(x).length === 1 && !stuck.has(x)).sort((a, b) => a - b),
      needsAcceptance: waiting.some(e => e.from === id && e.accepted),
    })).sort((a, b) => b.after.length - a.after.length || a.task.id - b.task.id);

    // Whatever lies further down the line comes later, whichever number it has.
    const depth = new Map([...byId.keys()].map(id => [id, reach(id, prev).size]));
    const inOrder = ids => [...ids].sort((a, b) => depth.get(a) - depth.get(b) || a - b);
    for (const f of first) f.after = inOrder(f.after);
    const linked = new Set(edges.flatMap(e => (showDone || (byId.get(e.from).status !== 'done') ? [e.from, e.to] : [])));
    [...stuck].forEach(id => linked.add(id));
    const nodes = [...linked].map(id => byId.get(id));
    const shown = edges.filter(e => linked.has(e.from) && linked.has(e.to));
    const alone = tasks.filter(t => OPEN.includes(t.status) && !linked.has(t.id));

    // Rows from top to bottom. A ring has no top, so its own lines do not push tasks down.
    const level = new Map(nodes.map(t => [t.id, 0]));
    const sameRing = (a, b) => inLoop.has(a) && loops.some(r => r.includes(a) && r.includes(b));
    for (let i = 0, moved = true; moved && i <= nodes.length; i++) {
      moved = false;
      for (const e of shown) {
        if (sameRing(e.from, e.to) || level.get(e.to) > level.get(e.from)) continue;
        level.set(e.to, level.get(e.from) + 1);
        moved = true;
      }
    }
    const rows = [];
    for (const t of [...nodes].sort((a, b) => a.id - b.id)) (rows[level.get(t.id)] ??= []).push(t.id);
    const place = new Map();
    const filled = rows.filter(Boolean).map(row => {
      const want = id => {
        const xs = shown.filter(e => e.to === id && place.has(e.from)).map(e => place.get(e.from));
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 99;
      };
      const sorted = row.map(id => [id, want(id)]).sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(x => x[0]);
      sorted.forEach((id, i) => place.set(id, i));
      return sorted;
    });
    return { byId, edges: shown, rows: filled, loops, missing, dropped, first, alone, before: id => inOrder(reach(id, prev)), after: id => inOrder(after.get(id) ?? []) };
  }

  const STATUS = { todo: ['待做', ''], running: ['正在做', 'ok'], review: ['待验收', 'warn'], blocked: ['卡住', 'bad'], done: ['已完成', ''], cancelled: ['已放弃', ''] };
  const sortOut = (t, who) => (t.status === 'running' ? '正在做' : t.status === 'review' ? '等验收' : t.status === 'blocked' ? '卡住了' : t.assignee ? `等 ${who} 来做` : '排队等人做');

  function firstLines(g, who) {
    return g.first.slice(0, 3).map(f => {
      const later = f.after.filter(id => !f.opens.includes(id));
      const done = f.needsAcceptance ? '验收通过后' : '做完后';
      const say = f.opens.length ? `${done} ${list(f.opens)} 就能开工${later.length ? `，后面还排着 ${list(later.slice(0, 6))}${later.length > 6 ? ` 等 ${later.length} 个` : ''}` : ''}` : `挡着 ${list(f.after.slice(0, 6))}，它们还要等别的`;
      return `<button type="button" class="dep-first" data-dep-pick="${f.task.id}"><b>#${f.task.id} ${esc(f.task.title)}</b> <span class="pill ${STATUS[f.task.status][1]}">${esc(sortOut(f.task, who(f.task)))}</span><span class="hint">${esc(say)}</span></button>`;
    }).join('');
  }

  function troubles(g) {
    return [
      ...g.loops.map(r => (r.length === 1 ? `#${r[0]} 写成了等它自己，永远开不了工` : `${list(r)} 互相在等，谁也开不了工，要去掉其中一个“等”`)),
      ...g.missing.map(m => `#${m.id} 在等 #${m.from}，但没有这个任务，可能写错了号`),
      ...g.dropped.map(m => `#${m.id} 在等 #${m.from}，但 #${m.from} 已经放弃，会一直等下去`),
    ];
  }

  // `pick` is the chosen task. The same task clicked twice opens its details.
  function draw(box, tasks, { showDone = false, pick = null, hit = null, label = '', who = () => '', onPick = () => {}, onOpen = () => {} } = {}) {
    const g = build(tasks, { showDone });
    const bad = troubles(g);
    const head = `${label ? `<h3 class="dep-title">${esc(label)}</h3>` : ''}` + bad.map(b => `<div class="banner bad"><div>${esc(b)}</div></div>`).join('') +
      (g.first.length ? `<div class="hint">先处理这${g.first.length > 1 ? '几件' : '件'}</div><div class="dep-firsts">${firstLines(g, who)}</div>` : '');
    const chosen = pick !== null && g.rows.some(r => r.includes(pick)) ? pick : null;
    const near = chosen === null ? null : new Set([chosen, ...g.before(chosen), ...g.after(chosen)]);
    const [before, after] = chosen === null ? [[], []] : [g.before(chosen), g.after(chosen)].map(ids => ids.filter(x => x !== chosen));
    const strip = chosen === null ? '' : `<div class="dep-strip"><div><b>#${chosen}</b> ${before.length ? `还在等 ${list(before)}` : '前面没有要等的'}；${after.length ? `它影响 ${list(after)}` : '后面没有任务在等它'}</div>` +
      `<div class="review-actions"><button type="button" class="sm primary" data-dep-open="${chosen}">看详情</button><button type="button" class="sm" data-dep-clear>取消</button></div></div>`;
    const alone = g.alone.length ? `<details class="dep-alone"><summary>不用等别人的 ${g.alone.length} 个</summary><div class="meta">${g.alone.map(t => `<button type="button" class="sm" data-dep-open="${t.id}">#${t.id} ${esc(t.title.slice(0, 24))}</button>`).join('')}</div></details>` : '';
    if (!g.rows.length) {
      box.innerHTML = `${head}<div class="empty-state"><span>没有互相等的任务</span></div>${alone}`;
    } else {
      const W = Math.min(230, Math.max(150, (box.clientWidth || 700) / 2 - 24));
      const H = 74;
      const [GX, GY] = [16, 46];
      const most = Math.max(...g.rows.map(r => r.length));
      const width = Math.max(most * (W + GX) - GX, Math.min(box.clientWidth || 700, 700) - 4);
      const pos = new Map();
      g.rows.forEach((row, y) => row.forEach((id, i) => pos.set(id, { x: (width - (row.length * (W + GX) - GX)) / 2 + i * (W + GX), y: y * (H + GY) })));
      const lines = g.edges.map(e => {
        const [a, b] = [pos.get(e.from), pos.get(e.to)];
        const [x1, y1, x2, y2] = [a.x + W / 2, a.y + H, b.x + W / 2, b.y];
        const back = y2 <= y1;
        const far = !back && b.y - a.y > H + GY + 1;
        const side = Math.max(a.x, b.x) + W + 10;
        const d = back ? `M${a.x + W},${a.y + H / 2} C${side + 24},${a.y + H / 2} ${side + 24},${b.y + H / 2} ${b.x + W},${b.y + H / 2}`
          : far && Math.abs(x1 - x2) < W ? `M${a.x + W},${a.y + H / 2} C${side + 8},${a.y + H} ${side + 8},${b.y} ${b.x + W},${b.y + H / 2}`
            : `M${x1},${y1} C${x1},${y1 + GY / 2} ${x2},${y2 - GY / 2} ${x2},${y2 - 2}`;
        const cls = `${e.met ? 'met' : 'wait'}${e.accepted ? ' acc' : ''}${near && !(near.has(e.from) && near.has(e.to)) ? ' dim' : ''}`;
        const text = e.accepted ? (e.met ? '验收过了' : '等验收') : e.met ? '做完了' : '等做完';
        const [tx, ty] = back || (far && Math.abs(x1 - x2) < W) ? [side - 4, (a.y + b.y + H) / 2] : [(x1 + x2) / 2 + 7, (y1 + y2) / 2 + 4];
        return `<g class="dep-line ${cls}"><path d="${d}" marker-end="url(#depArrow${e.met ? 'Met' : ''})"/><text x="${tx}" y="${ty}">${text}</text></g>`;
      }).join('');
      const cards = g.rows.flat().map(id => {
        const t = g.byId.get(id);
        const p = pos.get(id);
        const [st, cls] = STATUS[t.status];
        return `<button type="button" class="dep-node st-${esc(t.status)}${id === chosen ? ' on' : ''}${near && !near.has(id) ? ' dim' : ''}${hit?.has(id) ? ' hit' : ''}" data-dep-node="${id}" aria-pressed="${id === chosen}" title="${esc(t.title)}" style="left:${p.x}px;top:${p.y}px;width:${W}px;height:${H}px;">` +
          `<span class="dep-name">#${id} ${esc(t.title)}</span><span class="meta"><span class="pill ${cls}">${esc(t.question ? '有事要问' : st)}</span><span class="dep-who">${esc(who(t) || '谁有空谁做')}</span></span></button>`;
      }).join('');
      const height = g.rows.length * (H + GY) - GY;
      box.innerHTML = head + strip + `<div class="dep-scroll"><div class="dep-canvas" style="width:${width}px;height:${height}px;">` +
        `<svg width="${width + 40}" height="${height}" aria-hidden="true"><defs>${['', 'Met'].map(k => `<marker id="depArrow${k}" class="dep-head${k ? ' met' : ''}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L8,4 L0,8 z"/></marker>`).join('')}</defs>${lines}</svg>${cards}</div></div>` +
        `<div class="hint">从上往下做：实线等上面的做完，虚线要等它验收通过。点一个任务看它卡着谁。</div>${alone}`;
    }
    box.querySelectorAll('[data-dep-pick], [data-dep-node]').forEach(b => {
      const id = Number(b.dataset.depPick ?? b.dataset.depNode);
      b.onclick = () => (id === chosen && b.dataset.depNode ? onOpen(id) : onPick(id));
    });
    box.querySelectorAll('[data-dep-open]').forEach(b => { b.onclick = () => onOpen(Number(b.dataset.depOpen)); });
    box.querySelector('[data-dep-clear]')?.addEventListener('click', () => onPick(null));
    return g;
  }

  return { build, draw, troubles };
})();
