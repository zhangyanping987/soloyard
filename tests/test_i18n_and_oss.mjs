import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createUiServer } from '../worker/ui/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CJK_RE = /[\u4e00-\u9fff]/;

function loadI18nAndPlain() {
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const window = {};
  const ctx = { window, localStorage, URLSearchParams, console };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'worker/ui/web/i18n-en.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'worker/ui/web/i18n.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'worker/ui/web/plain.js'), 'utf8'), ctx);
  return { i18n: window.FleetI18n, plain: window.FleetPlain, store };
}

function req(port, reqPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

function extractHtmlCjkFragments(html) {
  // Replace inline <code>/<pre> elements with a tag boundary so we test actual DOM text nodes.
  const stripped = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(code|pre)\b[^>]*>[\s\S]*?<\/\1>/gi, '<x/>');
  const out = [];
  for (const m of stripped.matchAll(/>([^<>]*[\u4e00-\u9fff][^<>]*)</g)) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
  }
  for (const m of stripped.matchAll(/(?:title|placeholder|aria-label)="([^"]*[\u4e00-\u9fff][^"]*)"/g)) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t && t !== 'Switch language / 切换语言') out.push(t);
  }
  return [...new Set(out)];
}

test('FleetI18n translates known UI strings and anchored patterns without touching user content', () => {
  const { i18n, plain, store } = loadI18nAndPlain();
  assert.equal(i18n.getLang(), 'zh');
  assert.equal(i18n.translateText('派任务'), 'New Task');
  assert.equal(i18n.translateText('设置'), 'Settings');
  assert.equal(i18n.translateText('设置中心'), 'Settings');
  assert.equal(i18n.translateText('全部电脑 (4/4)'), 'All machines (4/4)');
  assert.equal(i18n.translateText('需要 显卡'), 'Needs GPU');
  assert.equal(i18n.translateText('需要 显卡、ComfyUI'), 'Needs GPU, ComfyUI');
  assert.equal(i18n.translateText('等 #163 验收'), 'Waiting for #163 review');
  assert.equal(i18n.translateText('每日签到 3/4 · 要登录'), 'Daily Check-in 3/4 · Sign-in required');
  assert.equal(i18n.translateText('2 条提醒（不影响干活）'), '2 notice(s) (non-blocking)');
  assert.equal(i18n.translateText('其中 5 个由这台电脑干活'), '5 assigned to this machine');
  assert.equal(i18n.translateText('已完成 (3)'), 'Done (3)');
  assert.equal(i18n.translateText('(2) Soloyard 控制台'), '(2) Soloyard Console');
  assert.equal(i18n.translateText('快速就绪 2/3'), 'Quick setup 2/3');
  assert.equal(i18n.translateText('排队，等 #2 做完'), 'Queued, waiting for #2');
  assert.equal(i18n.translateText('hub-demo 的 AI 和额度'), 'hub-demo · AI & Quotas');
  assert.equal(i18n.translateText('当前电脑：hub-demo'), 'Machine: hub-demo');
  assert.equal(i18n.translateText('第 2 / 4 步'), 'Step 2 / 4');
  assert.equal(i18n.translateText('  派任务  '), '  New Task  ');
  // User-authored task titles stay untouched.
  assert.equal(i18n.translateText('修复登录页按钮颜色'), '修复登录页按钮颜色');

  // shortTime displays the viewer's clock, including on UTC CI runners.
  const now = new Date(2026, 11, 29, 18, 30);
  const morning = new Date(2026, 11, 29, 10, 5).toISOString();
  assert.equal(plain.roleName('dev-2'), '开发工程师2');
  assert.equal(plain.shortTime(morning, now), '今天 10:05');

  i18n.setLang('en');
  assert.equal(store.get('af_lang'), 'en');
  assert.equal(i18n.getLang(), 'en');
  assert.equal(plain.roleName('dev-2'), 'Developer 2');
  assert.equal(plain.shortTime(morning, now), 'Today 10:05');

  i18n.setLang('zh');
  assert.equal(store.get('af_lang'), 'zh');
  assert.equal(plain.roleName('dev-2'), '开发工程师2');
  assert.equal(plain.shortTime(morning, now), '今天 10:05');
});

test('100% of static Chinese UI text & attributes in index.html and guide.html have English translations', () => {
  const { i18n } = loadI18nAndPlain();
  for (const file of ['worker/ui/web/index.html', 'worker/ui/web/guide.html']) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const fragments = extractHtmlCjkFragments(html);
    assert.ok(fragments.length > 50, `Expected Chinese fragments in ${file}`);
    const missing = fragments.filter(s => CJK_RE.test(i18n.translateText(s)));
    assert.deepEqual(missing, [], `Untranslated fragments in ${file}:\n${missing.join('\n')}`);
  }
});

test('Control UI serves /i18n-en.js and /i18n.js in order for both / and /guide', async () => {
  const ui = createUiServer({ runner: null });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    for (const p of ['/i18n-en.js', '/i18n.js']) {
      const r = await req(addr.port, p);
      assert.equal(r.status, 200, p);
      assert.match(String(r.headers['content-type']), /application\/javascript/);
    }

    const home = await req(addr.port, '/');
    assert.equal(home.status, 200);
    assert.match(home.body, /src="\/i18n-en\.js"/);
    assert.match(home.body, /src="\/i18n\.js"/);
    assert.match(home.body, /id="btnLang"/);
    assert.match(home.body, /id="btnSettingsLang"/);
    assert.ok(home.body.indexOf('/i18n-en.js') < home.body.indexOf('/i18n.js'));
    assert.ok(home.body.indexOf('/i18n.js') < home.body.indexOf('/plain.js'));

    const guide = await req(addr.port, '/guide');
    assert.equal(guide.status, 200);
    assert.match(guide.body, /src="\/i18n-en\.js"/);
    assert.match(guide.body, /src="\/i18n\.js"/);
    assert.match(guide.body, /id="btnLang"/);
    assert.ok(guide.body.indexOf('/i18n-en.js') < guide.body.indexOf('/i18n.js'));
    assert.ok(guide.body.indexOf('/i18n.js') < guide.body.indexOf('/guide.js'));
  } finally {
    await ui.close();
  }
});

test('Open-source governance files, package metadata, and CI matrix are complete', () => {
  const requiredFiles = [
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'SECURITY.md',
    'CHANGELOG.md',
    'CODE_OF_CONDUCT.md',
    'CONTRIBUTING.md',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
    '.github/ISSUE_TEMPLATE/config.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
  ];
  for (const rel of requiredFiles) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `Empty ${rel}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'MIT');
  assert.ok(pkg.version && pkg.version !== '0.0.0');
  assert.ok(pkg.repository?.url);
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 4);
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('SECURITY.md'));
  assert.equal(pkg.dependencies, undefined);

  const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /ubuntu-latest/);
  assert.match(ci, /windows-latest/);
  assert.match(ci, /macos-latest/);

  const readmeEn = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const readmeZh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8');
  assert.match(readmeEn, /README\.zh-CN\.md/);
  assert.match(readmeZh, /README\.md/);
});
