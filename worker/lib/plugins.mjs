// Everything the fleet knows about one AI product sits in one JSON file: how to spot its app, install its command
// line, sign in, read the quota, and claim the daily credits. The shipped ones are in `plugins/`; a person's own go
// in `my-plugins/` next to worker.json and win over a shipped one with the same id.
// A plugin is only data. What it may do is worked out here from that data, so a file cannot hide what it asks for.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExtension } from './extensions.mjs';
import { writeJsonAtomic } from './state.mjs';

const signinPart = await loadExtension('signin', 'plugins.mjs');

const SHIPPED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');
const ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const TOOL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const NPM_RE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.^~-]+)?$/i;
const PLATFORMS = ['win32', 'darwin', 'linux', '*'];

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
function strings(v, what, { required = false } = {}) {
  if (v === undefined && !required) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || /[\0\r\n]/.test(x)) || (required && !v.length)) throw new Error(`${what} 要是一串文字`);
  return v;
}
function httpsUrl(v, what) {
  let u = null;
  try { u = new URL(v); } catch { /* below */ }
  // The address ends up inside a shell line, so nothing but plain address characters gets through.
  if (u?.protocol !== 'https:' || !/^[\w.:/~%+-]+$/.test(v)) throw new Error(`${what} 要是 https:// 开头的网址`);
  return v;
}

export function normalizePlugin(raw, { source = 'mine', file = '' } = {}) {
  if (!isObj(raw)) throw new Error('内容要是一个 JSON 对象');
  if (!ID_RE.test(raw.id ?? '')) throw new Error('id 只能用小写字母、数字和短横线');
  if (file && path.basename(file, '.json') !== raw.id) throw new Error(`文件名要和 id 一样：${raw.id}.json`);
  const p = { id: raw.id, label: text(raw.label, 40), about: text(raw.about), source, file, apps: strings(raw.apps, 'apps'), install: null, tools: {}, signin: null };
  if (!p.label) throw new Error('缺 label（显示的名字）');
  if (raw.untested === true) p.untested = true;

  for (const [name, t] of Object.entries(isObj(raw.tools) ? raw.tools : {})) {
    if (!TOOL_RE.test(name) || !isObj(t)) throw new Error(`tools 里的“${name}”写得不对`);
    const tool = { name, displayName: text(t.displayName, 40) || p.label };
    if (t.binaries !== undefined) {
      Object.assign(tool, {
        binaries: strings(t.binaries, `${name} 的 binaries`, { required: true }),
        protocol: t.protocol === 'acp' ? 'acp' : 'cli',
        args: strings(t.args, `${name} 的 args`, { required: true }),
      });
    }
    if (isObj(t.login)) {
      const args = t.login.args === null ? null : strings(t.login.args, `${name} 的登录参数`);
      tool.login = {
        loginArgs: args, loginCommand: text(t.login.command), envKeys: strings(t.login.env, `${name} 的 env`),
        loginMode: ['url', 'qr', 'key'].includes(t.login.mode) ? t.login.mode : args ? 'url' : 'key',
      };
    }
    if (isObj(t.quota)) {
      if (!text(t.quota.remaining)) throw new Error(`${name} 的 quota 缺 remaining`);
      tool.quota = {
        args: strings(t.quota.args, `${name} 的查额度参数`, { required: true }), ok: text(t.quota.ok), remaining: text(t.quota.remaining),
        limit: [t.quota.limit ?? []].flat().map(v => text(v)).filter(Boolean), plan: text(t.quota.plan), unit: text(t.quota.unit, 8) || '积分',
      };
    }
    if (t.efforts !== undefined) tool.efforts = strings(t.efforts, `${name} 的 efforts`);
    if (isObj(t.models)) {
      const m = t.models;
      if (!text(m.line) && !(text(m.list) && text(m.id))) throw new Error(`${name} 的 models 要写 list 和 id，或者写 line`);
      if (m.line) {
        try { new RegExp(m.line); } catch { throw new Error(`${name} 的 models.line 不是有效的正则`); }
        if (!m.line.includes('(?<id>')) throw new Error(`${name} 的 models.line 里要有 (?<id>…)`);
      }
      tool.models = {
        args: strings(m.args, `${name} 的查模型参数`, { required: true }), ...(isObj(m.only) ? { only: { ...m.only } } : {}),
        ...Object.fromEntries(['list', 'line', 'id', 'name', 'isDefault', 'efforts', 'effort', 'rate', 'context', 'images'].map(k => [k, text(m[k])]).filter(([, v]) => v)),
      };
    }
    if (Array.isArray(t.facts)) {
      tool.facts = t.facts.filter(isObj).slice(0, 4).map(f => ({
        args: strings(f.args, `${name} 的 facts 参数`, { required: true }),
        ...Object.fromEntries(['version', 'latestVersion', 'plan', 'expiresAt', 'streakDays'].map(k => [k, text(f[k])]).filter(([, v]) => v)),
      }));
    }
    p.tools[name] = tool;
  }

  if (isObj(raw.install)) {
    const i = raw.install;
    const bin = strings(i.bin, 'install.bin', { required: true });
    p.install = { bin, by: text(i.by, 60) || '没写来源', ...(Number(i.sizeMb) > 0 ? { sizeMb: Number(i.sizeMb) } : {}), ...(text(i.warn) ? { warn: text(i.warn) } : {}) };
    if (i.npm !== undefined) {
      if (!NPM_RE.test(i.npm)) throw new Error('install.npm 要是一个 npm 包名');
      p.install.npm = i.npm;
    } else {
      p.install.script = { posix: httpsUrl(i.script?.posix, 'install.script.posix'), win32: httpsUrl(i.script?.win32, 'install.script.win32') };
    }
  }

  p.signin = signinPart?.readSignin(source === 'builtin' ? signinPart.SHIPPED_SIGNINS[p.id] : raw.signin, p, { text, strings }) ?? null;
  // Consent belongs to what the file says now: once it asks for something else, it has to be asked again.
  const { source: _s, file: _f, ...said } = p;
  p.fingerprint = createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 16);
  return p;
}

