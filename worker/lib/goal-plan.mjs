// "I want ..." in, a short list of tasks out: an AI on the main computer reads the project and splits the goal
// between the roles that exist. Nothing is handed out until the person has seen the list.
import { askInProject } from './advice.mjs';
import { scrub } from './feedback.mjs';
import { isGmRole, plainNote } from './ai-review.mjs';
import { isLeadRole } from './roles.mjs';
import { readJsonSafe } from './state.mjs';

const ANSWER_FILE = '.fleet-plan.json';
const MAX_TASKS = 8;

export const workRoles = roles => {
  const seen = new Set();
  return roles.filter(r => !isLeadRole(r) && !isGmRole(r) && !seen.has(r.id) && seen.add(r.id));
};

export function buildGoalPrompt({ goal, repo, branch, roles, open = [] }) {
  return [
    `你是 soloyard 主控电脑上的 AI。用户想在项目 ${repo} 里做到一件事，请拆成几条能直接派给其他 AI 的任务。用户不一定懂技术。`,
    `用户的目标：${goal}`,
    `当前文件夹是项目 ${branch} 分支的一份拷贝，先看看里面已经有什么，别重复做。`,
    open.length ? `已经在做或排着队的任务，不要重复：${open.map(t => `#${t.id} ${t.title}`).join('；').slice(0, 1500)}` : '',
    '规矩：只看不改；不提交、不推送、不装软件、不登录、不访问别的电脑。',
    `可以派的岗位：${roles.map(r => `${r.id}（${[r.aliases?.[0], r.does, r.doesNot, r.allowedScope && `只能改 ${r.allowedScope}`].filter(Boolean).join('，')}）`).join('；')}`,
    '要改的文件得在那个岗位能改的范围里，不在就换岗位，或者把结果放到它能改的文件夹。',
    `能一条做完就只写一条，最多 ${MAX_TASKS} 条。会改到同一处的、有先后的，用 after 写清要等第几条。同类的小事合在一条里，来回派也要花时间。`,
    '不要替用户决定花钱、公开发布、删数据、放宽权限；要用到这些的写进 ask。',
    `把结果写进当前文件夹的 ${ANSWER_FILE}：`,
    '{ "summary": "一两句大白话说打算怎么做", "tasks": [{ "title": "做什么，30 字以内", "role": "上面的岗位代号", "done": "怎样算做好，写能检查的结果，200 字以内", "files": ["预计改动的相对路径或目录，可选"], "verify": "验收命令或检查方式（如 npm test），可选", "after": [1] }], "ask": ["一定要用户先定的事，没有就留空，最多 3 条"] }',
  ].filter(Boolean).join('\n');
}

// Marks such as [review:…] are ours to set.
const text = (v, max) => scrub(String(v ?? '').replace(/\[(options|review):[^\]]*\]/g, ' ').replace(/[\s|；]+/g, ' ').trim().slice(0, max));

function cleanWorkPaths(rawFiles) {
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const p = String(item ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p || p.length > 160) continue;
    if (p.startsWith('/') || p.includes('..') || /^[a-zA-Z]:/.test(p) || /[\0-\x1f\x7f]/.test(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 8) break;
  }
  return out;
}

// Whatever comes back, only known roles and earlier tasks to wait for get through.
export function readGoalPlan(raw, { roles = [] } = {}) {
  const tasks = [];
  const place = new Map();
  for (const [i, t] of (Array.isArray(raw?.tasks) ? raw.tasks : []).entries()) {
    const title = text(t?.title, 60);
    if (!title || tasks.length >= MAX_TASKS) continue;
    place.set(i + 1, tasks.length + 1);
    const workPaths = cleanWorkPaths(t?.files);
    const verify = text(t?.verify, 120);
    const baseNote = plainNote(text(t.done, 400), 400);
    const note = verify && !baseNote.includes(verify)
      ? plainNote([baseNote, `验证：${verify}`].filter(Boolean).join('；'), 500)
      : baseNote;
    tasks.push({
      title,
      note,
      role: roles.some(r => r.id === t.role) ? t.role : '',
      after: [...new Set((Array.isArray(t.after) ? t.after : []).map(Number).filter(n => n <= i && place.has(n)).map(n => place.get(n)))],
      ...(workPaths.length ? { workPaths } : {}),
      ...(verify ? { verify } : {}),
    });
  }
  if (!tasks.length) return null;
  return { summary: text(raw.summary, 300), tasks, ask: (Array.isArray(raw.ask) ? raw.ask : []).map(a => text(a, 160)).filter(Boolean).slice(0, 3) };
}

export function runGoalPlan(name, { goal, repo, url = null, branch = 'dev', roles, open }, config, opts = {}) {
  return askInProject(name, {
    repo, url, branch, title: `拆任务 ${repo.split('/').pop()}`, answerFile: ANSWER_FILE, nothing: '它没有交出任务清单',
    build: () => buildGoalPrompt({ goal, repo, branch, roles, open }),
    read: file => readGoalPlan(readJsonSafe(file), { roles }),
  }, config, opts);
}
