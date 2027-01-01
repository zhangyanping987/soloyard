#!/usr/bin/env node
// Self-contained post-merge helper copied into target repositories by `soloyard setup-repo`.
// Zero external imports. Supports:
//   --run-ci-tests --policy <policy.json>
//   --apply-verify <job result> --tests <passed|skipped> --policy <policy.json> --envelope <.worker-envelope.json>
//   --holds-claim --envelope <.worker-envelope.json>   (prints the claim's sha; exit 1: another run has the task, 3: GitHub not reachable)
//   --target-moved --policy <policy.json> --envelope <.worker-envelope.json>   (exit 1: must be tested again first)
//   --can-merge <plan.md> --envelope <.worker-envelope.json>   (exit 1: the task may not be merged any more)
//   --mark-blocked <reason> --envelope <.worker-envelope.json>
//   --update-plan <plan.md> --envelope <.worker-envelope.json>
//   --notify --envelope <.worker-envelope.json>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

function beijingStamp(iso) {
  const ms = iso ? Date.parse(iso) : Date.now();
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + 8 * 3600_000);
  return bj.toISOString().slice(0, 16).replace('T', ' ') + ' +0800';
}

function durationText(startedAt, finishedAt) {
  const ms = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  if (!Number.isFinite(ms)) return '未知';
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h} 小时${m ? ` ${m} 分` : ''}`;
}

function sanitizeCell(text, maxLen = 240) {
  return String(text ?? '')
    .replace(/\|/g, '／')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

// Only as a statement of its own: “尚未验收通过”, “验收通过？” or “等 3 验收通过” accept nothing. Same line as in the worker's plan reader.
const ACCEPTED_MARK_RE = /(?:^|[；;。，,|（(])\s*(?:(?:已经?|整批|二次|负责人|总经理|用户)(?:\s*AI)?\s*[:：]?\s*)*验收通过了?(?=\s*(?:$|\d{4}-\d|[；;。，,、|（()）：:!！]))(?!\s*[，,、：:。!！（(]?\s*(?:[^；;。|，,\d]{0,2}[?？]|[^；;。|，,\d]{0,3}吗|(?:待|等|需)[^；;。|，,）)]{0,10}(?:确认|确定|复核|核实|拍板)|(?:未|尚未|暂未|还没有?)(?:确认|确定)))/;
const isAccepted = note => ACCEPTED_MARK_RE.test(note);
// Spaces, quotes and sentence marks may be tidied up while an AI works. Anything else is part of what is asked:
// “x > 10” and “x < 10” are two tasks, and so are 1.5 and 15.
const words = title => String(title ?? '').trim().normalize('NFKC').replaceAll('\\|', '|').toLowerCase()
  .replace(/\s+|\*\*|[`"'“”‘’「」『』《》、。…]|(?<!\d)[,;:.]|[,;:.](?!\d)|[!?]+$/gu, '');

// Why this task may not be merged or marked any more, or '' when it may.
// A person can drop or accept a task while an AI is still working on it; the late result must not undo that.
export function planRefusal(planText, envelope) {
  if (envelope?.taskSource === 'github-issues') return '';
  const rows = planText.split(/\r?\n/).map(l => l.trim().split(/(?<!\\)\|/))
    .filter(p => p.length >= 6 && p[0] === '' && Number(p[1].trim()) === Number(envelope?.task));
  if (rows.length === 0) return '任务表里没有这个任务了，没有合并';
  if (rows.length > 1) return '任务表里有两行是同一个编号，分不清是哪个，没有合并';
  const [row] = rows;
  if (envelope.title && words(row[2]) !== words(envelope.title)) return '做的时候任务换了内容，这份成果是按原来的要求做的，没有合并';
  if (row[4].trim() === '放弃') return '这个任务已经放弃，没有合并';
  if (row[4].trim() === '已做' && isAccepted(row.slice(5).join('|'))) return '这个任务已经验收通过，没有再合并';
  return '';
}

// Work that only needs the AI to try again goes back to it by itself, this often since a person or a reviewer last spoke.
const RETRY_LIMIT = 2;

export function retriesSinceReply(note) {
  const text = String(note ?? '');
  const from = [...text.matchAll(/(?:打回|回答) \d{4}-/g)].pop()?.index ?? 0;
  return (text.slice(from).match(/自动续做 \d{4}-/g) ?? []).length;
}

