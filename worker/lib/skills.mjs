// Pure-data reusable Skills / acceptance checklists (zero executable code).
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from './state.mjs';

const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_CHECKLIST_ITEMS = 10;
const MAX_ITEM_LEN = 160;
const MAX_MATCHED_SKILLS = 3;

export const BUILTIN_SKILLS = Object.freeze([
  Object.freeze({
    id: 'code-tests',
    label: '代码与回归测试',
    matchRoles: Object.freeze(['dev', 'dev-1', 'dev-2', 'backend', 'coder', 'fullstack']),
    matchTags: Object.freeze(['code', 'backend', 'api', 'bug', 'fix', 'test']),
    checklist: Object.freeze([
      '改动前先读相关测试和现有接口契约，避免破坏外部调用',
      '核心分支与边界异常必须补齐自动化单测',
      '交付前运行项目测试与静态检查，未测项必须如实写「未测」',
    ]),
  }),
  Object.freeze({
    id: 'frontend-visual',
    label: '前端界面与视觉验收',
    matchRoles: Object.freeze(['ui', 'frontend', 'web', 'design']),
    matchTags: Object.freeze(['ui', 'web', 'css', 'frontend', 'page', 'drawer', 'modal']),
    checklist: Object.freeze([
      '避免引入未声明的全局变量或与其他脚本重名的顶层 const/let',
      '检查空状态、错误态、窄屏/移动端布局与无障碍标签',
      '尽量附上截图或在摘要说明页面实测路径',
    ]),
  }),
  Object.freeze({
    id: 'unity-build',
    label: 'Unity 场景与资源规范',
    matchRoles: Object.freeze(['unity', 'game', 'artist']),
    matchTags: Object.freeze(['unity', 'scene', 'prefab', 'shader', '3d']),
    checklist: Object.freeze([
      '检查大文件/图片是否已纳入 Git LFS 规则',
      '核对脚本编译零报错，勿提交临时 Library/Temp 产物',
      '在摘要中列清修改的 Scene/Prefab 路径与影响范围',
    ]),
  }),
  Object.freeze({
    id: 'docs-sync',
    label: '文档与接口同步',
    matchRoles: Object.freeze(['docs', 'lead', 'gm']),
    matchTags: Object.freeze(['doc', 'docs', 'readme', 'guide', 'spec', 'plan']),
    checklist: Object.freeze([
      '确保文档中的命令、参数、端口与当前代码实现完全一致',
      '严禁在公开或仓库文档中写入真实主机名、私网 IP、个人域名或密钥',
    ]),
  }),
]);

function normalizeStringList(value, { lower = false, max = 24, maxLen = 64 } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    let s = item.trim();
    if (!s) continue;
    if (s.length > maxLen) s = s.slice(0, maxLen);
    out.push(lower ? s.toLowerCase() : s);
    if (out.length >= max) break;
  }
  return [...new Set(out)];
}

// Strictly pure data: strips any unknown/executable fields (exec, command, script, run, hook, ...).
export function sanitizeSkill(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? '').trim().toLowerCase();
  if (!SKILL_ID_RE.test(id)) return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 64) : id;
  const checklist = normalizeStringList(raw.checklist, { max: MAX_CHECKLIST_ITEMS, maxLen: MAX_ITEM_LEN });
  if (checklist.length === 0) return null;
  const matchRoles = normalizeStringList(raw.matchRoles, { lower: true });
  const matchTags = normalizeStringList(raw.matchTags, { lower: true });
  return { id, label, matchRoles, matchTags, checklist };
}

export function loadReusableSkills(config = {}, { baseDir = process.cwd() } = {}) {
  const byId = new Map();
  for (const builtin of BUILTIN_SKILLS) {
    const clean = sanitizeSkill(builtin);
    if (clean) byId.set(clean.id, clean);
  }

  const applyEntry = raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const rawId = String(raw.id ?? '').trim().toLowerCase();
    if (raw.enabled === false && SKILL_ID_RE.test(rawId)) {
      byId.delete(rawId);
      return;
    }
    const clean = sanitizeSkill(raw);
    if (clean) byId.set(clean.id, clean);
  };

  if (Array.isArray(config?.skills)) {
    for (const entry of config.skills) applyEntry(entry);
  }

  if (typeof config?.skillsDir === 'string' && config.skillsDir.trim()) {
    const dir = path.isAbsolute(config.skillsDir)
      ? config.skillsDir
      : path.resolve(baseDir, config.skillsDir);
    if (fs.existsSync(dir)) {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { entries = []; }
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.json')) continue;
        const parsed = readJsonSafe(path.join(dir, e.name), null);
        if (Array.isArray(parsed)) {
          for (const item of parsed) applyEntry(item);
        } else {
          applyEntry(parsed);
        }
      }
    }
  }

  return [...byId.values()];
}

function collectTokens(values = []) {
  const set = new Set();
  for (const v of values) {
    if (v == null) continue;
    const s = String(v).trim().toLowerCase();
    if (!s) continue;
    set.add(s);
    for (const tok of s.split(/[^a-z0-9\u4e00-\u9fa5_-]+/).filter(Boolean)) {
      set.add(tok);
    }
  }
  return set;
}

export function matchSkillsForTask({ skills = BUILTIN_SKILLS, role = null, task = null } = {}) {
  const list = Array.isArray(skills) ? skills : BUILTIN_SKILLS;
  const explicitIds = new Set(
    [...(Array.isArray(task?.skills) ? task.skills : []), ...(Array.isArray(role?.skills) ? role.skills : [])]
      .map(s => String(s ?? '').trim().toLowerCase())
      .filter(Boolean)
  );
  const roleTokens = collectTokens([
    role?.id,
    role?.key,
    ...(Array.isArray(role?.aliases) ? role.aliases : []),
  ]);
  const tagTokens = collectTokens([
    ...(Array.isArray(role?.needs) ? role.needs : []),
    ...(Array.isArray(task?.needs) ? task.needs : []),
    task?.title,
    task?.note,
  ]);

  const explicit = [];
  const byRole = [];
  const byTag = [];
  for (const skill of list) {
    const clean = sanitizeSkill(skill);
    if (!clean) continue;
    if (explicitIds.has(clean.id)) {
      explicit.push(clean);
    } else if (clean.matchRoles.some(r => roleTokens.has(r))) {
      byRole.push(clean);
    } else if (clean.matchTags.some(t => tagTokens.has(t))) {
      byTag.push(clean);
    }
  }

  return [...explicit, ...byRole, ...byTag].slice(0, MAX_MATCHED_SKILLS);
}

export function formatSkillsPrompt(matchedSkills = []) {
  const list = Array.isArray(matchedSkills) ? matchedSkills.filter(s => s && Array.isArray(s.checklist) && s.checklist.length) : [];
  if (list.length === 0) return '';
  const lines = ['## 执行与验收核对清单（Skills）'];
  for (const s of list) {
    lines.push(`- [${s.label}] ${s.checklist.join('；')}`);
  }
  return lines.join('\n');
}
