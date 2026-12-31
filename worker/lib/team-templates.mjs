// Ready-made teams: which roles a project starts with. Only a starting point, every role can be changed afterwards,
// and a person's own line-up can be kept as a template of their own (`teamTemplates` in worker.json).
import { BUILTIN_ROLE_PRESETS } from './roles.mjs';

export const TEAM_TEMPLATES = [
  { key: 'company', label: '一人公司', about: '你当老板。负责人拆任务和验收，开发、运营、美术、调研各干各的', roles: ['lead', 'dev', 'writer', 'art', 'research'], reviewMode: 'auto' },
  { key: 'solo', label: '一个帮手', about: '一个 AI 干活，做完你自己看。最省额度', roles: ['dev'], reviewMode: 'manual' },
  { key: 'dev-team', label: '小开发组', about: '负责人、两个开发、一个测试，适合写软件', roles: ['lead', 'dev', 'dev', 'qa'], reviewMode: 'auto' },
  { key: 'full', label: '完整团队', about: '所有岗位都有，负责人拿不准的再交给总经理。最费额度', roles: ['lead', 'gm', 'dev', 'frontend', 'art', 'research', 'qa'], reviewMode: 'auto' },
];

const text = (v, max) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

export function listTeamTemplates(custom = []) {
  const own = (Array.isArray(custom) ? custom : [])
    .filter(t => t?.key && t?.label && Array.isArray(t.roles))
    .map(t => ({ key: String(t.key), label: text(t.label, 20), about: text(t.about, 80), roles: t.roles, reviewMode: t.reviewMode || '', custom: true }));
  return [...own, ...TEAM_TEMPLATES];
}

// `roles` are full role settings as the project form sends them. Folders and accounts belong to one computer and stay out.
export function applyTeamTemplate(config, { label, about = '', roles, reviewMode = '', remove = '' } = {}) {
  const list = Array.isArray(config.teamTemplates) ? config.teamTemplates : [];
  if (remove) {
    config.teamTemplates = list.filter(t => t.key !== remove);
    return null;
  }
  const name = text(label, 20);
  if (!name) throw new Error('给模板起个名字');
  if (!Array.isArray(roles) || !roles.length || roles.length > 20) throw new Error('模板里要有 1 到 20 个岗位');
  const keep = ['id', 'cli', 'onlyNamed', 'model', 'effort', 'aliases', 'fallbackClis', 'needs', 'slots', 'heavy', 'testCommand', 'does', 'doesNot', 'allowedScope', 'promptExtra'];
  const old = list.find(t => t.label === name);
  const used = new Set(list.map(t => t.key));
  let n = 1;
  while (used.has(`my-${n}`)) n += 1;
  const template = {
    key: old?.key ?? `my-${n}`, label: name, about: text(about, 80), ...(reviewMode ? { reviewMode: text(reviewMode, 20) } : {}),
    roles: roles.map(r => Object.fromEntries(keep.filter(k => r?.[k] !== undefined && r[k] !== '' && !(Array.isArray(r[k]) && !r[k].length)).map(k => [k, r[k]]))),
  };
  config.teamTemplates = [...list.filter(t => t !== old), template];
  return template;
}

export const builtinRoleKeys = BUILTIN_ROLE_PRESETS.map(p => p.key);
