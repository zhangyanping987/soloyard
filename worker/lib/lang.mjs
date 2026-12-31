// Which language people read. `ui.locale` in worker.json decides; a config without it stays Chinese, as it always was.
// The dictionaries are the ones the web pages use, so a sentence is translated once for both.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { extensionFile } from './extensions.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'web');
const isZh = v => /^zh\b|^zh[-_]/i.test(String(v ?? ''));

export const langOf = config => (/^en\b/i.test(String(process.env.AGENT_FLEET_LANG || config?.ui?.locale || '')) ? 'en' : 'zh');

// Only used when a new config is written.
export function systemLocale(env = process.env, intl = Intl.DateTimeFormat().resolvedOptions().locale) {
  const set = env.AGENT_FLEET_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || intl;
  return isZh(set) ? 'zh-CN' : 'en-US';
}

const CJK = /[\u4e00-\u9fff]/;
let translate = null;
export function toEnglish(text) {
  if (!translate) {
    const window = {};
    const ctx = vm.createContext({ window });
    const files = ['i18n-en.js', 'i18n-en-text.js', null, 'i18n.js'].map(f => (f ? path.join(WEB, f) : extensionFile('signin', 'i18n-en.js')));
    for (const f of files) if (f) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
    translate = window.FleetI18n.translateText;
  }
  return String(text).split('\n').map(line => (CJK.test(line) ? lineToEnglish(line) : line)).join('\n');
}

// Lists print a mark in front and several facts in a row; each of them is a text of its own.
function lineToEnglish(line) {
  const whole = translate(line);
  if (!CJK.test(whole)) return whole;
  const [, mark, rest] = /^([\s✓○●✗×!•*-]*)([^]*)$/.exec(line);
  return mark + translate(rest).split(' · ').map(part => {
    const done = translate(part);
    return CJK.test(done) ? done.split(/(^\[|\] | → |: | \()/).map(p => translate(p)).join('') : done;
  }).join(' · ');
}

export function speakEnglish(target = console) {
  for (const k of ['log', 'info', 'warn', 'error']) {
    const say = target[k].bind(target);
    target[k] = (...parts) => say(...parts.map(p => (typeof p === 'string' ? toEnglish(p) : p)));
  }
}

// The instructions stay Chinese; what the AI writes for people follows the setting.
export const inTheirLanguage = (prompt, config) => (langOf(config) === 'en'
  ? `${prompt}\n\n## Language\nThe person reads English. Write everything meant for people in English: summaries, reports, questions, reasons and notes. Keep file names, JSON keys, fixed values and the marker「结果：」exactly as they are; after the marker, write in English.`
  : prompt);
