// Tamper-resistant handover envelope (.worker-envelope.json) & Proof of Work card generator.
// Generated ONLY by the outer worker runner AFTER the CLI subprocess terminates.
import crypto from 'node:crypto';
import { SCHEMA_VERSION, formatUtcIso } from './state.mjs';

export const ENVELOPE_FILENAME = '.worker-envelope.json';
export const VALID_STATUSES = ['done', 'partial', 'blocked', 'env_error', 'aborted', 'asked', 'quota_wait'];

function stableSortValue(value) {
  if (Array.isArray(value)) return value.map(stableSortValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSortValue(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalEnvelopePayload(envelope) {
  if (!envelope || typeof envelope !== 'object') return '{}';
  const copy = { ...envelope };
  delete copy.signature;
  return JSON.stringify(stableSortValue(copy));
}

export function signEnvelope(envelope, secret) {
  if (!secret) throw new Error('Missing HMAC secret for envelope signing');
  const digest = crypto
    .createHmac('sha256', String(secret))
    .update(canonicalEnvelopePayload(envelope))
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyEnvelopeSignature(envelope, secret) {
  if (!secret) return { ok: false, reason: 'missing_secret' };
  const sig = typeof envelope?.signature === 'string' ? envelope.signature.trim() : '';
  if (!sig.startsWith('sha256=')) return { ok: false, reason: 'missing_or_malformed_signature' };
  const expected = signEnvelope(envelope, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

export function buildEvidenceBundle({
  touchedFiles = [],
  filesChanged = 0,
  insertions = 0,
  deletions = 0,
  localTestCmd = '',
  localTestExitCode = null,
  artifacts = [],
  skillsApplied = [],
} = {}) {
  const files = [...new Set((Array.isArray(touchedFiles) ? touchedFiles : []).map(String).filter(Boolean))].slice(0, 30);
  const count = Number(filesChanged || files.length || 0);
  const ins = Number(insertions || 0);
  const del = Number(deletions || 0);
  return {
    files,
    filesChanged: count,
    insertions: ins,
    deletions: del,
    diffSummary: `${count} files (+${ins} / -${del})`,
    testCmd: String(localTestCmd ?? ''),
    testExitCode: localTestExitCode === undefined ? null : localTestExitCode,
    artifacts: (Array.isArray(artifacts) ? artifacts : []).slice(0, 20),
    skillsApplied: [...new Set((Array.isArray(skillsApplied) ? skillsApplied : []).map(String).filter(Boolean))].slice(0, 10),
  };
}

export function formatEvidenceForReview(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  const files = Array.isArray(evidence.files) ? evidence.files : [];
  const totalFiles = Number(evidence.filesChanged || files.length || 0);
  const testStatus = evidence.testExitCode === 0
    ? '通过'
    : evidence.testExitCode == null
      ? '未配置'
      : `未通过 (exit ${evidence.testExitCode})`;
  const lines = ['## 交付证据包'];
  if (evidence.diffSummary) lines.push(`- 改动摘要：${evidence.diffSummary}`);
  if (files.length > 0) {
    const shown = files.slice(0, 15).join('、');
    lines.push(`- 改动文件：${shown}${totalFiles > 15 ? `…等共 ${totalFiles} 个` : ''}`);
  }
  lines.push(`- 本地测试：${testStatus}${evidence.testCmd ? `（\`${evidence.testCmd}\`）` : ''}`);
  if (Array.isArray(evidence.artifacts) && evidence.artifacts.length > 0) {
    lines.push(`- 产物：${evidence.artifacts.map(a => (typeof a === 'string' ? a : a?.path)).filter(Boolean).join('、')}`);
  }
  if (Array.isArray(evidence.skillsApplied) && evidence.skillsApplied.length > 0) {
    lines.push(`- 适用检查清单（Skills）：${evidence.skillsApplied.join('、')}`);
  }
  return lines.join('\n');
}

export function buildEnvelope({
  runId,
  task,
  epoch,
  status,
  role,
  pc,
  cli,
  model = 'default',
  effort = '',
  baseDevSha = '',
  startedAt,
  finishedAt = formatUtcIso(),
  filesChanged = 0,
  insertions = 0,
  deletions = 0,
  localTestCmd = '',
  localTestExitCode = null,
  headline = '',
  summary = '',
  risks = [],
  logTail = '',
  artifacts = [],
  evidence = null,
  taskSource = 'markdown-plan',
  title = '',
}) {
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`Invalid envelope status: ${status}`);
  }
  const envelope = {
    schemaVersion: SCHEMA_VERSION,
    runId: String(runId),
    task: Number(task),
    epoch: Number(epoch),
    status,
    role: String(role),
    pc: String(pc),
    cli: String(cli),
    model: String(model),
    ...(String(effort ?? '').trim() ? { effort: String(effort).trim() } : {}),
    baseDevSha: String(baseDevSha),
    startedAt: String(startedAt),
    finishedAt: String(finishedAt),
    filesChanged: Number(filesChanged),
    insertions: Number(insertions),
    deletions: Number(deletions),
    localTestCmd: String(localTestCmd),
    localTestExitCode,
    headline: String(headline).slice(0, 200),
    summary: String(summary).slice(0, 2000),
    risks: Array.isArray(risks) ? risks.slice(0, 20).map(String) : [],
    logTail: String(logTail).slice(-3000),
    artifacts: Array.isArray(artifacts) ? artifacts.slice(0, 50) : [],
  };
  // What was asked for: the number alone does not tell whether the row still means the same task.
  if (title) envelope.title = String(title);
  if (taskSource !== 'markdown-plan') envelope.taskSource = String(taskSource);
  if (evidence && typeof evidence === 'object') {
    envelope.evidence = buildEvidenceBundle(evidence);
  }
  return envelope;
}

export function durationText(startedAt, finishedAt) {
  const ms = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  if (!Number.isFinite(ms)) return '未知';
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h} 小时${m ? ` ${m} 分` : ''}`;
}

export function renderProofOfWorkMarkdown(env) {
  const labelMap = {
    done: '✅ 已完成',
    partial: '🟡 部分交付',
    blocked: '⛔ 已阻塞',
    env_error: '⚠️ 环境故障',
    aborted: '⏹ 已中断',
  };
  const lines = [
    `### 工作证明（Proof of Work）— 任务 #${env.task}`,
    '',
    `- **状态**：${labelMap[env.status] ?? env.status}`,
    `- **执行**：\`${env.role}\` @ \`${env.pc}\`（CLI: \`${env.cli}\` / 模型: \`${env.model}\`）`,
    `- **耗时**：${durationText(env.startedAt, env.finishedAt)}（runId: \`${env.runId}\`，epoch: \`${env.epoch}\`）`,
    `- **改动**：${env.filesChanged} 个文件（+${env.insertions} / -${env.deletions}）`,
  ];
  if (env.localTestCmd || env.localTestExitCode !== null) {
    const testBadge = env.localTestExitCode === 0 ? '通过 (0)' : `失败 (${env.localTestExitCode})`;
    lines.push(`- **本地测试**：${testBadge}${env.localTestCmd ? ` · \`${env.localTestCmd}\`` : ''}`);
  }
  if (env.summary) {
    lines.push('', `**摘要**：${env.summary}`);
  }
  if (env.artifacts?.length) {
    lines.push('', '**产物清单**：');
    for (const art of env.artifacts) {
      lines.push(`- \`${typeof art === 'string' ? art : art.path}\``);
    }
  }
  if (env.risks?.length) {
    lines.push('', '**风险提示**：');
    for (const r of env.risks) lines.push(`- ${r}`);
  }
  return lines.join('\n');
}

const OPENING_CHATTER_RE = /^(?:(?:好的|明白|收到)[，,。！!\s]*)?(?:我先|先|首先|下面先)(?:核对|检查|查看|确认|看一眼|读一下|看一下|定位).*(?:仓库|目录|分支|环境|身份|现状|文件|惯例|路径)/;

// What an AI says ends up on GitHub; where the files lie on this computer does not belong there.
export function withoutLocalPaths(text, folders = []) {
  let out = String(text ?? '').replace(/\[([^\]\n]+)\]\(file:[^)\n]*\)/g, '$1');
  for (const f of folders.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const v of new Set([f, f.replace(/\\/g, '/'), f.replace(/\\/g, '\\\\')])) {
      out = out.replaceAll(`file://${v}`, v).replaceAll(`${v}/`, '').replaceAll(`${v}\\`, '').replaceAll(v, '.');
    }
  }
  return out;
}

// One line for the task table: the worker's own「结果：」line, or else its report without the
// identity line, headings, and other openings every report starts with.
export function pickHeadline(text, { preferTail = false } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.replace(/^[\s>#*-]+|\*\*/g, '').trim()).filter(Boolean);
  const result = lines.filter(l => /^结果[:：]\s*\S/.test(l)).pop();
  if (result) return result.replace(/^结果[:：]\s*/, '').slice(0, 200);
  const body = lines.filter(l => (
    l.length > 6
    && !/^(```|[[{]\s*["{]|[\]}])/.test(l) // an example in the report
    && !/^我是 .*｜/.test(l)
    && !/｜(仓库|负责|不做)[:： ]/.test(l)
    && !/git remote/.test(l)
    && !OPENING_CHATTER_RE.test(l)
  ));
  return ((preferTail ? body[body.length - 1] : body[0]) ?? '').slice(0, 200);
}
