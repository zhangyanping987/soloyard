// What each AI tool says about itself: its models, how hard they can think, plan, versions. Every tool knows different
// things, so a plugin says which command to ask and where the answer is; what a tool does not tell is simply left out.
// Only the listed fields are kept: no account names, no conversations.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeEffort, normalizeModelId } from './model-policy.mjs';
import { parseJsonLoose } from './json-loose.mjs';
import { spawnProcess, wrapSandbox } from './platform.mjs';
import { toolOf } from './plugins.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const TIMEOUT_MS = 25_000;
const MAX_MODELS = 200;
export const CLI_INFO_STALE_MS = 24 * 60 * 60_000;
const word = (v, max = 60) => (['string', 'number'].includes(typeof v) ? String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max) : '');

function at(obj, where) {
  let vals = [obj];
  for (const key of String(where).split('.')) vals = vals.flat().map(v => v?.[key]).filter(v => v !== undefined && v !== null);
  return vals.flat();
}
const one = (obj, where) => (where ? at(obj, where)[0] : undefined);

function cleanModel(raw) {
  let id = '';
  try { id = normalizeModelId(word(raw.id, 160)); } catch { return null; }
  if (!id) return null;
  const efforts = [...new Set((raw.efforts ?? []).map(normalizeEffort).filter(Boolean))];
  const effort = normalizeEffort(raw.effort);
  const context = Number(raw.context);
  return {
    id, name: word(raw.name) || id,
    ...(raw.isDefault === true ? { isDefault: true } : {}),
    ...(efforts.length ? { efforts } : {}),
    ...(effort ? { effort } : {}),
    ...(word(raw.rate, 16) ? { rate: word(raw.rate, 16) } : {}),
    ...(context > 0 ? { context } : {}),
    ...(typeof raw.images === 'boolean' ? { images: raw.images } : {}),
  };
}

export function parseModels(spec, output) {
  let found = [];
  if (spec.line) {
    const re = new RegExp(spec.line);
    found = String(output ?? '').split(/\r?\n/).slice(0, 1000).map(l => re.exec(l.slice(0, 300))?.groups).filter(Boolean)
      .map(g => ({ id: g.id, name: g.name, isDefault: /\bdefault\b/i.test(g.flags ?? '') }));
  } else {
    const out = parseJsonLoose(output, o => at(o, spec.list).length > 0);
    found = (out ? at(out, spec.list) : [])
      .filter(m => Object.entries(spec.only ?? {}).every(([k, v]) => one(m, k) === v))
      .map(m => ({
        id: one(m, spec.id), name: one(m, spec.name), isDefault: one(m, spec.isDefault) === true, effort: one(m, spec.effort),
        efforts: spec.efforts ? at(m, spec.efforts) : [], rate: one(m, spec.rate), context: one(m, spec.context), images: one(m, spec.images),
      }));
  }
  const seen = new Set();
  return found.map(cleanModel).filter(m => m && !seen.has(m.id) && seen.add(m.id)).slice(0, MAX_MODELS);
}

const FACTS = ['version', 'latestVersion', 'plan', 'expiresAt', 'streakDays'];

export function parseFacts(spec, output) {
  const out = parseJsonLoose(output, () => true);
  return Object.fromEntries(FACTS.map(k => [k, word(out && one(out, spec[k]), 40)]).filter(([, v]) => v));
}

export const canReadCliInfo = cli => Boolean(toolOf(cli)?.models || toolOf(cli)?.facts?.length);

export function readCodexLocalDefaults(homeDir = os.homedir()) {
  try {
    const file = path.join(homeDir, '.codex', 'config.toml');
    if (!fs.existsSync(file)) return { model: '', effort: '' };
    const text = fs.readFileSync(file, 'utf8');
    let model = '';
    let effort = '';
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // top-level keys only
      const m = line.match(/^(model|model_reasoning_effort)\s*=\s*(?:"([^"]+)"|'([^']+)')/);
      if (!m) continue;
      const val = (m[2] ?? m[3] ?? '').trim();
      if (m[1] === 'model') {
        try { model = normalizeModelId(val); } catch { /* ignore */ }
      } else {
        effort = normalizeEffort(val) ?? '';
      }
    }
    return { model, effort };
  } catch {
    return { model: '', effort: '' };
  }
}

export function applyLocalCliDefaults(cli, models = [], { homeDir = os.homedir() } = {}) {
  const list = Array.isArray(models) ? models.map(m => ({ ...m })) : [];
  if (cli !== 'codex') return list;
  const { model, effort } = readCodexLocalDefaults(homeDir);
  if (!model || list.some(m => m.isDefault === true)) return list;
  const idx = list.findIndex(m => m.id === model);
  if (idx >= 0) {
    list[idx].isDefault = true;
    if (effort) list[idx].effort = effort;
  } else {
    list.unshift({ id: model, name: model, isDefault: true, ...(effort ? { effort } : {}) });
  }
  return list;
}

// Never throws: { ok, readAt, models?, …facts, error? }
export async function readCliInfo(cli, { bin, env, cwd = process.cwd(), sandboxOpts = null, spawnFn = spawnProcess } = {}) {
  const tool = toolOf(cli);
  const ask = async args => {
    const w = wrapSandbox(bin, args, { ...(sandboxOpts ?? {}), workdir: cwd });
    return (await spawnFn(w.cmd, w.args, { cwd, env, timeoutMs: TIMEOUT_MS }))?.stdout ?? '';
  };
  const info = { readAt: new Date().toISOString() };
  let ok = false;
  if (tool?.models) {
    const parsed = await ask(tool.models.args).then(out => parseModels(tool.models, out)).catch(() => []);
    if (parsed.length) {
      info.models = applyLocalCliDefaults(cli, parsed, { homeDir: sandboxOpts?.cliHome || os.homedir() });
      ok = true;
    } else info.error = '这次没读到模型清单';
  }
  for (const f of tool?.facts ?? []) {
    const facts = await ask(f.args).then(out => parseFacts(f, out)).catch(() => ({}));
    if (Object.keys(facts).length) { Object.assign(info, facts); ok = true; }
  }
  return { ok, ...info };
}

const fileOf = dataDir => path.join(dataDir, 'cli-info.json');
export function loadCliInfo(dataDir) {
  const all = readJsonSafe(fileOf(dataDir), {});
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
}

// A failed reading keeps what was known before.
export function saveCliInfo(dataDir, cli, info) {
  const all = loadCliInfo(dataDir);
  const { ok, ...rest } = info;
  all[cli] = { ...(all[cli] ?? {}), ...rest, ...(ok || !all[cli]?.readAt ? {} : { readAt: all[cli].readAt }), triedAt: info.readAt };
  if (!info.error) delete all[cli].error;
  writeJsonAtomic(fileOf(dataDir), all);
  return all[cli];
}

export const cliInfoStale = (info, now = Date.now()) => !(now - Date.parse(info?.triedAt ?? '') < CLI_INFO_STALE_MS);
