// What the AI said, read out of what its tool printed. It goes into the repository, so nothing the tool says about itself
// may come along, and nothing the AI said may be lost. There are two kinds of tools, told apart by how they are started:
//   json: every line is for programs; the answer is one of those values, and plain words around them are the tool's own.
//   text: the words are the report. JSON in it is data the report shows, unless it is clearly an event, a log line or run data.
// ACP tools need neither: there the AI's words come under a name of their own, and nothing else is let through.

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const kindOf = o => ['type', 'event', 'kind', 'method', 'role'].filter(k => typeof o[k] === 'string')
  .map(k => o[k].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z]+/g, '_'));

const LEVEL = '(?:info|debug|trace|log|notice|verbose)';
const ANY_LEVEL = `(?:${LEVEL.slice(3, -1)}|warn|warning|error|fatal)`;
// Progress, a tool's output or the user's own words are not the AI's answer.
const NOT_THE_ANSWER = /(^|_)(progress|status|thinking|thought|reasoning|tool|call|command|log|debug|error|warning|user|human|system|prompt|input|plan|step|developer)(_|$)/;
const AN_ANSWER = /(^|_)(text|message|assistant|response|result|answer|reply|final|output|completion|completed?|done|finish(ed)?|success|summary|ai|agent|model)$/;
const EVENT = /^(user|human|system|developer|assistant|tool|message|result|response|answer|final|text|error|progress|status|log|info|debug|delta|start|started|stop|end|done|init|ping|heartbeat|thinking|thought|reasoning|completed?|finished)$|^(thread|turn|item|session|conversation|message|content|response|tool|stream|agent|assistant|step|task|run|user|system|text|thinking|im|sse|cli)_|_(start|started|stop|end|done|delta|chunk|call|use|result|completed?|finished|progress|update|status|message|thought)$/;
const isLogEntry = o => typeof o.level === 'string' && new RegExp(`^${ANY_LEVEL}$`, 'i').test(o.level) && ['message', 'msg', 'text', 'eventName'].some(k => k in o);
const isAside = o => isLogEntry(o) || kindOf(o).some(k => NOT_THE_ANSWER.test(k));

// Run data: ids, tokens, cost, or what the AI was asked. Looked for a little way down as well.
const RUN_DATA = /^((session|conversation|thread|request|trace|turn|message|run)_?id|(total|input|output|prompt|completion|cached|reasoning)\w*tokens|total_cost\w*|messages)$/i;
function aboutTheRun(v, depth = 0) {
  if (Array.isArray(v)) return depth < 4 && v.slice(0, 50).some(x => aboutTheRun(x, depth + 1));
  if (!isObject(v)) return false;
  if (isLogEntry(v) || typeof v.prompt === 'string' || /^(user|human|system|developer)$/.test(v.role)) return true;
  return Object.keys(v).some(k => RUN_DATA.test(k)) || depth < 4 && Object.values(v).slice(0, 50).some(x => aboutTheRun(x, depth + 1));
}
const isEvent = o => aboutTheRun(o) || kindOf(o).some(k => EVENT.test(k));

// Does a value say anything that the tool does not say about itself? When in doubt it does: a report that is lost costs
// more than a line too many. Looked for all the way down, whatever the fields around it are called.
const LABEL_FIELD = /^(type|subtype|event|kind|method|role|id|uuid|index|level|time|timestamp|ts|is_error|model|parent_tool_use_id|stop_?(reason|sequence)|num_turns|duration\w*)$/i;
const ANSWER_FIELD = /^(response|result|text|content)$/i;
const WENT_WELL = /^(success|succeeded|ok|done|completed?|finished|true|0|200)?$/i;
const REPORTS = /(^|_)(result|response|answer|reply|report|final|summary)$/;
const ONLY_A_SIGN = /(^|_)(init|ping|heartbeat|start|started|created|delta|chunk)$/;
const isRunField = k => RUN_DATA.test(k) || /^(prompt|denied_actions|permission_denials)$/i.test(k);
function saysMore(o) {
  const kinds = kindOf(o).filter(k => EVENT.test(k));
  const tool = kinds.length > 0 || aboutTheRun(o);
  if (isLogEntry(o) || kinds.length && isAside(o) || kinds.some(k => ONLY_A_SIGN.test(k))) return false;
  if (typeof o.prompt === 'string' && (kinds.length || Object.keys(o).some(k => RUN_DATA.test(k)))) return false;
  const reports = kinds.every(k => REPORTS.test(k));
  const said = answerIn(o); // is handed in anyway
  const look = (v, key, depth) => {
    if (depth > 40) return true;
    if (Array.isArray(v)) return v.some(x => look(x, key, depth));
    if (isObject(v)) {
      if (depth && (kinds.length && isAside(v) || /^(user|human|system|developer)$/.test(v.role) && ('content' in v || 'text' in v) || Object.keys(v).some(k => /tokens$/i.test(k) && isRunField(k)))) return false;
      return Object.entries(v).some(([k, x]) => !isRunField(k) && look(x, k, depth + 1));
    }
    if (v === null || v === undefined || typeof v === 'string' && !v.trim()) return false;
    if (LABEL_FIELD.test(key)) return !tool && (depth > 1 || /^(level|index|time|duration|kind|role|method|event)$/i.test(key));
    if (key === 'status') return !WENT_WELL.test(String(v)) && reports;
    if (tool && ANSWER_FIELD.test(key)) return reports && !said.includes(String(v).trim());
    return reports || !/^(message|msg|error)$/i.test(key);
  };
  return look(o, '', 0);
}

