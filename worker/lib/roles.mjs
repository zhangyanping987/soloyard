import { resolveRolePolicy } from '../../templates/merge-gate.mjs';
import { clipNote } from './ai-review.mjs';
import { latestReply, MAX_QUESTIONS, QUESTION_FILE, questionsAsked } from './questions.mjs';
import { normalizeResourceMap } from './scheduler.mjs';

// Shared extensible role preset catalog, red lines, and prompt builder
// aligned with the 4-tier collaboration hierarchy:
// Boss (User) -> General Manager (GM / Chief Architect) -> Project Lead -> Specialists (dev, frontend, art, research, qa)

export const SHARED_RED_LINES = [
  '不直接推送 main/默认分支，不强推；未获明确许可不合并 PR。',
  '不提交密钥、Token、客户数据或个人隐私配置；改动正式数据前先备份。',
  '不删测试，不改测试凑通过；没做成的不说成做成了，没测过的如实写「未测」。',
  '不清楚就停下说明，不瞎猜；不绕过沙箱或电脑安全权限限制。',
];

export const BUILTIN_ROLE_PRESETS = [
  {
    key: 'lead',
    label: '项目负责人',
    id: 'lead',
    aliases: ['项目负责人', '负责人', '主控'],
    does: '定方案、拆任务、写验收标准、验收成果与安排返工',
    doesNot: '不直接改业务代码，不擅自合并 main 或替老板做商业/花钱决定',
    allowedScope: 'docs/**（不含 docs/tasks/ 与 docs/lead.md；任务派发通过控制台/MCP 写入 plan.md）',
    heavy: false,
    promptExtra: '先想清楚再派活，验收只认证据；发现涉及跨项目架构/调度/权限变更时先上报总经理。',
  },
  {
    key: 'gm',
    label: '总经理',
    id: 'gm',
    aliases: ['总经理'],
    does: '验收负责人拿不准的任务，管整体架构和共用规则',
    doesNot: '不直接改业务代码；花钱、新方向、合并 main、挑图和放宽权限交给用户定',
    allowedScope: 'docs/**',
    heavy: false,
    promptExtra: '只看负责人交上来的事；能定的直接定，定不了的说清楚后交给用户。',
  },
  {
    key: 'dev',
    label: '开发工程师',
    id: 'dev-1',
    aliases: ['开发工程师1', '工程师1', '后端'],
    does: '核心功能开发、Bug 修复与配套单元测试',
    doesNot: '不改方案文档、不碰保护路径与美术目录、不绕过测试',
    heavy: false,
    promptExtra: '先看懂再动手，改动小而精准，改完自己跑测试并汇报真实结果。',
  },
  {
    key: 'frontend',
    label: '前端 / UI',
    id: 'frontend-1',
    aliases: ['前端', 'UI'],
    does: '页面布局、交互体验、深浅色主题与前端自测',
    doesNot: '不破坏现有 API 契约、不改后端鉴权与门禁脚本',
    heavy: false,
    promptExtra: '注重交互清晰、响应布局与深浅色主题适配，避免破坏现有交互。',
  },
  {
    key: 'art',
    label: '美术设计师',
    id: 'art-1',
    aliases: ['美术设计师', '美术', '绘图'],
    needs: ['gpu', 'comfyui'],
    does: '按任务要求生成并提交图片/视频样张与说明.md',
    doesNot: '不修改业务代码、不覆盖或删除历史素材',
    allowedScope: 'art/samples/**',
    heavy: true,
    promptExtra: '仅在 art/samples/ 目录新增 PNG/MP4 素材与说明.md，不要修改代码文件。',
  },
  {
    key: 'writer',
    label: '内容运营',
    id: 'writer-1',
    aliases: ['内容运营', '文案', '运营'],
    does: '写文案、公众号和短视频脚本、商品介绍、邮件和用户答复的草稿',
    doesNot: '不改代码、不替用户对外发布或回复、不编造数据和用户评价',
    allowedScope: 'content/**, docs/**, README*',
    heavy: false,
    promptExtra: '写给普通人看，先说好处再说细节；拿不准的事实标「待核实」，要发出去的内容留给用户自己发。',
  },
  {
    key: 'research',
    label: '研究员',
    id: 'researcher-1',
    aliases: ['研究员1', '研究员', '调研'],
    does: '资料调研、竞品与方案对比、数据核验及结构化报告',
    doesNot: '不改生产代码、不编造未核实的来源或数据',
    allowedScope: 'results/**, docs/**',
    heavy: false,
    promptExtra: '引用资料尽量附上来源网址与原文依据，没核实过的数据明确标注「待核实」。',
  },
  {
    key: 'qa',
    label: '测试验收',
    id: 'qa-1',
    aliases: ['测试', 'QA'],
    does: '补充边界条件与回归测试、输出真实通过/失败验收报告',
    doesNot: '不删测试、不改测试凑通过、不越权改产品需求',
    allowedScope: 'tests/**, docs/**',
    heavy: false,
    promptExtra: '重点覆盖边界条件、异常输入与回归场景，没亲自跑过的项如实写「未测」。',
  },
];