function readDir(dir, source) {
  const list = [];
  const broken = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { return { list, broken }; }
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      if (fs.statSync(file).size > 64 * 1024) throw new Error('文件太大');
      list.push(normalizePlugin(JSON.parse(fs.readFileSync(file, 'utf8')), { source, file }));
    } catch (err) {
      broken.push({ file, error: err instanceof SyntaxError ? 'JSON 格式不对' : err.message });
    }
  }
  return { list, broken };
}

// The ones with a desktop app come first: those are what a person is most likely to have.
const shipped = readDir(SHIPPED_DIR, 'builtin').list.sort((a, b) => Number(b.apps.length > 0) - Number(a.apps.length > 0));
let mine = { dir: '', list: [], broken: [] };
let merged = shipped;

export function reloadPlugins({ pluginsDir = './my-plugins', baseDir = process.cwd() } = {}) {
  const dir = path.isAbsolute(pluginsDir) ? pluginsDir : path.resolve(baseDir, pluginsDir);
  mine = { dir, ...readDir(dir, 'mine') };
  const own = new Set(mine.list.map(p => p.id));
  merged = [...shipped.filter(p => !own.has(p.id)), ...mine.list];
  return { dir, plugins: merged, broken: mine.broken };
}

export const listPlugins = () => merged;
export const pluginsInfo = () => ({ dir: mine.dir, broken: mine.broken });
export const pluginOf = cli => merged.find(p => Object.hasOwn(p.tools, cli)) ?? null;
export const toolOf = cli => pluginOf(cli)?.tools[cli] ?? null;

// --- What a person has agreed to ---
// Shipped plugins read the quota unless told not to; a person's own file may do nothing by itself before it is agreed to.
// The daily sign-in also has its own switches (see extensions/signin), so this only says whether it is allowed at all.
export function pluginAllows(config, id, feature) {
  const p = merged.find(x => x.id === id);
  if (!p) return false;
  const c = config?.plugins?.[id] ?? {};
  if (c.off) return false;
  if (p.source === 'mine' && c.agreed !== p.fingerprint) return false;
  return feature ? c[feature] !== false : true;
}