// Text from an AI, a file name or a test must not pass for a step of the record.
const unmarked = text => String(text ?? '').replace(/(打回|回答|提问|自动续做|不做了|放回|换人|要用户定|负责人拿不准|待复核(?: (?:lead|gm))?)(?=：|\s*\d{4}-)/g, '$1 -').replaceAll('验收通过', '自查通过');
// A clause that is nothing but an order would count, even inside the record (see systemText in the worker).
const noOrders = text => String(text ?? '').replace(/(^|[；;。，,|]\s*)((?:等 ?\d|(?:改|换|现)?由[^，,；;。|]{1,14}?做|并行[A-Z]|(?:节点|node|需|needs|占|slots)\s*[:：]|用户当面叫)[^；;。，,|]*)/g,
  (all, before, order) => before + order.replace(/^等 ?/, '等第').replace(/由/, '经').replace(/^并行/, '并行-').replace(/\s*[:：]/, ' ').replace('用户当面叫', '当面叫'));
// Words that steer who does a task and when are broken up too (plainNote in the worker does the same).
const inert = (text, max) => unmarked(sanitizeCell(text, max)).replace(/[；;]/g, '，').replace(/要用户定|负责人拿不准|用户当面叫|待复核/g, '')
  .replace(/等 ?(?=\d)/g, '等第').replace(/并行(?=[A-Z])/g, '并行-').replace(/由(?=[^，,；;。|]{1,40}?做)/g, '经').replace(/(需|占|节点|needs|slots|node)\s*[:：]/gi, '$1 ');

export function updatePlanRow(planText, envelope) {
  const taskId = Number(envelope?.task);
  if (!Number.isInteger(taskId) || taskId <= 0) return { changed: false, text: planText };
  if (envelope.taskSource === 'github-issues' || planRefusal(planText, envelope)) return { changed: false, text: planText };

  const statusMap = {
    done: '已做',
    partial: '已做',
    blocked: '阻塞',
  };
  let nextState = statusMap[envelope.status];
  if (!nextState) return { changed: false, text: planText };

  const prefix = envelope.status === 'partial' ? '部分：' : envelope.status === 'blocked' ? '阻塞：' : '';
  const stamp = beijingStamp(envelope.finishedAt);
  const dur = durationText(envelope.startedAt, envelope.finishedAt);
  const doer = sanitizeCell(`${envelope.role}@${envelope.pc}（${envelope.cli}）`, 60);
  // Only a reviewer may write the acceptance mark; a worker's own summary must not count as one.
  const summary = noOrders(unmarked(sanitizeCell(envelope.headline || envelope.summary, 200)));
  const done = `执行：${doer}，完成 ${stamp}（用时 ${dur}）`;
  const retry = envelope.status === 'blocked' && envelope.retry?.why ? envelope.retry : null;
  let sentBack = false;
  const added = oldNote => {
    if (!retry) return `${done}${summary ? `，${prefix}${summary}` : prefix ? `，${prefix}待处理` : ''}`;
    if (retriesSinceReply(oldNote) >= RETRY_LIMIT) return `${done}，阻塞：${inert(retry.why, 400)}（自动改了 ${RETRY_LIMIT} 次还没好）`;
    sentBack = true;
    nextState = '未做';
    const said = noOrders(unmarked(sanitizeCell(retry.said, 160)));
    return `${done}${said ? `，${said}` : ''}；自动续做 ${beijingStamp()}：${inert(retry.why, 700)}`;
  };

  const eol = planText.includes('\r\n') ? '\r\n' : '\n';
  const lines = planText.split(/\r?\n/);
  let changed = false;

  const updated = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) return line;
    const parts = trimmed.split(/(?<!\\)\|/);
    if (parts.length < 6 || parts[0] !== '' || Number(parts[1].trim()) !== taskId) return line;
    const id = parts[1].trim();
    const title = parts[2].trim();
    const source = parts[3].trim();
    const oldNote = parts.slice(5).join('|').replace(/[| ]+$/, '').trim();
    const addition = added(oldNote);
    const nextNote = oldNote ? `${oldNote}；${addition}` : addition;
    changed = true;
    return `| ${id} | ${title} | ${source} | ${nextState} | ${nextNote} |`;
  });

  return { changed, text: updated.join(eol), ...(sentBack ? { sentBack } : {}) };
}

