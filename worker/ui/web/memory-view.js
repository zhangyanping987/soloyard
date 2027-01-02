// What a project has settled on. Confirmed lines go into every new task; proposed ones wait for a yes.
window.FleetMemory = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DID = { edit: '改了', confirm: '确认', archive: '停用', restore: '重新启用' };
  const memCache = new Map();

  function mount(box, { repo, branch = 'dev', toast = () => {}, onChange = () => {} }) {
    const cacheKey = `${repo}@${branch}`;
    let mem = memCache.get(cacheKey) ?? null;
    let confirmedMem = mem ? JSON.parse(JSON.stringify(mem)) : null;
    let error = '';
    let syncingCount = 0;
    let writeGen = 0;
    let syncPollTimer = null;
    let writeChain = Promise.resolve();
    let editing = null; // a record's id, or 'new'

    const call = async (path, body) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), body ? 45_000 : 15_000);
      try {
        const res = await fetch(path, {
          ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
          signal: ac.signal,
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || '没成功，再试一次');
        return out;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('请求超时，请点重试');
        throw err;
      } finally {
        clearTimeout(timer);
      }
    };

    const cloneMem = m => (m ? JSON.parse(JSON.stringify(m)) : null);

    function applyLocal(base, change) {
      if (!base) return null;
      const next = cloneMem(base);
      const nowIso = new Date().toISOString();
      if (change.action === 'enable') next.enabled = true;
      else if (change.action === 'disable') next.enabled = false;
      else if (change.action === 'add') {
        const text = String(change.text ?? '').replace(/\s+/g, ' ').trim();
        if (text) {
          next.records.push({
            id: `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            status: 'active',
            text,
            scope: String(change.scope ?? '').replace(/\s+/g, ' ').trim(),
            source: '手动添加',
            proposedBy: '用户',
            confirmedBy: '用户',
            createdAt: nowIso,
            updatedAt: nowIso,
            history: [],
          });
        }
      } else {
        const r = next.records.find(x => x.id === change.id);
        if (r) {
          if (change.action === 'edit') {
            if (change.text !== undefined) r.text = String(change.text).replace(/\s+/g, ' ').trim();
            if (change.scope !== undefined) r.scope = String(change.scope).replace(/\s+/g, ' ').trim();
          } else if (change.action === 'confirm' || change.action === 'restore') {
            r.status = 'active';
          } else if (change.action === 'archive') {
            r.status = 'archived';
          }
          r.updatedAt = nowIso;
        }
      }
      return next;
    }

    function scheduleSyncPoll() {
      clearTimeout(syncPollTimer);
      if (!mem?.pendingSync) return;
      syncPollTimer = setTimeout(() => {
        if (box.isConnected) load({ quiet: true });
      }, 3000);
    }

    async function load({ quiet = false } = {}) {
      const gen = writeGen;
      try {
        const fetched = await call(`/api/memory?${new URLSearchParams({ repo, branch })}`);
        if (gen !== writeGen || syncingCount > 0) return;
        mem = fetched;
        confirmedMem = cloneMem(fetched);
        memCache.set(cacheKey, mem);
        error = '';
        onChange(repo, mem);
        scheduleSyncPoll();
      } catch (err) {
        if (quiet || gen !== writeGen || syncingCount > 0) return;
        error = err.message;
      }
      render();
    }

    function run(change, done) {
      if (mem?.syncError) {
        error = '上次保存失败，请先重试同步';
        render(true);
        return;
      }
      writeGen += 1;
      const optimistic = applyLocal(mem, change);
      if (optimistic) {
        optimistic.pendingSync = true;
        optimistic.syncError = '';
        mem = optimistic;
        memCache.set(cacheKey, mem);
        onChange(repo, mem);
      }
      error = '';
      editing = null;
      syncingCount += 1;
      render();
      writeChain = writeChain.then(async () => {
        try {
          const saved = await call('/api/memory/change', { repo, branch, ...change });
          confirmedMem = cloneMem(saved);
          if (syncingCount === 1) {
            mem = saved;
            memCache.set(cacheKey, mem);
            scheduleSyncPoll();
          }
          error = '';
          if (!saved.pendingSync) toast(done);
          onChange(repo, saved);
        } catch (err) {
          if (syncingCount === 1) {
            const base = cloneMem(confirmedMem);
            if (base) {
              mem = base;
              memCache.set(cacheKey, mem);
              onChange(repo, mem);
            }
          }
          error = err.message;
        } finally {
          syncingCount = Math.max(0, syncingCount - 1);
          render(Boolean(error));
        }
      });
    }

    async function retrySync() {
      syncingCount += 1;
      error = '';
      render();
      try {
        const saved = await call('/api/memory/change', { repo, branch, action: 'retry_sync' });
        confirmedMem = cloneMem(saved);
        mem = saved;
        memCache.set(cacheKey, mem);
        toast('正在重新同步…');
        scheduleSyncPoll();
      } catch (err) {
        error = err.message;
      } finally {
        syncingCount = Math.max(0, syncingCount - 1);
        render();
      }
    }

    async function discardFailed() {
      writeGen += 1;
      syncingCount += 1;
      error = '';
      render();
      try {
        const saved = await call('/api/memory/change', { repo, branch, action: 'discard_failed' });
        confirmedMem = cloneMem(saved);
        mem = saved;
        memCache.set(cacheKey, mem);
        onChange(repo, saved);
        toast('已放弃未同步改动，恢复为最新内容');
      } catch (err) {
        error = err.message;
      } finally {
        syncingCount = Math.max(0, syncingCount - 1);
        render();
      }
    }

    const form = (r = {}) => `<div class="mem-form"><textarea data-mem-text rows="2" maxlength="200" aria-label="要记住的结论" placeholder="一句结论，例如：封面统一用 16:9">${esc(r.text)}</textarea>` +
      `<input type="text" data-mem-scope maxlength="60" aria-label="管哪类任务" placeholder="只管哪类任务（管全部就不填）" value="${esc(r.scope)}" />` +
      `<div class="review-actions"><button type="button" class="sm primary" data-mem-save>保存</button><button type="button" class="sm" data-mem-cancel>取消</button></div></div>`;

    function row(r) {
      if (editing === r.id) return `<div class="mem-row">${form(r)}</div>`;
      const act = (a, text, cls = '') => `<button type="button" class="sm ${cls}" data-mem-act="${a}" data-mem-id="${esc(r.id)}">${text}</button>`;
      const facts = [r.scope ? `只管：${r.scope}` : '', r.source ? `来源：${r.source}` : '', r.status === 'candidate' ? `${r.proposedBy} 建议` : `${r.confirmedBy} 确认`, FleetPlain.shortTime(r.updatedAt)].filter(Boolean).join(' · ');
      const past = (r.history ?? []).length ? `<details><summary>改过 ${r.history.length} 次</summary>${[...r.history].reverse().map(h => `<div class="hint">${esc(FleetPlain.shortTime(h.at))} ${esc(h.by)} ${DID[h.action] ?? ''}，之前写的是：${esc(h.text)}</div>`).join('')}</details>` : '';
      const buttons = String(r.id).startsWith('tmp-') ? '' : r.status === 'candidate' ? act('confirm', '记住', 'primary') + act('edit', '改一下') + act('archive', '不用记')
        : r.status === 'active' ? act('edit', '改') + act('archive', '停用') : act('restore', '重新启用');
      return `<div class="mem-row"><div class="mem-text"><div>${esc(r.text)}</div><div class="hint">${esc(facts)}</div>${past}</div><div class="review-actions">${buttons}</div></div>`;
    }

    function render(keep = false) {
      const typed = keep ? { text: box.querySelector('[data-mem-text]')?.value, scope: box.querySelector('[data-mem-scope]')?.value } : {};
      if (!mem) { box.innerHTML = error ? `<div class="hint" style="color:var(--bad);">没读到：${esc(error)}</div><div class="review-actions"><button type="button" class="sm" data-mem-again>再试一次</button></div>` : '<div class="hint">正在读取...</div>'; const b = box.querySelector('[data-mem-again]'); if (b) b.onclick = () => { error = ''; render(); load(); }; return; }
      const of = s => mem.records.filter(r => r.status === s).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      const [waiting, active, old] = ['candidate', 'active', 'archived'].map(of);
      const syncHint = (syncingCount > 0 || mem.pendingSync)
        ? '<div class="hint" style="margin-bottom:6px;">后台同步中…</div>'
        : '';
      const syncErrBanner = mem.syncError
        ? `<div class="banner warn" style="margin-bottom:8px;"><div>${esc(`同步未完成：${mem.syncError}`)}</div><div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="sm" data-mem-retry-sync>重试同步</button><button type="button" class="sm" data-mem-discard-failed>放弃未同步改动</button></div></div>`
        : '';
      box.innerHTML = syncHint + syncErrBanner +
        (error ? `<div class="hint" style="color:var(--bad);">${esc(error)}</div>` : '') +
        (mem.enabled ? '' : '<div class="banner"><div>这个项目关了记忆：新任务不会带上下面这些，AI 也不会再提建议。</div></div>') +
        (waiting.length ? `<h4>AI 建议记住 <span class="col-count">${waiting.length}</span></h4>${waiting.map(row).join('')}` : '') +
        `<h4>已经定下的 <span class="col-count">${active.length}</span></h4>${active.map(row).join('') || '<div class="hint">还没有。定下一件以后都要照着做的事，就记在这里。</div>'}` +
        (editing === 'new' ? `<div class="mem-row">${form()}</div>` : `<div class="review-actions"><button type="button" data-mem-new>添加一条</button></div>`) +
        (old.length ? `<details><summary>停用的 ${old.length} 条</summary>${old.map(row).join('')}</details>` : '') +
        `<label class="check-line mem-switch"><input type="checkbox" data-mem-on ${mem.enabled ? 'checked' : ''}> 新任务自动带上这些，验收时让 AI 提建议</label>`;
      if (typed.text !== undefined && box.querySelector('[data-mem-text]')) { box.querySelector('[data-mem-text]').value = typed.text; box.querySelector('[data-mem-scope]').value = typed.scope; }
      box.querySelectorAll('[data-mem-act]').forEach(b => {
        b.onclick = () => {
          const { memAct: action, memId: id } = b.dataset;
          if (action === 'edit') { editing = id; render(); box.querySelector('[data-mem-text]').focus(); return; }
          run({ action, id }, { confirm: '记住了，下一个新任务就会带上', archive: '不再用这条了', restore: '重新启用了' }[action]);
        };
      });
      const retryBtn = box.querySelector('[data-mem-retry-sync]');
      if (retryBtn) retryBtn.onclick = retrySync;
      const discardBtn = box.querySelector('[data-mem-discard-failed]');
      if (discardBtn) discardBtn.onclick = discardFailed;
      const add = box.querySelector('[data-mem-new]');
      if (add) add.onclick = () => { editing = 'new'; render(); box.querySelector('[data-mem-text]').focus(); };
      const cancel = box.querySelector('[data-mem-cancel]');
      if (cancel) cancel.onclick = () => { editing = null; error = ''; render(); };
      const save = box.querySelector('[data-mem-save]');
      if (save) save.onclick = () => run({ action: editing === 'new' ? 'add' : 'edit', id: editing, text: box.querySelector('[data-mem-text]').value, scope: box.querySelector('[data-mem-scope]').value }, '保存好了');
      box.querySelector('[data-mem-on]').onchange = e => run({ action: e.target.checked ? 'enable' : 'disable' }, e.target.checked ? '打开了' : '关了，任务照常做');
    }

    if (mem) onChange(repo, mem);
    render();
    load();
    return { reload: () => load({ quiet: true }), repo, branch };
  }
  return { mount };
})();
