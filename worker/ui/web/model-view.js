// Choosing a model and how hard it thinks, out of what the tool itself offers on that computer.
const FleetModels = (() => {
  const EFFORTS = { off: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极限' };
  const OWN = '__own';
  // The same tool on several computers: everything any of them offers.
  const toolsOf = (cli, node) => (node ? nodeClis(node) : [...nodeClis('local'), ...(state.fleet?.nodes ?? []).flatMap(n => n.doctor?.clis ?? [])])
    .filter(c => c.name === cli && c.installed);
  const modelsOf = (cli, node = null) => {
    const byId = new Map();
    for (const t of toolsOf(cli, node)) for (const m of t.info?.models ?? []) if (!['auto', 'default'].includes(m.id)) byId.set(m.id, byId.get(m.id) ?? m);
    for (const id of state.localConfig?.modelProfiles?.[cli]?.models ?? []) if (!byId.has(id)) byId.set(id, { id, name: id });
    return [...byId.values()];
  };
  const defaultOf = (cli, node) => toolsOf(cli, node).flatMap(t => t.info?.models ?? []).find(m => m.isDefault);
  const profileOf = (cli, node) => {
    if (node && node !== 'local') {
      const n = (state.fleet?.nodes ?? []).find(x => x.id === node || x.name === node || x.status?.pc === node);
      if (n?.config?.modelProfiles?.[cli]) return n.config.modelProfiles[cli];
    }
    return state.localConfig?.modelProfiles?.[cli] ?? null;
  };
  const nameForId = (cli, node, id) => (id ? (modelsOf(cli, node).find(m => m.id === id)?.name || id) : '');
  const modelText = m => [m.name || m.id, m.rate ? `积分 ${m.rate}` : ''].filter(Boolean).join(' · ');

  function modelOptions(cli, node, value, inherit, fallbackModel = '') {
    const list = modelsOf(cli, node);
    const def = defaultOf(cli, node);
    const known = !value || list.some(m => m.id === value);
    const resolvedName = fallbackModel
      ? nameForId(cli, node, fallbackModel)
      : (inherit !== '默认模型' && profileOf(cli, node)?.defaultModel)
        ? nameForId(cli, node, profileOf(cli, node).defaultModel)
        : (def?.name || '');
    const hint = inherit !== '不换' && resolvedName ? `（${esc(resolvedName)}）` : '';
    return `<option value="">${esc(inherit)}${hint}</option>` +
      list.map(m => `<option value="${esc(m.id)}" ${m.id === value ? 'selected' : ''}>${esc(modelText(m))}</option>`).join('') +
      `<option value="${OWN}" ${known ? '' : 'selected'}>自己填模型名...</option>`;
  }

  // Tools and models differ in what they take; one that cannot be told how hard to think gets no box at all.
  function effortOptions(cli, node, model, value, fallbackEffort = '') {
    const tools = toolsOf(cli, node);
    if (!tools.some(t => t.efforts?.length) || (!model && tools.some(t => t.effortNeedsModel))) return '';
    const m = model ? modelsOf(cli, node).find(x => x.id === model) : defaultOf(cli, node);
    const levels = m?.efforts?.length ? m.efforts : tools.find(t => t.efforts?.length).efforts;
    const effDefault = fallbackEffort || (!model && profileOf(cli, node)?.effort) || m?.effort || '';
    return `<option value="">思考强度：默认${effDefault ? `（${esc(EFFORTS[effDefault] ?? effDefault)}）` : ''}</option>` +
      levels.map(e => `<option value="${esc(e)}" ${e === value ? 'selected' : ''}>思考强度：${esc(EFFORTS[e] ?? e)}</option>`).join('');
  }

  function html({ cli, node = null, model = '', effort = '', inherit = '默认模型', withEffort = true, fallbackModel = '', fallbackEffort = '' }) {
    const known = !model || modelsOf(cli, node).some(m => m.id === model);
    const efforts = withEffort ? effortOptions(cli, node, model, effort, fallbackEffort) : '';
    return `<span class="model-pick" data-cli="${esc(cli)}" data-node="${esc(node ?? '')}" data-inherit="${esc(inherit)}" data-fb-model="${esc(fallbackModel)}" data-fb-effort="${esc(fallbackEffort)}" ${withEffort ? '' : 'data-no-effort'}>` +
      `<select class="mp-model" aria-label="模型">${modelOptions(cli, node, model, inherit, fallbackModel)}</select>` +
      `<input class="mp-own" aria-label="模型名" placeholder="模型名" value="${known ? '' : esc(model)}" ${known ? 'hidden' : ''} />` +
      `<select class="mp-effort" aria-label="思考强度" ${efforts ? '' : 'hidden'}>${efforts}</select></span>`;
  }

  function read(root) {
    const el = root?.matches?.('.model-pick') ? root : root?.querySelector('.model-pick');
    if (!el) return { model: '', effort: '' };
    const picked = el.querySelector('.mp-model').value;
    const eff = el.querySelector('.mp-effort');
    return { model: picked === OWN ? el.querySelector('.mp-own').value.trim() : picked, effort: eff.hidden ? '' : eff.value };
  }

  document.addEventListener('change', e => {
    const el = e.target.closest?.('.model-pick');
    if (!el || e.target.classList.contains('mp-effort')) return;
    const own = el.querySelector('.mp-own');
    own.hidden = el.querySelector('.mp-model').value !== OWN;
    if (!own.hidden && e.target.classList.contains('mp-model')) own.focus();
    if (el.hasAttribute('data-no-effort')) return;
    const eff = el.querySelector('.mp-effort');
    const now = read(el);
    eff.innerHTML = effortOptions(el.dataset.cli, el.dataset.node || null, now.model, now.effort, el.dataset.fbEffort || '');
    eff.hidden = !eff.innerHTML;
  });

  // What the tool said about itself, for its own window.
  function infoHtml(c, button) {
    if (!c.canReadInfo) return '';
    const i = c.info;
    const models = (i?.models ?? []).filter(m => m.id !== 'auto');
    const rows = models.map(m => `<tr><td>${esc(m.name)}${m.isDefault ? ' <span class="pill">默认</span>' : ''}</td>` +
      `<td>${esc([m.rate ? `积分 ${m.rate}` : '', m.efforts?.length ? `思考 ${m.efforts.map(e => EFFORTS[e] ?? e).join('/')}` : '', m.images ? '能看图' : '', m.context ? `一次能读 ${Math.round(m.context / 1000)}K` : ''].filter(Boolean).join(' · '))}</td></tr>`).join('');
    return `<section class="acct-sec"><div class="acct-sec-head"><b>能用的模型</b><span>${button}</span></div>` +
      (models.length ? `<details><summary>${models.length} 个（${fmtShortTime(i.readAt)} 读的）</summary><table class="model-table">${rows}</table></details>`
        : `<div class="hint">${esc(i?.error ?? '还没读过，点“重新读”')}</div>`) + '</section>';
  }

  return { html, read, infoHtml, modelsOf, defaultOf, effortName: e => EFFORTS[e] ?? e };
})();