export function renderPrProofOfWork(env, target = process.env.TARGET_BRANCH || 'dev') {
  const statusLabel = {
    done: `✅ 已完成（已合入 ${target}，请验收）`,
    partial: `🟡 部分交付（已合入 ${target}，请验收）`,
    blocked: `⛔ 已阻塞（未合入 ${target}，请处理）`,
  }[env.status] ?? String(env.status);
  const state = env.retry && env.sentBack !== false ? `↩️ 没合入 ${target}，系统让它接着改（改两次还不行才停下来）` : statusLabel;

  const lines = [
    '执行：自动通知',
    '',
    `### 工作证明（Proof of Work）— 任务 #${env.task}`,
    '',
    `- **状态**：${state}`,
    `- **执行**：\`${env.role}\` @ \`${env.pc}\`（CLI: \`${env.cli}\` / 模型: \`${env.model ?? 'default'}\`）`,
    `- **耗时**：${durationText(env.startedAt, env.finishedAt)}（runId: \`${env.runId}\`，epoch: \`${env.epoch}\`）`,
    `- **改动**：${env.filesChanged ?? 0} 个文件（+${env.insertions ?? 0} / -${env.deletions ?? 0}）`,
  ];
  if (env.localTestCmd || (env.localTestExitCode !== null && env.localTestExitCode !== undefined)) {
    const badge = env.localTestExitCode === 0 ? '通过 (0)' : `失败 (${env.localTestExitCode})`;
    lines.push(`- **本地测试**：${badge}${env.localTestCmd ? ` · \`${env.localTestCmd}\`` : ''}`);
  }
  if (env.ciTests) {
    const text = { passed: '通过', failed: '没通过，没有合并', outdated: '通过；之后又合并了别人的改动，合在一起没有再测', skipped: '没有重跑（没配置测试命令，或设置为只看本地结果）' }[env.ciTests];
    lines.push(`- **GitHub 重跑测试**：${text ?? env.ciTests}`);
  }
  if (env.headline) lines.push(`- **结果**：${sanitizeCell(env.headline, 200)}`);
  if (env.summary) {
    lines.push('', `**摘要**：${String(env.summary).slice(0, 1200)}`);
  }
  if (env.status === 'blocked' && process.env.GITHUB_RUN_ID) {
    lines.push('', `代码保留在分支 \`blocked/${env.task}-${process.env.GITHUB_RUN_ID}\`。`);
  }
  if (Array.isArray(env.artifacts) && env.artifacts.length > 0) {
    lines.push('', '**产物清单**：');
    for (const a of env.artifacts) lines.push(`- \`${typeof a === 'string' ? a : a.path}\``);
  }
  if (Array.isArray(env.risks) && env.risks.length > 0) {
    lines.push('', '**风险提示**：');
    for (const r of env.risks) lines.push(`- ${r}`);
  }
  return lines.join('\n').replaceAll('@', '＠');
}

