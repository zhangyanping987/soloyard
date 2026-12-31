// Taking project settings out of one computer and into another: a plain JSON file, or straight across.
// Only settings travel. Sign-ins, tokens and folder paths belong to a computer and stay on it; code and tasks live on GitHub.
import { normalizeRepoSlug } from './config-store.mjs';

export const TRANSFER_KIND = 'agent-fleet-projects';
const ROLE_FIELDS = ['id', 'cli', 'onlyNamed', 'model', 'effort', 'aliases', 'fallbackClis', 'needs', 'testCommand', 'does', 'doesNot', 'allowedScope', 'heavy', 'slots', 'promptExtra'];
const PRESET_FIELDS = ['key', 'label', 'id', 'aliases', 'needs', 'does', 'doesNot', 'allowedScope', 'heavy', 'slots', 'promptExtra'];
const pick = (obj, fields) => Object.fromEntries(fields.filter(f => obj?.[f] !== undefined).map(f => [f, obj[f]]));

const cleanProject = p => ({
  repo: normalizeRepoSlug(p?.repo),
  ...(p.displayName ? { displayName: String(p.displayName).slice(0, 60) } : {}),
  branch: String(p.branch ?? 'dev').trim() || 'dev',
  taskSource: p.taskSource === 'github-issues' ? 'github-issues' : 'markdown-plan',
  ...(p.setupCommand?.length ? { setupCommand: [].concat(p.setupCommand).map(String) } : {}),
  ...(p.ownMerging === true ? { ownMerging: true } : {}),
  roles: (Array.isArray(p.roles) ? p.roles : []).filter(r => r?.id && r?.cli).map(r => pick(r, ROLE_FIELDS)),
});

export function exportProjects(config, repos = []) {
  const wanted = new Set(repos);
  const projects = (config?.projects ?? []).filter(p => !wanted.size || wanted.has(p.repo)).map(cleanProject);
  if (!projects.length) throw new Error('没有可以导出的项目');
  const rolePresets = (config?.rolePresets ?? []).filter(p => p?.key).map(p => pick(p, PRESET_FIELDS));
  return { kind: TRANSFER_KIND, version: 1, from: config?.pc ?? '', exportedAt: new Date().toISOString(), projects, rolePresets };
}

export function readTransferFile(input) {
  let file = input;
  if (typeof input === 'string') {
    try { file = JSON.parse(input.replace(/^\uFEFF/, '')); } catch { throw new Error('这个文件打不开，不是从 Soloyard 导出的项目文件'); }
  }
  if (file?.kind !== TRANSFER_KIND || !Array.isArray(file.projects)) throw new Error('这不是从 Soloyard 导出的项目文件');
  if (Number(file.version) > 1) throw new Error('这个文件是用更新的版本导出的，先把这台电脑更新一下再导入');
  if (!file.projects.length) throw new Error('文件里没有项目');
  if (file.projects.length > 200) throw new Error('文件里的项目太多了');
  return {
    from: String(file.from ?? ''),
    projects: file.projects.map(cleanProject),
    rolePresets: (Array.isArray(file.rolePresets) ? file.rolePresets : []).filter(p => p?.key).map(p => pick(p, PRESET_FIELDS)),
  };
}

// What would happen, before anything does. `usable` are the AI tools that computer can work with.
export function previewTransfer(projects, { existing = [], usable = [] } = {}) {
  return projects.map(p => {
    const mine = existing.find(x => x.repo === p.repo);
    const taken = new Set((mine?.roles ?? []).map(r => r.id));
    return {
      repo: p.repo,
      displayName: p.displayName ?? '',
      branch: p.branch,
      exists: Boolean(mine),
      ...(p.setupCommand?.length ? { setupCommand: p.setupCommand.join(' ') } : {}),
      roles: p.roles.map(r => ({
        id: r.id,
        cli: r.cli,
        hasCli: usable.includes(r.cli),
        taken: taken.has(r.id),
        ...(r.testCommand?.length ? { testCommand: [].concat(r.testCommand).join(' ') } : {}),
        ...(r.promptExtra ? { promptExtra: String(r.promptExtra) } : {}),
      })),
    };
  });
}

// A file can come from anybody, and these commands run on this computer by themselves. They only come along when the person said so.
export function withoutCommands(project) {
  const { setupCommand: _setup, ...rest } = project;
  return { ...rest, roles: project.roles.map(({ testCommand: _test, ...r }) => r) };
}

// `tools` maps a role to the AI tool it should use there; an empty string leaves the role out.
export function rolesFor(project, { usable = [], tools = {} } = {}) {
  const missing = [];
  const roles = [];
  for (const r of project.roles) {
    const cli = Object.hasOwn(tools ?? {}, r.id) ? String(tools[r.id] ?? '') : r.cli;
    if (!cli) continue;
    if (!usable.includes(cli)) missing.push(`${r.id}（${cli}）`);
    roles.push({ ...r, cli, ...(r.fallbackClis ? { fallbackClis: r.fallbackClis.filter(c => usable.includes(c)) } : {}), ...(cli !== r.cli ? { model: '', effort: '' } : {}) });
  }
  if (missing.length) throw new Error(`那台电脑上没有这些岗位要用的 AI 工具：${missing.join('、')}。换一个工具，或者先不要这个岗位`);
  return roles;
}

export const usableClis = doctor => (doctor?.clis ?? []).filter(c => c.installed && !c.disabled).map(c => c.name);
