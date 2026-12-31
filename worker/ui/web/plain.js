// Turns the ids and records the computers write into words anyone can read.
window.FleetPlain = (() => {
  const ROLE_WORDS = {
    lead: '项目负责人', gm: '总经理', dev: '开发工程师', frontend: '前端', art: '美术', researcher: '研究员', qa: '测试', test: '测试', ops: '运维',
  };
  const ROLE_WORDS_EN = {
    lead: 'Project Lead', gm: 'General Manager', dev: 'Developer', frontend: 'Frontend', art: 'Art', researcher: 'Researcher', qa: 'QA', test: 'QA', ops: 'Ops',
  };
  const isEnMode = () => typeof window !== 'undefined' && window.FleetI18n?.getLang?.() === 'en';

  // The project's own name for a role wins; otherwise the common ids are translated and anything else stays as it is.
  function roleName(id, roles = []) {
    const raw = String(id ?? '').trim();
    const own = roles.find(r => r.id === raw)?.aliases?.[0];
    if (own) return own;
    const m = /^([a-z]+)(?:-(\d+))?$/i.exec(raw);
    if (isEnMode()) {
      const en = m && ROLE_WORDS_EN[m[1].toLowerCase()];
      return en ? `${en}${m[2] ? ` ${m[2]}` : ''}` : raw;
    }
    const word = m && ROLE_WORDS[m[1].toLowerCase()];
    return word ? `${word}${m[2] ?? ''}` : raw;
  }

  // `dev-1@pc-a（codex）` is how plan.md records who did it.
  function splitWho(who) {
    const m = /^([^@（(]+)(?:@([^（(]+))?(?:[（(](.+)[）)])?$/.exec(String(who ?? '').trim());
    return m ? { role: m[1].trim(), pc: m[2]?.trim() ?? '', cli: m[3]?.trim() ?? '' } : { role: String(who ?? '').trim(), pc: '', cli: '' };
  }

  function whoText(who, { roles = [], cliName = null } = {}) {
    const w = splitWho(who);
    return [roleName(w.role, roles), w.pc, cliName && w.cli ? cliName(w.cli) : ''].filter(Boolean).join(' · ');
  }

  function shortTime(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (d.toDateString() === now.toDateString()) return isEnMode() ? `Today ${hm}` : `今天 ${hm}`;
    return `${d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  const STAMP = /(\d{4}-\d\d-\d\d) (\d\d:\d\d) ([+-]\d\d)(\d\d)/g;

  // The task's record, one step per line.
  function noteLines(note, { roles = [], cliName = x => x, hideQuestion = false, now = new Date() } = {}) {
    return String(note ?? '').split('；').map(l => l.trim())
      // Who does it and what it waits for are shown beside the title.
      .filter(l => l && !/^(?:占[:：]|由 \S+ 做$|等 [\d、,#\s]+(?:验收)?$)/.test(l) && !(hideQuestion && /^提问 \d{4}-/.test(l)))
      .map(l => l
        .replace(/(?:负责人|总经理) AI (?=[A-Za-z][\w-]*@)/g, '')
        .replace(STAMP, (_, d, t, h, m) => shortTime(`${d}T${t}:00${h}:${m}`, now))
        .replace(/([A-Za-z][\w-]*)@([\w.-]+)(?:（([^（）]+)）)?/g, (all, role, pc, cli) => {
          const name = roleName(role, roles);
          return name === role && !roles.some(r => r.id === role) ? all : [name, pc, cli ? cliName(cli) : ''].filter(Boolean).join(' · ');
        }));
  }

  // Why the managers handed it to the person, in their own words.
  function askReason(note) {
    const line = String(note ?? '').split('；').map(l => l.trim()).filter(l => /^要用户定 \d{4}-/.test(l)).pop();
    return line ? line.replace(/^要用户定 \S+ \S+(?: [+-]\d{4})?(?:（[^（）]*）)?[:：]?/, '').trim() : '';
  }

  // Those who split and check work instead of doing it. Same rule as isLeadRole and isGmRole on the server.
  const isManagerRole = r => ['lead', 'gm'].includes(r?.id) || (r?.aliases ?? []).some(a => /负责人|主控|总经理/.test(a));

  // What only the person can move on: '' when an AI or a computer still has it.
  function needsYou(t, hasReviewer) {
    if (t.reviewingBy || t.reviewStage === 'batch_wait') return '';
    const mine = t.reviewStage === 'user' || !hasReviewer;
    if (t.question) return mine ? 'answer' : '';
    if (t.status === 'review') return mine ? (t.reviewStage === 'user' ? 'decide' : 'accept') : '';
    return t.status === 'blocked' ? 'stuck' : '';
  }

  const STATUS_ORDER = ['blocked', 'review', 'running', 'todo', 'done', 'cancelled'];
  // Whether a task that names `who` can be taken by one of these roles. Same rule as matchesRole in markdown-plan.mjs.
  function hasRole(who, roles = []) {
    const names = roles.flatMap(r => [r.id, ...(r.aliases ?? [])]).map(n => String(n).trim().toLowerCase()).filter(Boolean);
    const text = String(who ?? '').toLowerCase();
    return names.some(n => {
      for (let i = text.indexOf(n); i >= 0; i = text.indexOf(n, i + 1)) {
        if (!/\d$/.test(n) || !/\d/.test(text[i + n.length] ?? '')) return true;
      }
      return false;
    });
  }

  function sortTasks(tasks, { key, dir } = {}, text = {}) {
    if (!key) return tasks;
    const val = t => (key === 'id' ? Number(t.id) : key === 'status' ? STATUS_ORDER.indexOf(t.status) : String(text[key]?.(t) ?? t[key] ?? ''));
    return [...tasks].sort((a, b) => {
      const [x, y] = [val(a), val(b)];
      return (typeof x === 'number' ? x - y : x.localeCompare(y, isEnMode() ? 'en' : 'zh-CN')) * (dir === 'desc' ? -1 : 1);
    });
  }

  return { roleName, whoText, noteLines, askReason, needsYou, hasRole, isManagerRole, sortTasks, shortTime };
})();