export function listRolePresets(customPresets = []) {
  const byKey = new Map();
  for (const preset of BUILTIN_ROLE_PRESETS) {
    byKey.set(preset.key, { ...preset });
  }
  if (Array.isArray(customPresets)) {
    for (const raw of customPresets) {
      const key = String(raw?.key ?? '').trim().toLowerCase();
      const id = String(raw?.id ?? key).trim();
      const label = String(raw?.label ?? id).trim();
      if (!key || !id || !label) continue;
      byKey.set(key, {
        key,
        label,
        id,
        ...(Array.isArray(raw.aliases) ? { aliases: raw.aliases.map(String).filter(Boolean) } : {}),
        ...(Array.isArray(raw.needs) ? { needs: raw.needs.map(String).filter(Boolean) } : {}),
        ...(raw.does ? { does: String(raw.does) } : {}),
        ...(raw.doesNot ? { doesNot: String(raw.doesNot) } : {}),
        ...(raw.allowedScope ? { allowedScope: String(raw.allowedScope) } : {}),
        ...(raw.heavy !== undefined ? { heavy: Boolean(raw.heavy) } : {}),
        ...(Object.keys(normalizeResourceMap(raw.slots)).length ? { slots: normalizeResourceMap(raw.slots) } : {}),
        ...(raw.promptExtra ? { promptExtra: String(raw.promptExtra) } : {}),
        custom: true,
      });
    }
  }
  return [...byKey.values()];
}

export function isLeadRole(role) {
  if (!role || typeof role !== 'object') return false;
  if (role.id === 'lead' || role.key === 'lead') return true;
  return Array.isArray(role.aliases) && role.aliases.some(a => /负责人|主控/.test(String(a)));
}

// Session name shared by every CLI: `<project><task id> <what to do>`, about 20 characters.
// A long repository name must not crowd out the task text, so at least 10 characters of it are kept.
export function buildSessionTitle(project, task) {
  const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const short = clean(project?.displayName) || clean(project?.repo).split('/').pop() || 'task';
  const head = [...`${short}${task?.id ?? ''} `];
  const what = [...clean(task?.title)].slice(0, Math.max(10, 20 - head.length));
  return (head.join('') + what.join('')).trim();
}

// Most CLIs name a session after the start of its prompt. Some take the first 48 characters rather
// than the first line, so the title line is padded to keep the instructions out of the name.
export function withSessionTitle(title, prompt) {
  return `${title.padEnd(48)}\n\n${prompt}`;
}

const listed = list => `${list.slice(0, 12).join('、')}${list.length > 12 ? ` 等 ${list.length} 条` : ''}`;

// What the merge will refuse, said before the work starts. `policy` is the one on the target branch.
export function describeLimits(policy, roleId) {
  const own = resolveRolePolicy(policy?.roles, roleId) ?? {};
  const lines = [
    own.allowedPaths?.length ? `只能改这些路径：${listed(own.allowedPaths)}` : '',
    policy?.protectedPaths?.length ? `不能碰：${listed(policy.protectedPaths)}` : '',
    own.addOnly ? '只能新增文件，不能改或删已有的。' : '',
    own.allowedExtensions?.length ? `只能交这些类型的文件：${listed(own.allowedExtensions)}${own.allowedExactNames?.length ? `（另外可以有 ${listed(own.allowedExactNames)}）` : ''}` : '',
    own.forbiddenExtensions?.length ? `不能交这些类型的文件：${listed(own.forbiddenExtensions)}` : '',
  ].filter(Boolean);
  if (!lines.length) return '';
  return ['## 这个岗位能改什么（合并时系统按这个检查，不合的整份不合并）', ...lines, '交回前自己核对一遍改过的文件。非改范围外的不可，用提问的办法问负责人，不要硬改。'].join('\n');
}

