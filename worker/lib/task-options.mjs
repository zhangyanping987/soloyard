// Keep operator-selected fields out of the natural-language scheduling clauses.
import { normalizeEffort, normalizeModelId } from './model-policy.mjs';
import { normalizeWorkPaths } from './conflict-guard.mjs';

export function normalizeTaskOptions({ model, modelCli, effort, workPaths } = {}) {
  const id = normalizeModelId(model);
  const think = normalizeEffort(effort, { strict: true });
  const cli = String(modelCli ?? '').trim();
  if (cli && (!(id || think) || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(cli))) throw new Error('请为模型选择有效的 AI 工具');
  const paths = normalizeWorkPaths(workPaths);
  if (paths.length > 64 || paths.join('').length > 2048) throw new Error('修改范围过长，请按目录填写');
  return { ...(id ? { model: id } : {}), ...(cli ? { modelCli: cli } : {}), ...(think ? { effort: think } : {}), ...(paths.length ? { workPaths: paths } : {}) };
}

export function optionTag(options) {
  const fields = normalizeTaskOptions(options);
  return Object.keys(fields).length ? '[options:' + encodeURIComponent(JSON.stringify(fields)) + ']' : '';
}

export function parseOptions(note) {
  const header = note.match(/^\[review:[a-z+]+\]；/i)?.[0] ?? '';
  const rest = note.slice(header.length);
  if (!rest.startsWith('[options:')) return { note };
  const match = rest.match(/^\[options:([^\]]+)\](?:；|$)/);
  if (!match) return { note, optionError: '派活参数损坏，请检查任务表' };
  const text = header + rest.slice(match[0].length);
  try {
    const options = JSON.parse(decodeURIComponent(match[1]));
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error();
    return { note: text, ...normalizeTaskOptions(options) };
  } catch {
    return { note: text, optionError: '派活参数损坏，请检查任务表' };
  }
}
