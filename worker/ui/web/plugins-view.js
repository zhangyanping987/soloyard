// The list of plugins and what each may do on this computer. The console and the setup wizard both show it.
// Nothing is switched on until its permission has been on screen, ticked, and the button pressed.
window.FleetPlugins = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TITLES = { install: '装它的命令行', work: '让它干活', quota: '读额度', signin: '每天签到' };

  function mount(box, { url = p => p, toast = () => {}, onChange = () => {}, picks = new Map() } = {}) {
    let data = null;
    let error = '';
    let busy = false;
    let timer = null;
    let moreOpen = false;
    let importOpen = false;
    let importUrl = '';
    let importJson = '';
    // picks: `${id}:${key}` -> what the person set, only while it differs from what is on

    const call = async (path, body) => {
      const res = await fetch(url(path), body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(res.status === 404 ? '这台电脑的版本太旧，先更新它' : out.error || '没成功，再试一次');
      return out;
    };
    const isOn = (p, key) => (key === 'work' ? p.agreed : key === 'install' ? false : p.agreed && p.on[key]);
    const installing = p => data.installing === p.id || data.waiting.includes(p.id);

    function permission(p, x) {
      const fixed = (x.key === 'work' && p.agreed) || (x.key === 'install' && p.installed);
      if (x.key === 'install' && p.installed) return '';
      const id = `${p.id}:${x.key}`;
      const on = picks.has(id) ? picks.get(id) : isOn(p, x.key);
      const text = `<b>${esc(TITLES[x.key] ?? x.key)}</b> <span class="hint">${esc(x.text)}</span>` +
        (x.risk ? `<div class="hint" style="color:var(--warn);">注意：${esc(x.risk)}</div>` : '');
      if (fixed) return `<div class="plugin-perm"><span class="plugin-dot">·</span><div>${text}</div></div>`;
      const wait = x.key === 'install' && installing(p);
      const sizeNote = x.key === 'install' && wait ? ' <span class="hint">（大文件下载可能需数分钟，请勿重复点击）</span>' : '';
      return `<div class="plugin-perm"><input type="checkbox" id="pl-${esc(id)}" data-pick="${esc(id)}" ${on || wait ? 'checked' : ''} ${busy || wait ? 'disabled' : ''}><label for="pl-${esc(id)}">${text}${sizeNote}</label></div>`;
    }

    function row(p) {
      const state = installing(p) ? ['warn', data.installing === p.id ? '正在下载安装，请稍候...' : '排队等装']
        : p.off ? ['', '停用了'] : p.changed ? ['warn', '内容变了，要重新同意'] : !p.agreed ? ['warn', '你加的，还没同意']
          : p.installed ? ['ok', '能用'] : p.app ? ['warn', '缺命令行'] : ['', '没装'];
      const failed = data.failed?.id === p.id ? `<div class="hint" style="color:var(--bad);">没装上：${esc(data.failed.error)}${FleetHelp.buttons({ error: `没装上 ${p.label} 命令行：${data.failed.error}`, where: 'AI 插件' })}</div>` : '';
      const cmds = p.permissions.filter(x => x.command && !(x.key === 'install' && p.installed));
      const real = cmds.length ? `<details class="plugin-cmd"><summary>实际运行的命令</summary>${cmds.map(x => `<div>${esc(TITLES[x.key] ?? x.key)}：<code>${esc(x.command)}</code></div>`).join('')}</details>` : '';
      return `<section class="plugin-row"><div class="plugin-head"><b>${esc(p.label)}</b><span class="tag-chip ${state[0]}">${esc(state[1])}</span>${p.untested ? '<span class="tag-chip warn" title="按官方说明接的，还没真的跑过">没实测</span>' : ''}<span class="hint">${esc(p.about)}</span>` +
        (p.source === 'mine' ? `<button type="button" class="sm danger" data-remove="${esc(p.id)}" ${busy ? 'disabled' : ''}>卸载</button>` : '') +
        `<button type="button" class="sm" data-off="${esc(p.id)}" ${busy ? 'disabled' : ''}>${p.off ? '启用' : '停用'}</button></div>` +
        (p.off ? '' : p.permissions.map(x => permission(p, x)).join('') + real) + failed + '</section>';
    }

    function render() {
      if (!box.isConnected) return clearTimeout(timer);
      if (!data) { box.innerHTML = error ? `<div class="hint" style="color:var(--bad);">${esc(error)}</div>` : '<div class="hint">正在读取...</div>'; return undefined; }
      const near = data.plugins.filter(p => p.app || p.installed || p.source === 'mine');
      const rest = data.plugins.filter(p => !near.includes(p));
      const n = picks.size;
      box.innerHTML = (error ? `<div class="hint" style="color:var(--bad);">${esc(error)}</div>` : '') +
        data.broken.map(b => `<div class="hint" style="color:var(--bad);">${esc(b.file)} 用不了：${esc(b.error)}</div>`).join('') +
        (near.length ? near.map(row).join('') : '<div class="hint">这台电脑上还没认出 AI 软件，可以从下面挑一个装。</div>') +
        (rest.length ? `<details class="plugin-more" ${moreOpen ? 'open' : ''}><summary>还支持 ${rest.length} 个，这台电脑没装</summary>${rest.map(row).join('')}</details>` : '') +
        `<section class="plugin-row"><div class="plugin-perm"><input type="checkbox" id="pl-self" data-self ${data.autoSelfCheck ? 'checked' : ''} ${busy ? 'disabled' : ''}><label for="pl-self"><b>装好、登录好就试一遍</b> <span class="hint">让 AI 自己查能做什么、缺什么，花一点额度</span></label></div></section>` +
        `<details class="plugin-more plugin-import" ${importOpen ? 'open' : ''}><summary>+ 导入 / 下载自定义插件（JSON 或 https 链接）</summary>` +
        `<div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">` +
        `<input type="text" data-import-url placeholder="https://example.com/my-plugin.json" value="${esc(importUrl)}" ${busy ? 'disabled' : ''} />` +
        `<textarea data-import-json rows="4" placeholder='{"id":"my-ai","label":"My AI"}' style="font-family:ui-monospace,monospace;font-size:12px;" ${busy ? 'disabled' : ''}>${esc(importJson)}</textarea>` +
        `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><button type="button" class="sm" data-do-import ${busy ? 'disabled' : ''}>导入插件（先看权限再启用）</button><span class="hint">新导入的插件默认不开启，勾选同意权限后才会生效。</span></div>` +
        `</div></details>` +
        `<div class="plugin-foot"><button type="button" class="primary" data-apply ${n && !busy ? '' : 'disabled'}>${busy ? '正在保存...' : n ? `同意并保存 ${n} 处改动` : '没有改动'}</button></div>`;

      box.querySelector('.plugin-more')?.addEventListener('toggle', e => { moreOpen = e.target.open; });
      box.querySelector('.plugin-import')?.addEventListener('toggle', e => { importOpen = e.target.open; });
      box.querySelector('[data-import-url]')?.addEventListener('input', e => { importUrl = e.target.value; });
      box.querySelector('[data-import-json]')?.addEventListener('input', e => { importJson = e.target.value; });
      box.querySelector('[data-do-import]')?.addEventListener('click', async () => {
        const u = importUrl.trim();
        const j = importJson.trim();
        if (!u && !j) { error = '请填写 https 插件链接或粘贴插件 JSON'; render(); return; }
        await runCustom('/api/plugins/import', u ? { url: u } : { json: j }, '已导入，请在列表里核对权限后启用', () => { importUrl = ''; importJson = ''; importOpen = false; });
      });
      box.querySelectorAll('[data-pick]').forEach(el => {
        el.onchange = () => {
          const [id, key] = el.dataset.pick.split(':');
          if (el.checked === isOn(data.plugins.find(p => p.id === id), key)) picks.delete(el.dataset.pick);
          else picks.set(el.dataset.pick, el.checked);
          const btn = box.querySelector('[data-apply]');
          btn.disabled = !picks.size;
          btn.textContent = picks.size ? `同意并保存 ${picks.size} 处改动` : '没有改动';
        };
      });
      box.querySelectorAll('[data-off]').forEach(b => {
        b.onclick = () => {
          const p = data.plugins.find(x => x.id === b.dataset.off);
          run([{ id: p.id, seen: p.fingerprint, off: !p.off }], p.off ? `${p.label} 启用了` : `${p.label} 停用了，点“启用”就恢复`);
        };
      });
      box.querySelectorAll('[data-remove]').forEach(b => {
        b.onclick = () => {
          const p = data.plugins.find(x => x.id === b.dataset.remove);
          if (!p) return;
          if (typeof window.confirm === 'function' && !window.confirm(`确定卸载自定义插件「${p.label}」？`)) return;
          runCustom('/api/plugins/remove', { id: p.id }, `已卸载 ${p.label}`);
        };
      });
      box.querySelector('[data-self]').onchange = e => run([], '改好了', { autoSelfCheck: e.target.checked });
      box.querySelector('[data-apply]').onclick = () => {
        const byId = new Map();
        for (const [k, v] of picks) {
          const [id, key] = k.split(':');
          if (!byId.has(id)) byId.set(id, { id, seen: data.plugins.find(p => p.id === id).fingerprint });
          if (key !== 'work') byId.get(id)[key] = v;
        }
        run([...byId.values()], '保存好了');
      };
      return undefined;
    }

    async function runCustom(path, body, done, onOk) {
      busy = true;
      error = '';
      render();
      try {
        data = await call(path, body);
        if (onOk) onOk();
        toast(done);
        onChange();
      } catch (err) {
        error = err.message;
      }
      busy = false;
      render();
      poll();
    }

    async function run(changes, done, options = null) {
      busy = true;
      error = '';
      render();
      try {
        if (options) data = await call('/api/plugins/options', options);
        for (const c of changes) {
          data = await call('/api/plugins/apply', c);
          for (const k of [...picks.keys()]) if (k.startsWith(`${c.id}:`)) picks.delete(k);
        }
        toast(data.installing ? '保存好了，正在装' : done);
        onChange();
      } catch (err) {
        error = err.message;
      }
      busy = false;
      if (error) await load(true);
      else { render(); poll(); }
    }

    function poll() {
      clearTimeout(timer);
      if (data?.installing && box.isConnected) timer = setTimeout(load, 3000);
    }

    async function load(keepError = false) {
      const was = data?.installing;
      try {
        data = await call('/api/plugins');
        if (keepError !== true) error = '';
      } catch (err) { error = err.message; }
      if (was && !data?.installing) onChange();
      if (!busy) render();
      poll();
    }

    render();
    load();
    return { reload: load, stop: () => clearTimeout(timer) };
  }
  return { mount };
})();