// The project's own tests are not an AI: they get neither the key saved for the tool nor one set on this computer.
export function withoutAiKeys(env, saved = {}) {
  const out = { ...env };
  const known = merged.flatMap(p => Object.values(p.tools).flatMap(t => t.login?.envKeys ?? []));
  for (const key of [...known, ...Object.keys(saved), 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete out[key];
  return out;
}

const nameOf = p => p.tools[Object.keys(p.tools)[0]]?.name ?? p.id;

// In plain words, everything a plugin would do on this computer. `command` is what really runs.
export function pluginPermissions(p, platform = process.platform) {
  const out = [];
  if (p.install) {
    out.push({
      key: 'install', once: true, text: `联网下载并安装它的命令行（${p.install.by}${p.install.sizeMb ? `，约 ${p.install.sizeMb}MB` : ''}）`,
      command: p.install.npm ? `npm install -g ${p.install.npm}` : platform === 'win32' ? p.install.script.win32 : p.install.script.posix, ...(p.install.warn ? { risk: p.install.warn } : {}),
    });
  }
  const tools = Object.values(p.tools);
  if (tools.length) out.push({ key: 'work', text: '派了活时运行它，它能读写那个项目的文件夹、运行命令', command: tools.map(t => t.binaries?.[0] ?? t.name).join('、') });
  for (const t of tools.filter(x => x.quota)) out.push({ key: 'quota', text: '隔一阵查一次还剩多少额度，不花额度', command: [t.binaries?.[0] ?? t.name, ...t.quota.args].join(' ') });
  if (['codex', 'agy', 'copilot'].includes(nameOf(p)) && !tools.some(t => t.quota)) out.push({ key: 'quota', text: '隔一阵查一次还剩多少额度，不花额度', command: '' });
  for (const t of tools.filter(x => x.models || x.facts)) {
    out.push({
      key: 'info', text: '每天问它一次有哪些模型、什么版本，不花额度',
      command: [t.models?.args, ...(t.facts ?? []).map(f => f.args)].filter(Boolean).map(a => [t.binaries?.[0] ?? t.name, ...a].join(' ')).join('；'),
    });
  }
  const signin = signinPart?.signinPermission(p, platform);
  if (signin) out.push(signin);
  return out;
}

export function resolveUserPluginsDir({ pluginsDir = './my-plugins', baseDir = process.cwd() } = {}) {
  return path.isAbsolute(pluginsDir) ? pluginsDir : path.resolve(baseDir, pluginsDir);
}

// Refuse aliases of the shipped directory, even via a symlink or Windows junction.
function checkUserDir(dir) {
  if (!fs.existsSync(dir)) return;
  const rel = path.relative(fs.realpathSync(SHIPPED_DIR), fs.realpathSync(dir));
  if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))) {
    throw new Error('不能修改软件自带的插件目录');
  }
}

export function saveUserPlugin(rawObj, { pluginsDir = './my-plugins', baseDir = process.cwd() } = {}) {
  const normalized = normalizePlugin(rawObj, { source: 'mine' });
  const rawText = JSON.stringify(rawObj, null, 2);
  if (Buffer.byteLength(rawText, 'utf8') + 1 > 64 * 1024) throw new Error('插件文件太大（上限 64KB）');
  const dir = resolveUserPluginsDir({ pluginsDir, baseDir });
  fs.mkdirSync(dir, { recursive: true });
  checkUserDir(dir);
  const file = path.join(dir, `${normalized.id}.json`);
  writeJsonAtomic(file, rawObj);
  reloadPlugins({ pluginsDir, baseDir });
  return merged.find(x => x.id === normalized.id && x.source === 'mine') ?? { ...normalized, file };
}

export function removeUserPlugin(id, { pluginsDir = './my-plugins', baseDir = process.cwd() } = {}) {
  const clean = String(id ?? '').trim();
  if (!ID_RE.test(clean)) throw new Error('插件 id 不合法');
  const dir = resolveUserPluginsDir({ pluginsDir, baseDir });
  checkUserDir(dir);
  const file = path.join(dir, `${clean}.json`);
  let removed = false;
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
    removed = true;
  }
  reloadPlugins({ pluginsDir, baseDir });
  return { removed, id: clean };
}

export function setPluginConfig(config, id, { off, quota, info, seen } = {}) {
  const p = merged.find(x => x.id === id);
  if (!p) throw new Error('没有这个插件');
  if (seen !== p.fingerprint) throw new Error('这个插件的内容变了，看一遍新的权限再确定');
  const next = { ...(config.plugins?.[id] ?? {}), agreed: p.fingerprint };
  if (off !== undefined) next.off = off === true;
  if (quota !== undefined) next.quota = quota !== false;
  if (info !== undefined) next.info = info !== false;
  config.plugins = { ...(config.plugins ?? {}), [id]: next };
  return p;
}
