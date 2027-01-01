// Picking a ready-made team when a project is added, and giving each role one of the AI tools of that computer.
// Shared by the console and the setup wizard.
// Who tests and merges finished work. `now` is what the project has today: { by, computer }, or null for a new one.
window.FleetMerge = (() => {
  const HINTS = {
    computer: '免费，不用绑卡。这台电脑要开着：关了的话，做完的活先等着，开机后自动接着合并。',
    github: '电脑关了也能合并。公开的项目不花钱；私有项目每个月有免费额度，用完后先由这台电脑接着合并。',
  };
  const fill = (select, hint, now = null, pc = '', onGithub = true) => {
    const other = now?.by === 'computer' && now.computer !== pc ? now.computer : '';
    select.innerHTML = '';
    for (const [value, text] of [...(other ? [['', `现在由 ${other} 合并，不改`]] : []), ['computer', '这台电脑（免费，推荐）'], ...(onGithub ? [['github', 'GitHub（会用掉免费额度）']] : [])]) {
      select.append(new Option(text, value));
    }
    select.value = other ? '' : now?.by ?? 'computer';
    const show = () => { hint.textContent = HINTS[select.value] ?? ''; };
    select.onchange = show;
    show();
  };
  return { fill };
})();

window.FleetTeams = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Only a first suggestion: which tools tend to suit a kind of work.
  const SUITS = {
    lead: ['codex', 'copilot', 'gemini', 'agy', 'cursor'], gm: ['codex', 'copilot', 'gemini', 'agy', 'cursor'],
    dev: ['cursor', 'grok', 'codex', 'copilot', 'workbuddy', 'doubao', 'opencode'], frontend: ['cursor', 'grok', 'codex', 'workbuddy', 'doubao'],
    art: ['doubao', 'workbuddy', 'codex'], research: ['agy', 'gemini', 'doubao', 'workbuddy', 'codex'],
    writer: ['doubao', 'workbuddy', 'gemini', 'agy', 'codex'], qa: ['workbuddy', 'doubao', 'cursor', 'codex'],
  };
  const isLow = c => c.lastSmoke?.kind === 'quota_exceeded' || window.FleetQuota?.short(c.accountSummary)?.cls === 'bad';
  const canDraw = name => SUITS.art.includes(name);
  const kindOf = c => c.lastSmoke?.kind ?? '';
  const usable = clis => {
    const on = (clis ?? []).filter(c => c.installed && !c.disabled && c.protocol !== 'webhook');
    const good = on.filter(c => !['need_login', 'need_key'].includes(c.status) && !['need_login', 'chat_only'].includes(kindOf(c)));
    return good.length ? good : on;
  };

  // `roles` of a template are names of presets, or whole role settings when it is a person's own.
  function assign(template, { presets = [], clis = [], capabilities = [] } = {}) {
    const tools = usable(clis);
    const used = {};
    const count = {};
    const out = [];
    const checker = () => out.find(r => r.key === 'lead')?.cli;
    for (const item of template?.roles ?? []) {
      if (item && typeof item === 'object') {
        const own = tools.some(t => t.name === item.cli);
        const cli = own ? item.cli : tools[0]?.name ?? item.cli;
        out.push({ ...item, cli, ...(own ? {} : { model: '', effort: '' }), key: item.id });
        continue;
      }
      const p = presets.find(x => x.key === item);
      if (!p) continue;
      if (item === 'art' && tools.length && !tools.some(t => canDraw(t.name))) continue;
      const suits = SUITS[item] ?? [];
      // Work spread over the tools; the one who checks should not be the one who made it.
      const score = t => (used[t.name] ?? 0) * 3 + (suits.includes(t.name) ? suits.indexOf(t.name) : 8)
        + (['dev', 'frontend'].includes(item) && t.name === checker() ? 20 : 0) + (kindOf(t) === 'ready_code' ? 0 : 2)
        + (isLow(t) ? 30 : 0) + (item === 'art' && !canDraw(t.name) ? 100 : 0);
      const ranked = [...tools].sort((a, b) => score(a) - score(b));
      const cli = ranked[0]?.name ?? 'codex';
      used[cli] = (used[cli] ?? 0) + 1;
      count[item] = (count[item] ?? 0) + 1;
      const n = count[item];
      const renumber = s => (n > 1 ? (/\d+$/.test(s) ? s.replace(/\d+$/, n) : `${s}${n}`) : s);
      const spare = ranked.find(t => t.name !== cli && (item !== 'art' || canDraw(t.name)))?.name;
      const { custom, label, needs, heavy, ...rest } = p;
      const hasAll = (needs ?? []).every(x => capabilities.includes(x));
      out.push({
        ...rest, key: item, cli,
        id: /-\d+$/.test(p.id) ? p.id.replace(/\d+$/, n) : n > 1 ? `${p.id}-${n}` : p.id,
        aliases: (p.aliases ?? []).slice(0, n > 1 ? 1 : undefined).map(renumber),
        // Without a graphics card the tool draws with its own service.
        ...(hasAll ? { ...(needs ? { needs } : {}), ...(heavy ? { heavy } : {}) } : {}),
        ...(spare ? { fallbackClis: [spare] } : {}),
        // Coding work goes to whoever is free among the developers; the others wait to be asked.
        ...(['art', 'research', 'writer', 'qa'].includes(item) && template.roles.includes('dev') ? { onlyNamed: true } : {}),
      });
    }
    return out.map(({ key, ...r }) => r);
  }

  function cards(templates, selected, { blank = true } = {}) {
    return `<div class="team-cards" role="radiogroup" aria-label="选团队">${[...(templates ?? []), ...(blank ? [{ key: 'none', label: '自己配', about: '一个个加岗位' }] : [])].map(t =>
      `<button type="button" role="radio" aria-checked="${t.key === selected}" class="team-card ${t.key === selected ? 'on' : ''}" data-team="${esc(t.key)}"><b>${esc(t.label)}</b><span>${esc(t.about)}</span></button>`).join('')}</div>`;
  }

  return { assign, cards, usable, isLow };
})();