const partsOf = v => (Array.isArray(v) ? v.filter(p => isObject(p) && !isAside(p) && typeof p.text === 'string').map(p => p.text).join('\n') : v);
function answerIn(o) {
  if (!isObject(o) || isAside(o)) return '';
  if (o.type === 'item.completed') return o.item?.type === 'agent_message' ? answerIn({ text: o.item.text }) : '';
  const message = isObject(o.message) && !isAside(o.message) ? partsOf(o.message.content) : '';
  const plain = kindOf(o).every(k => AN_ANSWER.test(k)) ? [o.text, partsOf(o.content), message] : [];
  return [o.response, o.result, o.result?.content, ...plain].find(v => typeof v === 'string' && v.trim())?.trim() ?? '';
}

// One piece of an answer that a tool prints bit by bit. Progress in between does not end it.
const A_PIECE = /(^|_)(text|message|content|assistant)(_[a-z]+)*_(delta|chunk)$/;
const IN_BETWEEN = /(^|_)(progress|status|thinking|thought|reasoning|log|debug|ping|heartbeat)(_|$)/;
function pieceIn(o) {
  if (!isObject(o) || isAside(o) || isObject(o.delta) && isAside(o.delta)) return '';
  if (o.delta !== true && !kindOf(o).some(k => A_PIECE.test(k))) return '';
  return [o.text, o.content, o.delta, o.delta?.text].find(v => typeof v === 'string') ?? '';
}

// The last answer: { at, said }. `said` is '' when the tool's closing report says that there is none.
function lastAnswer(rows, counts = () => true) {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const { o } = rows[at];
    if (!o || !counts(o)) continue;
    let said = '';
    for (let k = at; k >= 0; k -= 1) {
      const piece = pieceIn(rows[k].o);
      if (!piece && !(said && rows[k].o && kindOf(rows[k].o).some(x => IN_BETWEEN.test(x)))) break;
      said = piece + said;
    }
    said = said.trim() || answerIn(o);
    if (said || !isAside(o) && [o.response, o.result].some(v => typeof v === 'string')) return { at, said };
  }
  return { at: -1, said: '' };
}

const STAMP = String.raw`\[?\d{4}-\d\d-\d\d[T ][\d:.,]+(?:Z|[+-]\d\d:?\d\d)?\]?\s*`;
// Never a report. Warnings are not here: the AI may well start its answer with one.
const LOG_LINE = [
  /^\[cli-chat\]/,
  new RegExp(`^(?:${STAMP})?\\[${LEVEL}\\]`, 'i'),
  new RegExp(`^${STAMP}${LEVEL}\\b`, 'i'),
  /^\W*((the )?(process|command|program|cli|agent|session)\s+)?(exited|finished|completed|terminated|exit)(\s+with)?\s+(exit\s+)?(code|status)\s*[:=]?\s*-?\d+\W*$/i,
];
// Next to events these are the tool warming up; without any they may be all there is to say.
const WARMING_UP = /^((starting|warming up|loading|loaded|initiali[sz]ing|connecting|connected|booting|launching|reading|preparing)\b[^.!?。！？]{0,80}\W*|正在(启动|加载|连接|准备|初始化)[^.!?。！？]{0,30}\W*|(INFO|DEBUG|TRACE)\b.*)$/i;
// What stands in front of an event on its own line and is only a label.
const LABEL = new RegExp(`^(?:${STAMP})?[^\\p{L}\\p{N}]*(?:${ANY_LEVEL}\\b.{0,40}|[\\w.-]+(?:\\s+[\\w.-]+)?)?[^\\p{L}\\p{N}]*$`, 'iu');

// Where the JSON value that starts at `from` ends, or -1 when it does not.
function endOfValue(text, from) {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) { if (c === '\\') i += 1; else if (c === '"') quoted = false; } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth += 1;
    else if ((c === '}' || c === ']') && (depth -= 1) === 0) return i + 1;
  }
  return -1;
}