export function buildRolePrompt({
  role,
  project,
  task,
  specPath,
  guideFiles = [],
  pc = 'local',
  cli = '',
  intervention = '',
  unattended = true,
  resumed = {},
  setupFailed = '',
  limits = '',
  memory = '',
  skills = '',
} = {}) {
  const roleId = String(role?.id ?? 'worker').trim();
  const modelLabel = cli || role?.cli || 'AI';
  const taskNote = clipNote(task?.note, 500, 900);
  const reply = latestReply(task?.note);
  const canAsk = questionsAsked(task?.note) < MAX_QUESTIONS;
  const interveneText = String(intervention ?? '').trim().slice(0, 2000);
  const doesText = String(role?.does ?? '').trim();
  const doesNotText = String(role?.doesNot ?? '').trim();
  const scopeText = String(role?.allowedScope ?? '').trim();

  return [
    `Repository: ${project.repo}`,
    `Task #${task.id}: ${task.title}`,
    taskNote ? `Task note: ${taskNote}` : '',
    reply ? `## ${reply.kind === '回答' ? '你上次的提问有回答了，照这个接着做' : reply.kind === '自动续做' ? '上次的成果没能合并，这次要改的是' : '上次做的被打回，要改的是'}\n${reply.text.slice(0, 900)}` : '',
    resumed.session ? '这是接着你上次的会话。任务表可能更新过，以这里写的为准，已经弄清楚的不用重头再查。' : '',
    setupFailed ? `开工前的准备命令没跑成，需要的话先把它弄好。命令和输出末尾：${setupFailed}` : '',
    resumed.conflicts?.length || resumed.kept?.length ? [
      `## 上次的改动和刚合并的改动冲突了，先合好再继续`,
      resumed.conflicts?.length ? `这些文件里留着冲突标记（<<<<<<<、=======、>>>>>>>），两边的改动都要保留，合好后把标记删干净，有标记交不上去：${resumed.conflicts.join('、')}` : '',
      resumed.kept?.length ? `这些文件没法合（图片等），现在留的是项目里的最新版本，需要的话从上次的版本取：${resumed.kept.join('、')}` : '',
      resumed.sha ? `上次的成果在提交 ${resumed.sha}，看原样用 git show ${resumed.sha}:文件路径。` : '',
    ].filter(Boolean).join('\n') : resumed.files ? '你上次没合并的改动已经放回当前文件夹，接着改就行。' : resumed.session ? '当前文件夹是项目的最新版本；你上次的改动如果没在里面，就是没合并，要重新加上。' : '',
    interveneText ? `## User / External AI Intervention Instruction (HIGHEST PRIORITY):\n${interveneText}` : '',
    `你是 ${roleId}（${modelLabel}），运行在 ${pc}。开始前先核对当前目录仓库为 ${project.repo}，并在第一行报身份：「我是 ${roleId}（模型名）｜仓库 ${project.repo}｜负责：${doesText || '按任务完成'}｜不做：${doesNotText || '不越界修改'}」。`,
    doesText ? `负责：${doesText}` : '',
    doesNotText ? `不做：${doesNotText}` : '',
    scopeText ? `可改范围参考：${scopeText}` : '',
    '办法自己定（有更好方案可采用并在摘要说明原因），但任务结果、红线、测试条件和验收标准不能改。',
    guideFiles.length ? `First read repository guidelines in: ${guideFiles.join(', ')}.` : '',
    memory,
    limits,
    specPath ? `Read specification in ${specPath} (if present) and complete the task strictly inside the current directory.` : '',
    skills,
    '## 红线',
    ...SHARED_RED_LINES.map((line, i) => `${i + 1}. ${line}`),
    'Do NOT run git commit or git push (the worker commits and hands over your changes), do NOT touch plan.md, .github/, .agent-fleet/, or docs/tasks/.',
    unattended && canAsk
      ? [
        '没人在旁边看着。先自己查文件、按常规做法定，小事不要问。',
        `只有答案会改变结果、自己又查不到时（要求互相矛盾、缺必要信息、要改架构或正式数据），才提问：把问题写进当前文件夹的 ${QUESTION_FILE}，然后马上停下，会有人回答，你再接着做。不要一边提问一边按猜的做完。格式：`,
        '{ "question": "一个问题，大白话，说清为什么要定", "options": ["推荐的放第一个", "另一个"], "tried": "已经查过哪里" }',
        '不是缺决定、而是换 3 种办法仍做不成的，说明阻塞原因和已尝试的做法；没测过的项如实写「未测」。',
      ].join('\n')
      : unattended
        ? '当前没人在场，不能提问；要求不清楚、换 3 种办法仍失败或需要改架构/正式数据时，请说明阻塞原因和已尝试的做法；没测过的项如实写「未测」。'
        : '',
    'Run the relevant tests before finishing and summarize changes, test results, and any risks.',
    '回话的最后单独写一行「结果：……」，用一句大白话说清做成了什么、测试过没过；这行会给用户看，不要写套话。',
    role?.promptExtra ?? '',
  ].filter(Boolean).join('\n');
}
