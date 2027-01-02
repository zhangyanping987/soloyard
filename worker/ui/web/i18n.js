// Zero-dependency bilingual (zh-CN / en) UI engine for Soloyard Control UI & Guide.
// Reads dictionary from window.FleetI18nEn (loaded from /i18n-en.js).
// The server says which language to start with (ui.locale); a person's own choice on the page wins.
// switching to EN translates known UI chrome & anchored patterns losslessly via WeakMaps.
window.FleetI18n = (() => {
  const STORAGE_KEY = 'af_lang';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA']);
  const ATTRS = ['placeholder', 'title', 'aria-label'];
  const CJK_RE = /[\u4e00-\u9fff]/;

  const getDict = () => {
    const src = (typeof window !== 'undefined' && window.FleetI18nEn) || null;
    return {
      exact: (src && src.exact) || {},
      patterns: (src && src.patterns) || [],
    };
  };

  const origText = new WeakMap();
  const origAttrs = new WeakMap();
  const listeners = new Set();
  let origTitle = null;
  let observer = null;
  let titleObserver = null;
  let applying = false;

  function readInitialLang() {
    try {
      const qs = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('lang') : null;
      if (qs === 'en' || qs === 'zh') {
        try { localStorage.setItem(STORAGE_KEY, qs); } catch { /* ignore */ }
        return qs;
      }
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
      if (saved === 'en' || saved === 'zh') return saved;
    } catch { /* ignore */ }
    return typeof window !== 'undefined' && window.FleetLang === 'en' ? 'en' : 'zh';
  }

  let currentLang = readInitialLang();

  // Sentences put together while running: `{}` in the Chinese text catches a value, which is translated on its own.
  const countCjk = s => (s.match(/[\u4e00-\u9fff]/g) || []).length;
  let templates = null;
  let templateSource = null;
  function getTemplates() {
    const src = window.FleetI18nEn?.templates || {};
    if (templateSource === src) return templates;
    templateSource = src;
    templates = Object.entries(src).filter(([zh]) => zh.includes('{}')).map(([zh, en]) => {
      const parts = zh.split('{}');
      return {
        en, fixed: countCjk(zh), parts,
        key: parts.reduce((a, b) => (b.length > a.length ? b : a)),
        re: new RegExp(`^${parts.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([^]*?)')}$`),
      };
    }).filter(t => t.fixed > 0).sort((a, b) => b.fixed - a.fixed || b.parts.join('').length - a.parts.join('').length);
    return templates;
  }

  const cache = new Map();
  function fromTemplates(text, depth) {
    const known = window.FleetI18nEn?.templates || {};
    if (Object.prototype.hasOwnProperty.call(known, text)) return known[text];
    for (const t of getTemplates()) {
      if (!text.includes(t.key)) continue;
      const m = t.re.exec(text);
      if (!m) continue;
      const values = m.slice(1).map(v => (countCjk(v) ? lookUp(v, depth + 1) : v));
      // A short pattern such as "{} 的设置" would also catch what people wrote themselves.
      if (t.fixed < 4 && !/#\d/.test(text) && values.some(countCjk)) continue;
      let n = 0;
      return t.en.replace(/\{(\d?)\}/g, (_, i) => (i ? values[i - 1] : values[n++]) ?? '');
    }
    return null;
  }

  // Several sentences or parts in one piece of text: all of them have to be known.
  function fromParts(text, depth) {
    const known = s => { const en = countCjk(s) ? lookUp(s, depth + 1) : s; return countCjk(s) && en === s ? null : en; };
    // "who does what #12 title": the title is somebody's own words.
    const task = /^([^#]+?) ?(#\d+[^]*)$/.exec(text);
    if (task) {
      const head = task[1];
      const cuts = [...head.matchAll(/ /g)].map(m => m.index);
      const en = known(head) ?? cuts.map(i => [known(head.slice(0, i)), known(head.slice(i + 1))]).find(p => p.every(x => x !== null))?.join(' ');
      return en == null ? null : `${en} ${task[2]}`;
    }
    const noted = /^([^（）]+)（([^（）]+)）$/.exec(text);
    if (noted) {
      const [a, b] = [known(noted[1]), known(noted[2])];
      return a === null || b === null ? null : `${a} (${b})`;
    }
    for (const [sep, joined] of [[' · ', ' · '], ['；', '; '], ['。', '. '], ['：', ': '], ['、', ', '], ['，', ', '], [' 或 ', ' or ']]) {
      const parts = text.split(sep).filter(Boolean);
      if (parts.length < 2 && !(sep === '。' && text.endsWith(sep))) continue;
      const done = parts.map(p => (countCjk(p) ? lookUp(p, depth + 1) : p));
      const same = done.filter((p, i) => countCjk(parts[i]) && p === parts[i]).length;
      if (same && (sep !== ' · ' || same === parts.filter(countCjk).length)) continue;
      return done.map(p => p.trim()).join(joined) + (sep === '。' && text.endsWith(sep) ? '.' : '');
    }
    return null;
  }

  // "✓ text": the mark stays, the text is looked up.
  function fromMarked(text, depth) {
    const m = /^([✓✅⏳⚠️○●✗×•·→▸🔍🔄🏠*!-]+\s*)([^]+)$/u.exec(text);
    if (!m) return null;
    const rest = lookUp(m[2], depth + 1);
    return rest === m[2] ? null : m[1] + rest;
  }

  function lookUp(raw, depth = 0) {
    const trimmed = raw.trim();
    if (!trimmed || depth > 4) return raw;
    const found = translateOne(trimmed, depth);
    if (found === null) return raw;
    const idx = raw.indexOf(trimmed);
    return raw.slice(0, idx) + found + raw.slice(idx + trimmed.length);
  }

  // Brackets around a name that needs no translation, as in "Developer 1（codex）".
  const plainBrackets = s => s.replace(/（([^（）\u4e00-\u9fff]*(?:\([^()]*\))?)）/g, ' ($1)');

  function translateText(raw) {
    if (typeof raw !== 'string') return raw;
    if (!CJK_RE.test(raw)) {
      const { exact } = getDict();
      return Object.prototype.hasOwnProperty.call(exact, raw.trim()) ? raw.replace(raw.trim(), () => exact[raw.trim()]) : raw;
    }
    if (cache.has(raw)) return cache.get(raw);
    const looked = lookUp(raw);
    const out = looked === raw ? raw : plainBrackets(looked);
    if (cache.size > 5000) cache.clear();
    cache.set(raw, out);
    return out;
  }

  function translateOne(trimmed, depth) {
    const { exact, patterns } = getDict();
    let out = null;
    if (Object.prototype.hasOwnProperty.call(exact, trimmed)) {
      out = exact[trimmed];
    } else {
      for (const [re, fn] of patterns) {
        const m = re.exec(trimmed);
        if (m) {
          out = fn(...m);
          break;
        }
      }
    }
    if (out !== null && !CJK_RE.test(out)) return out;
    const flat = trimmed.replace(/\s+/g, ' ');
    return fromTemplates(flat, depth) ?? out ?? fromMarked(flat, depth) ?? fromParts(flat, depth);
  }

  // Several lines at once, for text that is copied and for examples marked data-i18n.
  const translateLines = text => String(text).split('\n').map(translateText).join('\n');
  const forCopy = text => (currentLang === 'en' ? translateLines(text) : text);

  function shouldSkipEl(el) {
    if (!el || el.nodeType !== 1 || el.hasAttribute?.('data-i18n')) return false;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.hasAttribute?.('data-no-i18n')) return true;
    return false;
  }

  function applyTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    const parent = node.parentElement;
    const marked = Boolean(parent?.hasAttribute?.('data-i18n'));
    if (!marked && parent?.closest?.('script,style,code,pre,textarea,[data-no-i18n]')) return;
    const cur = node.nodeValue ?? '';
    if (!origText.has(node)) {
      const { exact } = getDict();
      if (!CJK_RE.test(cur) && !Object.prototype.hasOwnProperty.call(exact, cur.trim())) return;
      origText.set(node, cur);
    }
    const base = origText.get(node);
    const next = marked ? translateLines(base) : translateText(base);
    if (cur !== next) node.nodeValue = next;
  }

  function restoreTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    if (origText.has(node)) {
      const base = origText.get(node);
      if (node.nodeValue !== base) node.nodeValue = base;
    }
  }

  function applyAttrs(el) {
    if (!el || el.nodeType !== 1 || (shouldSkipEl(el) && el.tagName !== 'TEXTAREA')) return;
    let map = origAttrs.get(el);
    for (const attr of ATTRS) {
      if (!el.hasAttribute?.(attr)) continue;
      const cur = el.getAttribute(attr);
      if (!cur) continue;
      if (!map) {
        map = {};
        origAttrs.set(el, map);
      }
      if (!Object.prototype.hasOwnProperty.call(map, attr)) {
        if (!CJK_RE.test(cur)) continue;
        map[attr] = cur;
      }
      const next = translateText(map[attr]);
      if (cur !== next) el.setAttribute(attr, next);
    }
  }

  function restoreAttrs(el) {
    const map = origAttrs.get(el);
    if (!map) return;
    for (const [attr, base] of Object.entries(map)) {
      if (el.getAttribute(attr) !== base) el.setAttribute(attr, base);
    }
  }

  function walk(root, fnEl, fnText) {
    if (!root) return;
    if (root.nodeType === 3) {
      fnText(root);
      return;
    }
    if (root.nodeType !== 1) return;
    if (root.tagName === 'TEXTAREA') fnEl(root); // its hint is ours, its text is not
    if (shouldSkipEl(root)) return;
    fnEl(root);
    for (let child = root.firstChild; child; child = child.nextSibling) {
      walk(child, fnEl, fnText);
    }
  }

  function updateButtons() {
    if (typeof document === 'undefined') return;
    const isEn = currentLang === 'en';
    const topBtn = document.getElementById('btnLang');
    if (topBtn) {
      topBtn.textContent = isEn ? '中文' : 'EN';
      topBtn.title = isEn ? '切换为中文' : 'Switch to English';
    }
    const settingsBtn = document.getElementById('btnSettingsLang');
    if (settingsBtn) {
      settingsBtn.textContent = isEn ? 'Language: English' : '语言：中文';
    }
  }

  function syncTitle() {
    if (typeof document === 'undefined') return;
    const cur = document.title ?? '';
    if (CJK_RE.test(cur)) origTitle = cur;
    if (origTitle === null) origTitle = cur;
    if (currentLang === 'en') {
      const next = translateText(origTitle);
      if (cur !== next) document.title = next;
    } else if (cur !== origTitle) {
      document.title = origTitle;
    }
  }

  function apply(root) {
    if (typeof document === 'undefined') return;
    const target = root ?? document.body;
    if (!target) return;
    applying = true;
    try {
      syncTitle();
      if (currentLang === 'en') walk(target, applyAttrs, applyTextNode);
      else walk(target, restoreAttrs, restoreTextNode);
      updateButtons();
    } finally {
      applying = false;
    }
  }

  function restore(root) {
    if (typeof document === 'undefined') return;
    const target = root ?? document.body;
    if (!target) return;
    applying = true;
    try {
      if (origTitle !== null && document.title !== origTitle) document.title = origTitle;
      walk(target, restoreAttrs, restoreTextNode);
      updateButtons();
    } finally {
      applying = false;
    }
  }

  function syncObserver() {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) return;
    if (currentLang === 'en') {
      if (!observer) {
        observer = new MutationObserver(mutations => {
          if (applying || currentLang !== 'en') return;
          applying = true;
          try {
            for (const m of mutations) {
              if (m.type === 'characterData') {
                const node = m.target;
                const val = node.nodeValue ?? '';
                if (CJK_RE.test(val)) {
                  origText.set(node, val);
                  applyTextNode(node);
                }
              } else if (m.type === 'attributes') {
                const el = m.target;
                const attr = m.attributeName;
                if (el && attr && ATTRS.includes(attr)) {
                  const val = el.getAttribute?.(attr) ?? '';
                  if (CJK_RE.test(val)) {
                    let map = origAttrs.get(el);
                    if (!map) { map = {}; origAttrs.set(el, map); }
                    map[attr] = val;
                    const next = translateText(val);
                    if (val !== next) el.setAttribute(attr, next);
                  }
                }
              } else if (m.type === 'childList') {
                for (const added of m.addedNodes) walk(added, applyAttrs, applyTextNode);
              }
            }
          } finally {
            applying = false;
          }
        });
      }
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ATTRS,
      });

      const titleEl = document.querySelector?.('title');
      if (titleEl) {
        if (!titleObserver) {
          titleObserver = new MutationObserver(() => {
            if (applying || currentLang !== 'en') return;
            applying = true;
            try { syncTitle(); } finally { applying = false; }
          });
        }
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
    } else {
      observer?.disconnect();
      titleObserver?.disconnect();
    }
  }

  function getLang() {
    return currentLang;
  }

  function setLang(lang) {
    const next = lang === 'en' ? 'en' : 'zh';
    currentLang = next;
    try { localStorage.setItem(STORAGE_KEY, next); } catch { /* ignore */ }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
      if (next === 'en') apply(document.body);
      else restore(document.body);
      syncObserver();
    }
    for (const fn of listeners) {
      try { fn(next); } catch { /* ignore */ }
    }
    if (typeof window !== 'undefined') {
      if (typeof window.render === 'function') {
        try { window.render(); } catch { /* ignore */ }
      }
      if (typeof window.renderWizard === 'function') {
        try { window.renderWizard(); } catch { /* ignore */ }
      }
    }
    if (next === 'en' && typeof document !== 'undefined') apply(document.body);
    return next;
  }

  function toggleLang() {
    return setLang(currentLang === 'en' ? 'zh' : 'en');
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Returning from the guide can restore the previous DOM from the back/forward cache.
  window.addEventListener?.('pageshow', event => {
    if (!event.persisted) return;
    let saved;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch { return; }
    if ((saved === 'en' || saved === 'zh') && saved !== currentLang) setLang(saved);
  });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const init = () => {
      document.documentElement.lang = currentLang === 'en' ? 'en' : 'zh-CN';
      document.getElementById('btnLang')?.addEventListener('click', toggleLang);
      document.getElementById('btnSettingsLang')?.addEventListener('click', toggleLang);
      updateButtons();
      if (currentLang === 'en') {
        apply(document.body);
        syncObserver();
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
      init();
    }
  }

  return { getLang, setLang, toggleLang, onChange, translateText, forCopy, apply, restore };
})();
