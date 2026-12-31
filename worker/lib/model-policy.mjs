import { toolOf } from './plugins.mjs';

// Model names are scoped to a single adapter. The executor separately verifies
// the workspace and claim before retrying a failed launch with another model.
// How hard a model should think. Tools use these words; "off" turns it off where that is possible.
export const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export function normalizeEffort(value, { strict = false } = {}) {
  const v = String(value ?? '').trim().toLowerCase();
  if (EFFORT_LEVELS.includes(v)) return v;
  if (v && v !== 'default' && strict) throw new Error(`思考强度只能是：${EFFORT_LEVELS.join('、')}`);
  return '';
}

// Levels a tool takes: what it says about this model, or else what its command line takes. Empty = cannot be set.
export function effortLevelsOf(adapter, info = null, model = '') {
  const can = adapter?.supportsEffort || adapter?.protocol === 'acp' || adapter?.argsTemplate?.some(a => String(a).includes('{effort}'));
  if (!can) return [];
  const known = toolOf(adapter.name)?.efforts ?? [];
  const takes = known.length ? known : ['low', 'medium', 'high'];
  const m = info?.models?.find(x => (model ? x.id === model : x.isDefault));
  return m?.efforts?.length ? m.efforts : takes;
}

// Task, then role, then the tool's own setting; an effort meant for another tool is never passed on.
export function resolveEffort({ config = {}, role = {}, task = {}, adapter, info = null, model = '' } = {}) {
  const cli = adapter?.name ?? '';
  const primary = !role.cli || role.cli === cli;
  const wanted = [
    ['task', (task.modelCli ? task.modelCli === cli : primary) ? task.effort : ''],
    ['role', primary ? role.effort : ''],
    ['cli', config.modelProfiles?.[cli]?.effort],
  ].map(([source, v]) => ({ source, effort: normalizeEffort(v) })).find(x => x.effort);
  if (!wanted) return { effort: undefined };
  if (adapter?.effortNeedsModel && !model) return { effort: undefined, note: '这个 AI 工具要先选定模型才能指定思考强度，用它自己的默认' };
  const levels = effortLevelsOf(adapter, info, model);
  if (levels.includes(wanted.effort)) return wanted;
  return { effort: undefined, note: levels.length ? `这个模型没有“${wanted.effort}”这一档思考强度，用它自己的默认` : '这个 AI 工具不能指定思考强度，用它自己的默认' };
}

const MODEL_FALLBACK_RE = /model.{0,24}(?:not[ _-]?found|unavailable|unsupported|invalid|unknown|does not exist)|quota[ _-]?exceeded|rate[ _-]?limit|insufficient[ _-]?(?:quota|credits)/i;

export function isModelFallbackError(output = '', cls = null) {
  if (cls?.kind === 'quota_exceeded') return true;
  if (cls?.kind && !['unknown', 'model_not_found', 'model_unavailable'].includes(cls.kind)) return false;
  return MODEL_FALLBACK_RE.test(String(output ?? '').slice(-4000));
}

export function pickFallbackModel({ config = {}, adapter, failedModel = '', triedModels = [] } = {}) {
  if (!supportsModelSelection(adapter)) return null;
  let profile;
  try { profile = normalizeModelProfile(config?.modelProfiles?.[adapter.name]); } catch { return null; }
  const skip = new Set([failedModel, ...triedModels, 'default'].filter(Boolean));
  for (const id of profile.fallbackModels) {
    if (skip.has(id)) continue;
    if (profile.models.length && !profile.models.includes(id)) continue;
    return id;
  }
  return null;
}

export function normalizeModelId(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') throw new Error('模型名称应为文字');
  const id = value.trim();
  if (id && (!/^[\p{L}\p{N}][\p{L}\p{N}_.:/@+-]{0,159}$/u.test(id) || /\/\/|\.\./.test(id)
      || /^(?:(?:https?|ftp|file|ssh|data|javascript):|[a-z]:\/)/i.test(id))) {
    throw new Error('请填写有效的模型名称，不要填写命令、网址或密钥');
  }
  return id;
}

function list(value) {
  if (value == null) return [];
  const parts = typeof value === 'string' ? value.split(/[,，、\s]+/) : value;
  if (!Array.isArray(parts) || parts.length > 256) throw new Error('每个 AI 工具的模型列表最多 256 项');
  return [...new Set(parts.map(normalizeModelId).filter(Boolean))];
}

export function normalizeModelProfile(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请检查模型设置格式');
  const effort = normalizeEffort(value.effort);
  return {
    models: list(value.models),
    defaultModel: normalizeModelId(value.defaultModel),
    fallbackModels: list(value.fallbackModels),
    ...(effort ? { effort } : {}),
  };
}

export function supportsModelSelection(adapter) {
  if (!adapter || adapter.protocol === 'webhook' || adapter.supportsModel === false) return false;
  return adapter.builtin === true || adapter.supportsModel === true || adapter.protocol === 'acp'
    || Boolean(adapter.argsTemplate?.some(arg => String(arg).includes('{model}')));
}

export function inspectModelSelection({ config = {}, project = {}, role = {}, task = {}, adapter } = {}) {
  const cli = adapter?.name ?? '';
  const profile = normalizeModelProfile(config.modelProfiles?.[cli]);
  const primary = !role.cli || role.cli === cli;
  const candidates = [
    ['task', (task.modelCli ? task.modelCli === cli : primary) ? task.model : null],
    ['role', primary ? role.model : null],
    ['project', project.modelDefaults?.[cli]],
    ['cli', profile.defaultModel],
  ];
  for (const [source, raw] of candidates) {
    const model = normalizeModelId(raw);
    if (!model) continue;
    if (model.toLowerCase() === 'auto') {
      return { mode: 'auto', lockedBy: null, source, requested: 'auto', model: undefined };
    }
    if (model.toLowerCase() === 'default') {
      return { mode: 'native', lockedBy: source, source: 'native', model: undefined };
    }
    if (!supportsModelSelection(adapter)) {
      throw new Error('当前 AI 工具不支持指定模型，请清空模型设置或更换工具');
    }
    if (!profile.models.length || profile.models.includes(model)) {
      return { mode: 'explicit', lockedBy: source, source, model };
    }
    const backup = profile.fallbackModels.find(id => !['default', 'auto'].includes(id.toLowerCase()) && profile.models.includes(id));
    if (!backup) {
      throw new Error('所选模型不在这台电脑的可用列表里，请调整模型设置或指定可用的备用模型');
    }
    return { mode: 'explicit', lockedBy: source, source: 'fallback', requested: model, model: backup };
  }
  // Do not emit --model default: several CLIs treat that as a literal model name.
  return { mode: 'native', lockedBy: 'native', source: 'native', model: undefined };
}

export function resolveModelPolicy({ config = {}, project = {}, role = {}, task = {}, adapter }) {
  const inspected = inspectModelSelection({ config, project, role, task, adapter });
  if (inspected.mode === 'explicit') {
    return inspected.requested
      ? { model: inspected.model, source: inspected.source, requested: inspected.requested }
      : { model: inspected.model, source: inspected.source };
  }
  // When Auto is disabled (or not yet resolved by the router), fall back safely to native default.
  return { model: undefined, source: 'native' };
}
