// Lists the Chinese text a person can see that has no English yet. Used by the tests; run it to see what is missing:
//   node scripts/i18n-scan.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toEnglish } from '../worker/lib/lang.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[\u4e00-\u9fff]/;

// Every string in a script, with `{}` where a template has a value. Comments and regular expressions are skipped.
export function stringsIn(src) {
  const out = [];
  let i = 0;
  let line = 1;
  let last = ''; // last meaningful character, to tell a regular expression from a division
  const step = () => { if (src[i] === '\n') line += 1; return src[i++]; };
  const unescape = c => ({ n: '\n', t: '\t', r: '\r' }[c] ?? c);
  function template() {
    const start = line;
    let s = '';
    while (i < src.length) {
      const c = step();
      if (c === '`') break;
      if (c === '\\') { s += unescape(step()); continue; }
      if (c === '$' && src[i] === '{') { step(); s += '{}'; code('}'); continue; }
      s += c;
    }
    out.push({ text: s, line: start });
  }
  function code(end) {
    let depth = 0;
    while (i < src.length) {
      const c = step();
      if (end && c === end && depth === 0) { last = '}'; return; }
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      if (c === '/' && src[i] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
      if (c === '/' && src[i] === '*') { while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) step(); i += 2; continue; }
      if (c === '/' && (/[(,=:[!&|?{};+\n]/.test(last) || last === '' || /(?:return|typeof|case)\s*$/.test(src.slice(Math.max(0, i - 10), i - 1)))) {
        let set = false;
        while (i < src.length) { const r = step(); if (r === '\\') step(); else if (r === '[') set = true; else if (r === ']') set = false; else if (r === '/' && !set) break; }
        last = '/';
        continue;
      }
      if (c === '`') { template(); last = '`'; continue; }
      if (c === "'" || c === '"') {
        const start = line;
        let s = '';
        while (i < src.length) { const r = step(); if (r === c || r === '\n') break; s += r === '\\' ? unescape(step()) : r; }
        out.push({ text: s, line: start });
        last = c;
        continue;
      }
      if (!/\s/.test(c)) last = c;
    }
  }
  code(null);
  return out;
}

// What ends up as one piece of text on the page: text between tags, and the attributes a person sees.
export function visiblePieces(text) {
  if (!/<[a-z/!{]/i.test(text)) return /\b(?:title|placeholder|aria-label)="/.test(text) ? [...text.matchAll(/\b(?:title|placeholder|aria-label)="([^"]*)"/g)].map(m => m[1]) : [text];
  const out = [];
  for (const m of text.matchAll(/\b(?:title|placeholder|aria-label)="([^"]*)"/g)) out.push(m[1]);
  out.push(...text.replace(/<(script|style|code|pre)\b[^>]*>[^]*?<\/\1>/gi, '<x>').replace(/^[^<>]*>/, '').replace(/<[^<>]*>?/g, '\u0001').split('\u0001'));
  return out;
}

// Instructions for the AI and patterns for reading the task table: nobody reads them, so they stay as they are.
const FOR_AI = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'i18n-skip.json'), 'utf8'));

const walk = dir => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
  .flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

export function missingEnglish(files, { translate = toEnglish, skip = t => FOR_AI.some(p => t.startsWith(p)) } = {}) {
  const missing = new Map();
  for (const file of files) {
    for (const { text, line } of stringsIn(fs.readFileSync(file, 'utf8'))) {
      if (!CJK.test(text) || skip(text.trim(), file)) continue;
      const pieces = /[/\\]bin[/\\]/.test(file) ? text.split('\n') : visiblePieces(text);
      for (const piece of pieces) {
        const t = piece.replace(/\s+/g, ' ').trim();
        if (!CJK.test(t) || skip(t, file) || missing.has(t)) continue;
        if (CJK.test(translate(t.replaceAll('{}', '7')))) missing.set(t, `${path.relative(ROOT, file)}:${line}`);
      }
    }
  }
  return missing;
}

export const webFiles = () => [
  ...walk(path.join(ROOT, 'worker', 'ui', 'web')), ...walk(path.join(ROOT, 'extensions')),
].filter(f => f.endsWith('.js') && !/i18n(-en)?(-text)?\.js$/.test(f));

export const serverFiles = () => ['worker', 'extensions'].flatMap(d => walk(path.join(ROOT, d)))
  .filter(f => f.endsWith('.mjs') && !/[/\\](templates|test\.mjs|lang\.mjs)/.test(f));

export const cliFiles = () => walk(path.join(ROOT, 'bin'));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const which = process.argv[2] === 'server' ? serverFiles() : process.argv[2] === 'web' ? webFiles() : process.argv[2] === 'cli' ? cliFiles() : [...webFiles(), ...serverFiles(), ...cliFiles()];
  const missing = missingEnglish(which);
  for (const [text, at] of missing) console.log(`${at}\t${text}`);
  console.error(`${missing.size} without English`);
}
