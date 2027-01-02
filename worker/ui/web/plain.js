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
      .filter(l => l && !/^(?:\[review:[a-z+]+\]$|\[options:[^\]]+\]$|节点[:：]|占[:：]|由 \S+ 做$|等 [\d、,#\s]+(?:验收)?$)/.test(l) && !(hideQuestion && /^提问 \d{4}-/.test(l)))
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
  function needsYou(t, hasReviewer, reason = null) {
    if (t.status === 'todo' && t.held) return 'held';
    // Waiting that will never end by itself.
    if (t.status === 'todo' && reason?.fix) return reason.fix !== 'unwait' ? 'nobody' : reason.loop ? 'loop' : 'deadwait';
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

  // The last remark of one kind, in its writer's words: `负责人拿不准 <time>（who）：…`, `…，阻塞：…`.
  function lastRemark(note, mark) {
    const text = String(note ?? '');
    const all = [...text.matchAll(new RegExp(`${mark}[^；：]*：`, 'g'))];
    const m = all[all.length - 1];
    if (!m) return '';
    return text.slice(m.index + m[0].length).split(/；(?=(?:执行|开始|完成|打回|回答|提问|自动续做|不做了|放回|换人|派出|验收通过|曾通过验收|要用户定|负责人拿不准|待复核)[：\s])/)[0].trim();
  }

  const NEED_WORDS = { 'ram:high': '大内存', gpu: '显卡', comfyui: 'ComfyUI', unity: 'Unity', lfs: '大文件支持' };

  // Why something handed out is not moving by itself; null while it is simply being worked on.
  function whyRunning(t, { nodes, merging }) {
    if (t.claim?.status === 'quota_wait') {
      const qw = t.quotaWait ?? {};
      const next = qw.nextCheckAt ? clock(Date.parse(qw.nextCheckAt)) : '';
      const text = `等额度恢复：${qw.reasonText || '到时间自动接着做'}`;
      return { tone: 'warn', text: next ? `${text}；${next} 再试` : text };
    }
    if (t.phase === 'unsent') return { tone: 'warn', text: '做完了，等网络好了交上去' };
    const named = pc => nodes.find(n => n.pc === pc);
    if (t.phase === 'merging') {
      if (merging?.by !== 'computer') return { tone: '', text: merging ? '做完了，等 GitHub 测试合并' : '做完了，等测试合并' };
      const pc = merging.computer;
      if (!pc) return { tone: '', text: '做完了，等测试合并' };
      const n = named(pc);
      if (n && !n.online) return { tone: 'warn', text: `做完了，等 ${pc} 合并，但它连不上` };
      if (n?.paused) return { tone: 'warn', text: `做完了，等 ${pc} 合并，但它暂停了` };
      return { tone: '', text: `做完了，等 ${pc} 测试合并` };
    }
    const owner = t.claim?.pc && named(t.claim.pc);
    return owner && !owner.online ? { tone: 'warn', text: `${t.claim.pc} 连不上了，等它回来接着做` } : null;
  }

  const lacking = (t, n) => (t.needs ?? []).filter(x => n.capabilities && !n.capabilities.includes(x));
  // Only said when every computer has been heard from: one not read yet may well have the role.
  const allHeard = nodes => nodes.length > 0 && nodes.every(n => !n.pending && (n.online !== false || n.roles?.length));

  // Why no role anywhere would ever pick the task up; '' when one would.
  function noTaker(t, { nodes, roles }) {
    const wanted = String(t.targetPc ?? '').toLowerCase();
    const places = nodes.filter(n => !wanted || String(n.pc).toLowerCase() === wanted);
    if (wanted && nodes.length && !places.length) return `只能在 ${t.targetPc} 上做，但没有接这台电脑`;
    const able = places.flatMap(n => (n.roles ?? []).filter(r => (t.assignee ? hasRole(t.assignee, [r]) : !r.onlyNamed)));
    if (!nodes.length || able.length) return '';
    return t.assignee ? `没有人能接：${wanted ? `${t.targetPc} 上` : ''}没有“${roleName(t.assignee, roles)}”这个岗位` : '没有人能接：各岗位都只做点名给它的任务，要指定由谁做';
  }

  // Who could really take the task now.
  function takers(t, { nodes = [], cliName = x => x } = {}) {
    return nodes.filter(n => n.online !== false && !n.paused && !lacking(t, n).length)
      .flatMap(n => (n.roles ?? []).filter(r => !cliTrouble(n, r, cliName)).map(r => ({ role: r.id, pc: n.pc, cli: r.cli })));
  }

  // Why a task is where it is, in one line. `tasks`: those of the same project. `nodes`: the computers, each with
  // { pc, online, paused, roles, runs, capabilities, slots, alerts }. `merging`: who tests and merges the project.
  function why(t, { tasks = [], nodes = [], roles = [], cliName = x => x, reviewer = false, sequential = false, merging = null } = {}) {
    if (t.status === 'running') return whyRunning(t, { nodes, merging });
    if (t.question) {
      const who = t.reviewingBy ? 'AI 正在回答' : t.reviewStage === 'user' || !reviewer ? '等你回答' : t.reviewStage === 'gm' ? '等总经理回答' : '等负责人回答';
      return { tone: t.reviewingBy || who !== '等你回答' ? '' : 'warn', text: `${who}：${t.question.text}` };
    }
    if (t.status === 'blocked') {
      const last = lastRemark(t.note, '阻塞') || noteLines(t.note, { roles, cliName }).pop() || '';
      const fix = allHeard(nodes) && noTaker(t, { nodes, roles }) ? { fix: 'reassign' } : {};
      return { tone: 'bad', text: last ? `卡住原因：${last}` : '卡住了，没写原因，点开让主控 AI 查', ...fix };
    }
    if (t.status === 'review') {
      if (t.reviewingBy) return { tone: '', text: 'AI 正在验收' };
      if (t.reviewStage === 'batch_wait') return { tone: '', text: '等这一批都做完，再一起验收' };
      if (t.reviewStage === 'user') {
        const ask = askReason(t.note);
        return { tone: 'warn', text: ask ? `要你定：${ask}` : t.reviewMode === 'manual' ? '等你验收：派的时候说好由你看' : '等你验收' };
      }
      if (!reviewer) return { tone: 'warn', text: '等你验收：这个项目没有设负责人岗位' };
      const unsure = lastRemark(t.note, '负责人拿不准');
      const gm = t.reviewStage === 'gm';
      const judge = judgeTrouble(gm, nodes, cliName);
      const text = gm ? (unsure ? `等总经理验收，负责人拿不准：${unsure}` : '等总经理验收') : '等负责人验收';
      return { tone: judge ? 'warn' : '', text: judge ? `${text}（${judge}）` : text };
    }
    if (t.status !== 'todo') return null;
    if (t.held) return { tone: 'bad', text: `${t.held.pc} 上，它的工作文件夹被 ${t.held.programs.join('、')} 占着，关掉才能开工` };

    const waits = (t.waits ?? []).map(id => ({ id, dep: tasks.find(x => x.id === id), accept: t.waitsAccepted?.includes(id) }))
      .filter(w => w.dep && !(w.accept ? ['done'] : ['done', 'review']).includes(w.dep.status));
    const dead = waits.find(w => w.dep.status === 'cancelled');
    if (dead) return { tone: 'bad', text: `在等 #${dead.id}，但它已经放弃，会一直等下去`, fix: 'unwait', waitFor: dead.id };
    if (t.waitLoop) {
      const [first, ...rest] = t.waitLoop;
      if (!rest.length) return { tone: 'bad', text: `#${first} 写着等它自己，永远开不了工`, fix: 'unwait', waitFor: first, loop: true };
      const chain = [...rest, first].map((id, i) => (i ? `#${t.waitLoop[i]} 又等 #${id}` : `#${first} 等 #${id}`)).join('，');
      // One ring is listed once: the lowest number goes first.
      return { tone: 'bad', text: `互相在等：${chain}，谁都开不了工`, ...(t.id === first ? { fix: 'unwait', waitFor: rest[0], loop: true } : {}) };
    }
    const ringed = waits.find(w => w.dep.waitLoop);
    if (ringed) {
      const other = ringed.dep.waitLoop.filter(id => id !== ringed.id);
      return { tone: 'bad', text: other.length ? `等 #${ringed.id}，它和 ${other.map(id => `#${id}`).join('、')} 互相在等` : `等 #${ringed.id}，它写着等自己` };
    }
    const stuck = waits.find(w => w.dep.status === 'blocked');
    if (stuck) return { tone: 'warn', text: `等 #${stuck.id}，它卡住了` };
    if (waits.length) {
      const list = f => waits.filter(w => Boolean(w.accept) === f).map(w => `#${w.id}`).join('、');
      return { tone: '', text: [list(false) && `等 ${list(false)} 做完`, list(true) && `等 ${list(true)} 验收通过`].filter(Boolean).join('，') };
    }
    if (t.inPerson) return { tone: 'warn', text: '写着要你在场才做。现在就要做：点开选“换一个 AI 马上接手”' };

    const wanted = String(t.targetPc ?? '').toLowerCase();
    const places = nodes.filter(n => !wanted || String(n.pc).toLowerCase() === wanted);
    const able = places.flatMap(n => (n.roles ?? []).filter(r => (t.assignee ? hasRole(t.assignee, [r]) : !r.onlyNamed)).map(r => ({ n, r })));
    const nobody = noTaker(t, { nodes, roles });
    if (nobody) return { tone: 'bad', text: nobody, ...(allHeard(nodes) ? { fix: 'reassign' } : {}) };
    const unread = places.flatMap(n => n.alerts ?? []).find(a => a.repo === t.repo && ['project_not_ready', 'plan_unreadable'].includes(a.code));
    if (unread) return { tone: 'bad', text: unread.conclusion };
    if (t.parallelWait) return { tone: '', text: t.parallelWait };
    const ahead = sequential || !t.workPaths?.length
      ? tasks.filter(x => x.id !== t.id && x.status === 'running' && !x.isStaleRunning && !(x.parallelGroup && x.parallelGroup === t.parallelGroup)) : [];
    if (ahead.length) return { tone: '', text: `排队，等 ${ahead.map(x => `#${x.id}`).join('、')} 做完` };

    const trouble = able.map(({ n, r }) => roleTrouble(t, n, r, roles, cliName));
    if (trouble.length && trouble.every(Boolean)) {
      const fix = allHeard(nodes) && able.every(({ n }) => lacking(t, n).length) && takers(t, { nodes, cliName }).length ? { fix: 'reassign' } : {};
      return { tone: trouble.some(x => !x.bad) ? '' : 'warn', text: [...new Set(trouble.sort((a, b) => Number(a.bad) - Number(b.bad)).map(x => x.text))].slice(0, 2).join('；'), ...fix };
    }
    const back = timeline(t).events.filter(e => ['redo', 'answer', 'again'].includes(e.kind)).at(-1);
    if (back?.kind === 'again' && back.text) return { tone: '', text: `系统让它接着改：${back.text}` };
    return { tone: '', text: '轮到它了，一般几分钟内开始。一直不动就点开看' };
  }

  function cliTrouble(n, r, cliName) {
    if (r.fallbackClis?.length) return '';
    const cold = (n.alerts ?? []).find(a => a.code === 'cli_cooldown' && a.cli === r.cli);
    if (cold) return cold.conclusion;
    const c = n.clis?.find(x => x.name === r.cli);
    if (c?.disabled) return `${n.pc} 的 ${cliName(r.cli)} 被关掉了`;
    return c && c.installed === false ? `${n.pc} 上没装 ${cliName(r.cli)}` : '';
  }

  // Why this role on this computer cannot start the task now; null when it can.
  function roleTrouble(t, n, r, roles, cliName) {
    if (!n.online) return { bad: true, text: `连不上 ${n.pc}，等它开机联网` };
    if (n.paused) return { bad: true, text: `${n.pc} 已暂停接任务` };
    const lack = lacking(t, n);
    if (lack.length) return { bad: true, text: `${n.pc} 缺 ${lack.map(x => NEED_WORDS[x] ?? x).join('、')}` };
    const cli = cliTrouble(n, r, cliName);
    if (cli) return { bad: true, text: cli };
    const busy = (n.runs ?? []).find(x => x.repo === t.repo && x.role === r.id);
    if (busy) return { bad: false, text: `${roleName(r.id, roles)} 正在做 #${busy.task}，做完就轮到` };
    if (n.slots?.total && (n.runs ?? []).length >= n.slots.total) return { bad: false, text: `${n.pc} 正忙，同时只能做 ${n.slots.total} 个任务` };
    return null;
  }

  function judgeTrouble(gm, nodes, cliName) {
    const seats = nodes.flatMap(n => (n.roles ?? []).filter(r => (gm ? r.id === 'gm' || r.aliases?.some(a => /总经理/.test(a)) : isManagerRole(r) && r.id !== 'gm')).map(r => ({ n, r })));
    const why1 = seats.map(({ n, r }) => (!n.online ? `连不上 ${n.pc}` : n.paused ? `${n.pc} 已暂停接任务` : cliTrouble(n, r, cliName)));
    return why1.length && why1.every(Boolean) ? why1[0] : '';
  }

  // Today only the time of day, before that the date as well.
  function clock(ms, now = Date.now()) {
    return Number.isFinite(ms) ? shortTime(new Date(ms).toISOString(), new Date(now)).replace(/^(?:今天|Today) /, '') : '';
  }

  // "1 小时 5 分" as written in the record, in milliseconds.
  function spanOf(text) {
    const part = re => Number(re.exec(text ?? '')?.[1] ?? 0);
    return part(/(\d+) ?小时/) * 3_600_000 + part(/(\d+) ?分/) * 60_000 + part(/(\d+) ?秒/) * 1000 || null;
  }

  // How long, in the words the record uses. The clocks of two computers never quite agree.
  function spanText(ms) {
    if (!(ms > 0)) return '';
    if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
    const min = Math.round(ms / 60_000);
    if (min < 60) return `${min} 分钟`;
    const h = Math.floor(min / 60);
    if (h >= 48) return `${Math.floor(h / 24)} 天`;
    return min % 60 ? `${h} 小时 ${min % 60} 分` : `${h} 小时`;
  }

  // Where the record says something happened. Each starts its own clause, so a time quoted inside a sentence is left alone.
  const STEP = /(^|；)\s*(?:(派出|开始|打回|回答|提问|自动续做|不做了|放回|换人|验收通过|曾通过验收|曾?负责人拿不准|曾?要用户定|曾?提问)|(?:执行：([^；，,]*)[，,]\s*)?(完成))\s+(\d{4}-\d\d-\d\d) (\d\d:\d\d)(?: ?([+-]\d\d):?(\d\d))?/g;
  const KINDS = { 派出: 'sent', 开始: 'start', 打回: 'redo', 回答: 'answer', 提问: 'ask', 自动续做: 'again', 不做了: 'dropped', 放回: 'restored', 换人: 'reassigned', 验收通过: 'accept', 曾通过验收: 'accept', 负责人拿不准: 'passUp', 要用户定: 'askUser', 完成: 'done' };

  // The record of a task as a list of steps. `rest` is what was asked for, without the steps.
  function timeline(t) {
    const note = String(t?.note ?? '');
    const marks = [...note.matchAll(STEP)];
    const events = [];
    let sentAt = null;
    marks.forEach((m, i) => {
      const [all, , word, doer, finished, day, hm, zh, zm] = m;
      const at = Date.parse(`${day}T${hm}:00${zh ? `${zh}:${zm}` : '+08:00'}`);
      let text = note.slice(m.index + all.length, marks[i + 1]?.index ?? note.length);
      const paren = /^\s*（([^（）]*(?:（[^（）]*）)?[^（）]*)）/.exec(text);
      if (paren) text = text.slice(paren[0].length);
      text = text.replace(/^\s*[：:，,；]\s*/, '').replace(/[；\s]+$/, '');
      let kind = finished ? 'done' : KINDS[word.replace(/^曾(?=负责人|要用户|提问)/, '')];
      if (kind === 'sent') {
        sentAt ??= at;
        if (text) events.push({ kind: 'more', at: null, who: '', text });
        return;
      }
      const step = { kind, at, who: finished ? (doer ?? '').trim() : (paren?.[1] ?? '').replace(/^(?:负责人|总经理) AI /, ''), text };
      if (kind === 'done') {
        const used = /^用时 ([^）]*)$/.exec(paren?.[1] ?? '')?.[1];
        step.who = (doer ?? '').trim();
        step.durMs = spanOf(used);
        if (/^阻塞：/.test(text)) Object.assign(step, { kind: 'blocked', text: text.slice(3) });
        // Only the newer records keep the length of a round, so the start is worked out from it. Times are kept to the
        // minute, so that must not put it before the step it follows.
        if (step.durMs && events.at(-1)?.kind !== 'start') events.push({ kind: 'start', at: Math.max(at - step.durMs, events.at(-1)?.at ?? 0), who: step.who, text: '' });
        else if (!step.durMs && events.at(-1)?.kind === 'start') step.durMs = Math.max(0, at - events.at(-1).at) || null;
      }
      events.push(step);
    });
    const dispatched = Date.parse(t?.dispatchedAt ?? '');
    sentAt ??= Number.isFinite(dispatched) ? dispatched : null;
    if (sentAt !== null) events.unshift({ kind: 'sent', at: sentAt, who: '', text: '' });
    const running = t?.status === 'running' ? Date.parse(t.startedAt ?? '') : NaN;
    if (Number.isFinite(running) && !t.phase) events.push({ kind: 'start', at: running, who: t.doer ?? '', text: '' });
    return {
      sentAt,
      events: events.filter(e => e.kind !== 'more'),
      rest: note.slice(0, marks[0]?.index ?? note.length).replace(/[；\s]+$/, ''),
      totalMs: events.reduce((sum, e) => sum + (e.durMs ?? 0), 0),
    };
  }

  // The one line of times a card shows: { at, word } and either how long it has been (`since`, `verb`) or how long it took (`used`).
  // Why nobody will start a project's waiting tasks: every computer with a role in it is away or paused.
  function nobodyFree(holders) {
    if (!holders.length || !holders.every(h => h.away || h.paused)) return '';
    return `待做的任务没人接：${holders.map(h => `${h.name} ${h.away ? '连不上' : '已暂停'}`).join('、')}`;
  }

  function timeLine(t) {
    const { events, sentAt } = timeline(t);
    const last = (...kinds) => events.filter(e => kinds.includes(e.kind)).at(-1);
    if (t.status === 'todo') {
      const back = last('redo', 'answer', 'again', 'restored', 'reassigned');
      const at = back && back.at >= (sentAt ?? 0) ? back.at : sentAt;
      return at === null || at === undefined ? null : { at, word: back && at === back.at ? { redo: '打回', answer: '回答', again: '退回', restored: '放回', reassigned: '换人' }[back.kind] : '派出', since: at, verb: '等了' };
    }
    if (t.status === 'running') {
      const at = Date.parse(t.startedAt ?? '');
      if (!Number.isFinite(at)) return null;
      // Waiting for quota or for the merge is not work.
      const working = !t.phase && t.claim?.status !== 'quota_wait';
      return { at, word: '开始', ...(working ? { since: at, verb: '已做' } : {}) };
    }
    const dropped = t.status === 'cancelled' && last('dropped');
    if (dropped) return { at: dropped.at, word: '放弃' };
    const end = last('done', 'blocked');
    return end ? { at: end.at, word: t.status === 'done' ? '做完' : '交回', used: end.durMs } : null;
  }

  // When the task last moved, for sorting.
  const timeOf = t => timeLine(t)?.at ?? 0;

  // Newest first, by the last time written in the record; without one, by number.
  function latestFirst(tasks) {
    const at = t => Math.max(0, ...[...String(t.note ?? '').matchAll(STAMP)].map(([, d, hm, h, m]) => Date.parse(`${d}T${hm}:00${h}:${m}`) || 0));
    return tasks.map(t => ({ t, at: at(t) })).sort((a, b) => b.at - a.at || Number(b.t.id) - Number(a.t.id)).map(x => x.t);
  }

  return { roleName, whoText, noteLines, askReason, why, takers, clock, spanText, timeline, nobodyFree, timeLine, timeOf, latestFirst, needsYou, hasRole, isManagerRole, sortTasks, shortTime };
})();