// The first line after each code block, by the place where the block starts. What is in there is an example, not an event.
function codeBlocks(out) {
  const blocks = new Map();
  let open = null;
  for (const m of out.matchAll(/^[ \t>]*(```+|~~~+).*$/gm)) {
    if (!open) open = { at: m.index, mark: m[1] };
    else if (m[0].trim().replace(/^[> \t]+/, '') === m[1] && m[1].startsWith(open.mark)) {
      blocks.set(open.at, m.index + m[0].length + 1);
      open = null;
    }
  }
  return blocks;
}

// Output as rows: { o, src } for a value printed for programs, on one line or many, { cut } for one that is not complete,
// { text } for words.
function rowsOf(out) {
  const rows = [];
  const blocks = codeBlocks(out);
  let tries = 200; // text full of brackets must not take for ever
  let sse = false; // the "data: {...}" way of printing events
  const addText = text => { if (!LOG_LINE.some(re => re.test(text.trim()))) rows.push({ text }); };
  for (let at = 0; at < out.length;) {
    if (blocks.has(at)) {
      rows.push({ text: out.slice(at, blocks.get(at)).replace(/\r?\n$/, '') });
      at = blocks.get(at);
      continue;
    }
    const eol = out.indexOf('\n', at) < 0 ? out.length : out.indexOf('\n', at);
    const raw = out.slice(at, eol);
    const open = raw.search(/\{\s*("|$)|\[\s*(\{|$)/);
    const before = open < 0 ? raw : raw.slice(0, open);
    const alone = /^\s*(data:\s*)?$/.test(before);
    if (open >= 0) {
      const from = at + open;
      let end = endOfValue(raw, open);
      if (end > 0) end += at; else if ((tries -= 1) >= 0) end = endOfValue(out, from);
      let all = [];
      if (end > 0) try { all = [JSON.parse(out.slice(from, end))].flat(); } catch { /* words after all */ }
      if (all.length && all.every(isObject) && (alone || all.some(isEvent))) {
        sse ||= before.includes('data:');
        if (!alone && !LABEL.test(before)) addText(before);
        rows.push(...all.map((o, i) => ({ o, src: i ? '' : out.slice(from, end) })));
        at = end + /^[ \t]*(\r?\n)?/.exec(out.slice(end, end + 200))[0].length;
        continue;
      }
      const head = out.slice(from, from + 200);
      if (end < 0 && (alone || LABEL.test(before) ? /^[[\s]*\{\s*"/ : /^[[\s]*\{\s*"(type|event|kind|method|role|level|session_id)"/).test(head)) {
        if (!LABEL.test(before)) addText(before);
        rows.push({ cut: true });
        if (!raw.slice(open).includes('"')) break; // spread over many lines: all the rest belongs to it
        at = eol + 1;
        continue;
      }
    }
    at = eol + 1;
    if (raw.trim()) addText(raw); else rows.push({ text: '' });
  }
  return sse ? rows.filter(r => !/^\s*(\[DONE\]|(data|event|id|retry):.*)$/.test(r.text ?? '')) : rows;
}

function shorten(text, max) {
  if (text.length <= max) return text;
  // Not from the middle of a line.
  const tail = text.slice(-max);
  const cut = tail.indexOf('\n');
  return (cut >= 0 && cut < max / 2 ? tail.slice(cut + 1) : tail).trim();
}

const join = list => list.map(r => r.text ?? r.src).join('\n').replace(/\n{3,}/g, '\n\n').trim();

// `json`: the tool was asked to print JSON. `onlyAnswer`: this is what the AI said and nothing else.
export function readReply(stdout, { json = false, onlyAnswer = false } = {}) {
  if (onlyAnswer) {
    const text = String(stdout ?? '').trim();
    return shorten(text, /^[[{]/.test(text) ? 1500 : 800); // it also tells what it is about to do; the report comes last
  }
  let rows = rowsOf(String(stdout ?? '').trim());
  // Asked for data only, the AI may answer with nothing but data. Its fields are its own, whatever they are called.
  const values = json ? [] : rows.filter(r => r.text !== '');
  if (values.length && values.every(r => r.o)) {
    if (values.every(r => !isEvent(r.o) || saysMore(r.o))) return values.some(r => saysMore(r.o)) ? shorten(join(rows), 1500) : '';
    const own = values.filter(r => !isEvent(r.o) && !kindOf(r.o).length && saysMore(r.o));
    if (own.length && !lastAnswer(values).said) return shorten(join(own), 1500);
  }
  const sure = rows.some(r => r.cut || r.o && isEvent(r.o));
  // Among events, anything else with a type is one too.
  const event = r => Boolean(r.cut || r.o && (json || sure && kindOf(r.o).length || isEvent(r.o) && (kindOf(r.o).length || !saysMore(r.o))));
  if (sure) rows = rows.filter(r => !WARMING_UP.test((r.text ?? '').trim()));
  const words = r => /[\p{L}\p{N}]/u.test(r.text ?? '');
  if (json || !rows.some(words)) {
    const solid = rows.filter(r => r.text !== '');
    const { at, said } = lastAnswer(solid);
    if (at >= 0 || !solid.some(words)) return shorten(said, 1500);
    // No answer among the values: words after the last of them, like an error, are all there is.
    const rest = rows.slice(rows.findLastIndex(event) + 1);
    return rest.some(words) ? shorten(join(rest), 800) : '';
  }
  // The words are the report. An answer among events stands where it was said; a bare {"result": ...} is only an example.
  const { at, said } = lastAnswer(rows, isEvent);
  // There may be a log in front of it, so less is kept.
  return shorten(join(rows.map((r, i) => (i === at && said ? { text: said } : r)).filter(r => !event(r))), 800);
}