async function ghApi(urlPath, { method = 'GET', body = null, token, apiBase, repo } = {}) {
  const full = `${apiBase.replace(/\/$/, '')}/repos/${repo}${urlPath}`;
  let lastErr = null;
  for (const wait of [0, 3000, 10000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try {
      const res = await fetch(full, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'agent-fleet-merge-finish',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`GitHub API HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) throw lastErr;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('GitHub API request failed');
}

async function postProofOfWorkComment(envelope) {
  const token = process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  if (!token || !repo) {
    console.log('GH_TOKEN or GITHUB_REPOSITORY missing; skipping PR notification.');
    return;
  }
  const owner = repo.split('/')[0];
  let prNumber = null;
  for (const branch of ['notify', process.env.TARGET_BRANCH || 'dev'].filter(b => b !== 'main')) {
    const list = await ghApi(`/pulls?state=open&base=main&head=${encodeURIComponent(`${owner}:${branch}`)}`, { token, apiBase, repo });
    if (Array.isArray(list) && list.length > 0) {
      prNumber = list[0].number;
      break;
    }
  }
  if (!prNumber) {
    console.log('No open pull request into main found; skipping comment.');
    return;
  }
  const comments = await ghApi(`/issues/${prNumber}/comments?per_page=50`, { token, apiBase, repo });
  const marker = `runId: \`${envelope.runId}\``;
  if (Array.isArray(comments) && comments.some(c => String(c.body ?? '').includes(marker))) {
    console.log(`Notification for ${envelope.runId} already posted on PR #${prNumber}.`);
    return;
  }
  const body = renderPrProofOfWork(envelope);
  await ghApi(`/issues/${prNumber}/comments`, { method: 'POST', body: { body }, token, apiBase, repo });
  console.log(`Posted Proof of Work card to PR #${prNumber}.`);
}

function runCiTests(policyPath) {
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  if (policy.verifyMode === 'ci_lint_plus_local_attest') {
    console.log('verifyMode=ci_lint_plus_local_attest; skipping CI test command.');
    return 'skipped';
  }
  if (!Array.isArray(policy.testCommand) || policy.testCommand.length === 0) {
    console.log('::warning::No testCommand in .agent-fleet/policy.json, so nothing was re-tested before merging.');
    return 'skipped';
  }
  console.log(`Running CI tests: ${policy.testCommand.join(' ')}`);
  execFileSync(String(policy.testCommand[0]), policy.testCommand.slice(1).map(String), { stdio: 'inherit' });
  return 'passed';
}

// Record the outcome of the separate read-only `verify` job in the envelope.
// A task whose re-run failed becomes `blocked`: it must not merge, and must not stay
// claimable either, or a worker would redo it every time the lease expires.
// With `requireTests`, "nothing was tested" is not a pass either.
export function applyVerifyResult(envelope, { result, tests, policy = {}, where = 'GitHub ', tail = '' } = {}) {
  if (!['done', 'partial'].includes(envelope?.status)) return envelope;
  if (result === 'success' && tests === 'conflict') return markBlocked(envelope, CONFLICT);
  if (result === 'success') {
    const localOk = policy.verifyMode === 'ci_lint_plus_local_attest' && envelope.localTestExitCode === 0;
    if (policy.requireTests === true && tests !== 'passed' && !localOk) {
      const why = '这个仓库要求测试通过才能合并，但没有跑过测试';
      return { ...markBlocked(envelope, `${why}，没有合并`), ciTests: 'skipped' };
    }
    return { ...envelope, ciTests: tests === 'passed' ? 'passed' : 'skipped' };
  }
  const reason = `${where}重跑测试${result === 'failure' ? '没通过' : '没跑完'}`;
  // A failure the AI can look into; a run that was cut off says nothing about the work.
  const end = String(tail).replace(/\s+/g, ' ').trim().slice(-300);
  const retry = result === 'failure' ? { why: `${reason}，没有合并。改到测试通过再交${end ? `。输出末尾：${end}` : ''}`, said: envelope.headline ?? '' } : null;
  return { ...envelope, status: 'blocked', ciTests: 'failed', headline: `${reason}，没有合并`, summary: `${reason}，没有合并。${envelope.summary ?? ''}`, ...(retry ? { retry } : {}) };
}

const CONFLICT = '和别人刚合并的改动冲突，没有合并';

// Other work was merged between the tests and this merge, so the two were never tested together.
export function targetMoved(envelope, policy = {}) {
  if (envelope.ciTests !== 'passed') return envelope;
  if (policy.requireTests === true) return { ...markBlocked(envelope, '测试的时候别人的改动先合并了，合在一起没有测过，没有合并；重新做一次就行'), ciTests: 'outdated' };
  return { ...envelope, ciTests: 'outdated' };
}

export function markBlocked(envelope, reason) {
  const retry = reason === CONFLICT && ['done', 'partial'].includes(envelope.status)
    ? { why: `${CONFLICT}。把刚合并的改动和你的合在一起，两边都保留，再交`, said: envelope.headline ?? '' } : null;
  return { ...envelope, status: 'blocked', headline: reason, summary: `${reason}。${envelope.summary ?? ''}`, ...(retry ? { retry } : {}) };
}

export const claimIsFor = (claim, envelope) => claim?.runId === envelope.runId && Number(claim.epoch) === Number(envelope.epoch) && claim.status !== 'quota_wait';

// The claim can change hands while the tests run or the push is retried, so it is asked again right before writing.
export function heldClaimSha(envelope, git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) {
  const ref = `refs/claims/${Number(envelope.task)}`;
  const sha = git('ls-remote', 'origin', ref).trim().split(/\s/)[0];
  if (!sha) return null;
  git('fetch', '-q', 'origin', `+${ref}:${ref}`);
  // One read of the ref that was fetched: it may already be newer than the line above.
  const [now, ...body] = git('log', '-1', '--format=%H%n%B', ref).trim().split('\n');
  let claim;
  try { claim = JSON.parse(body.join('\n')); } catch { return null; }
  return claimIsFor(claim, envelope) ? now : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const getFlag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : null;
  };
  if (args.includes('--run-ci-tests')) {
    const tests = runCiTests(getFlag('--policy') ?? '.agent-fleet/policy.json');
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `tests=${tests}\n`);
  } else if (args.includes('--apply-verify')) {
    const file = getFlag('--envelope');
    const next = applyVerifyResult(JSON.parse(fs.readFileSync(file, 'utf8')), {
      result: getFlag('--apply-verify'),
      tests: getFlag('--tests'),
      policy: getFlag('--policy') ? JSON.parse(fs.readFileSync(getFlag('--policy'), 'utf8')) : {},
    });
    fs.writeFileSync(file, JSON.stringify(next, null, 2));
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${next.status}\n`);
  } else if (args.includes('--mark-blocked')) {
    const file = getFlag('--envelope');
    fs.writeFileSync(file, JSON.stringify(markBlocked(JSON.parse(fs.readFileSync(file, 'utf8')), getFlag('--mark-blocked')), null, 2));
  } else if (args.includes('--holds-claim')) {
    let sha;
    try { sha = heldClaimSha(JSON.parse(fs.readFileSync(getFlag('--envelope'), 'utf8'))); } catch (err) {
      console.error(String(err.stderr || err.message));
      process.exit(3);
    }
    if (!sha) process.exit(1);
    console.log(sha);
  } else if (args.includes('--can-merge')) {
    const planPath = getFlag('--can-merge');
    const why = planRefusal(fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '', JSON.parse(fs.readFileSync(getFlag('--envelope'), 'utf8')));
    if (why) {
      console.log(why);
      process.exit(1);
    }
  } else if (args.includes('--target-moved')) {
    const file = getFlag('--envelope');
    const next = targetMoved(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(fs.readFileSync(getFlag('--policy'), 'utf8')));
    fs.writeFileSync(file, JSON.stringify(next, null, 2));
    if (next.status === 'blocked') process.exit(1);
  } else if (args.includes('--update-plan')) {
    const planPath = getFlag('--update-plan');
    const envPath = getFlag('--envelope') ?? '/tmp/envelope.json';
    if (!fs.existsSync(planPath)) {
      console.log(`${planPath} not found; skipping plan update.`);
    } else {
      const envelope = JSON.parse(fs.readFileSync(envPath, 'utf8'));
      const current = fs.readFileSync(planPath, 'utf8');
      const out = updatePlanRow(current, envelope);
      // Stopped for good after all: the card on the pull request must not say that it goes on.
      if (envelope.retry) fs.writeFileSync(envPath, JSON.stringify({ ...envelope, sentBack: Boolean(out.sentBack) }, null, 2));
      if (out.changed) {
        fs.writeFileSync(planPath, out.text, 'utf8');
        console.log(`Updated task #${envelope.task} in ${planPath} -> ${envelope.status}.`);
      } else {
        console.log(`${planPath} left as it is: ${planRefusal(current, envelope) || 'nothing to change'}`);
      }
    }
  } else if (args.includes('--notify')) {
    const envPath = getFlag('--envelope') ?? '/tmp/envelope.json';
    const envelope = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    await postProofOfWorkComment(envelope);
  } else {
    console.error('Usage: merge-finish.mjs --run-ci-tests --policy <file> | --apply-verify <result> --tests <t> --envelope <env.json> | --update-plan <plan.md> --envelope <env.json> | --notify --envelope <env.json>');
    process.exit(2);
  }
}
