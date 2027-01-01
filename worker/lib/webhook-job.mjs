// Runs a task on an AI that has no command line but can be started by a web address, such as Grok Bot.
// The start point goes to a `handoff/*` branch, the AI is told where it is, and its last push there is the result.
// From then on it is like any other AI: the files sit uncommitted in the role's folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStoreUrl } from './code-link.mjs';
import { gitExecAsync, runWithNetworkFallbackAsync, sshEnv } from './git-engine.mjs';

export const WEBHOOK_ENV = { url: 'GROK_BOT_URL', key: 'GROK_BOT_KEY' };
export const DONE_MARK = '[handoff:done]';
const PREFIX = 'refs/heads/handoff/';
const WAIT_MS = 90 * 60_000;
const STALE_MS = 3 * 24 * 60 * 60_000;

export function checkWebhookUrl(raw) {
  let u = null;
  try { u = new URL(String(raw ?? '').trim()); } catch { /* reported below */ }
  const local = ['127.0.0.1', 'localhost'].includes(u?.hostname);
  if (!u || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new Error('网址要以 https:// 开头，从 Grok Bot 的 Webhook 一栏复制');
  if (u.username || u.password) throw new Error('网址里不能带账号或密码');
  u.hash = ''; // Fragments never reach the server.
  return u.href;
}

// Only this opaque, truncated digest may travel in a health report.
export function webhookFingerprint(raw) {
  if (!raw) return null;
  try {
    return crypto.createHash('sha256').update(checkWebhookUrl(raw)).digest('hex').slice(0, 24);
  } catch { return null; }
}

// People copy the whole header as often as the key alone.
export const cleanKey = raw => String(raw ?? '').trim().replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim();

// What the AI should clone: no saved password, and https because it has its own GitHub sign-in.
export function publicRepoUrl(remote) {
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/.exec(remote);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  try {
    const u = new URL(remote);
    if (/^https?:$/.test(u.protocol)) { u.username = ''; u.password = ''; return u.href; }
  } catch { /* a local folder */ }
  return remote;
}

export function buildHandoffPrompt({ prompt, repoUrl, branch, start }) {
  return `这是 soloyard 派给你的一件活，直接做，不用等我确认。

## 怎么交活（和下面原任务说的不一样时，以这里为准）
1. 用你自己的副本：\`git clone --branch ${branch} --single-branch ${repoUrl}\`。这个分支已经建好，起点是 ${start.slice(0, 7)}。
2. 原任务里说的“当前文件夹”就是这个副本的根目录。它说的不要提交、不要推送，只对这个分支不算；别的分支不要动，不要开 PR，不要强制推送。
3. 做完后提交并推送到这个分支。最后一次提交说明的第一行写 \`${DONE_MARK} [skip ci]\`，空一行，再写做了什么、测了什么、什么没测。没有这一行就当你还在做。
4. 原任务要你写的文件（包括 \`.fleet-question.json\`、\`.fleet-review.json\`）放在副本根目录，一起提交；被忽略的用 \`git add -f\`。
5. 推不上去就在这个对话里写明原因。只做这一件，交完就停。

## 原任务
${prompt}`;
}

const errorText = status => {
  if (status === 401 || status === 403) return `[webhook:key] HTTP ${status}`;
  if (status === 429) return `[webhook:busy] HTTP ${status}`;
  if (status >= 500) return `[webhook:down] HTTP ${status}`;
  return `[webhook:refused] HTTP ${status}`;
};

export function classifyWebhookError(output, code, displayName) {
  if (code === 0) return { kind: 'ok', retryable: false };
  const mark = /\[webhook:(\w+)\]/.exec(String(output ?? ''))?.[1];
  const known = {
    key: { kind: 'need_login', cooldownMs: 30 * 60_000, conclusion: `${displayName} 的网址或密钥不对`, action: '到“⋯ → AI 工具”点“改网址和密钥”，重新粘贴' },
    busy: { kind: 'quota_exceeded', cooldownMs: 60 * 60_000, conclusion: `${displayName} 叫得太频繁或额度用完`, action: '等 1 小时会自动再试。检查同账号的其他 Bot 是否也在用额度' },
    down: { kind: 'server_error', retryable: true, conclusion: `${displayName} 的服务暂时不通`, action: '会自动再试' },
    offline: { kind: 'network_error', retryable: true, conclusion: '网络不通', action: '会自动再试' },
    refused: { kind: 'access_blocked', conclusion: `${displayName} 没接这次请求`, action: '打开它的自动任务，看是不是暂停了、网址有没有换' },
    silent: { kind: 'no_answer', conclusion: `${displayName} 一直没交活`, action: '打开它的对话，看看是否在等你批准，再检查 GitHub 推送权限和同账号其他 Bot 的额度' },
    base: { kind: 'no_answer', conclusion: `${displayName} 交回来的不是接着起点做的`, action: '看运行日志，打回重做' },
    own: { kind: 'access_blocked', conclusion: `${displayName} 在云上干活，读不到存在自己电脑上的项目`, action: '给这个岗位换一个装在电脑上的 AI，或者把项目搬回 GitHub' },
    push: { kind: 'git_error', retryable: true, conclusion: '没能把任务的起点放到 GitHub', action: '会自动再试；一直不行就看这台电脑能不能推送这个仓库' },
  }[mark];
  return known ? { retryable: false, cooldownMs: 0, ...known } : { kind: 'unknown', retryable: false, cooldownMs: 0, conclusion: `叫 ${displayName} 时出错`, action: '看运行日志找原因' };
}

export function runWebhookJob({ cwd, env = {}, prompt, title = '', sshKeyPath = null, timeoutMs = WAIT_MS, pollMs = 20_000, onSpawn, onStdout, onStderr }) {
  let stopped = false;
  let wake = null;
  const stop = () => { stopped = true; wake?.(); };
  onSpawn?.(null, stop);
  const nap = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); wake = () => { clearTimeout(t); resolve(); }; });
  let stdout = '';
  let stderr = '';
  const say = text => { stdout += `${text}\n`; onStdout?.(`${text}\n`); };
  const fail = text => { stderr += `${text}\n`; onStderr?.(`${text}\n`); };
  const done = (code, extra = {}) => ({ code, stdout, stderr, timedOut: false, ...extra });
  const gitEnv = { ...sshEnv(sshKeyPath), GIT_LFS_SKIP_SMUDGE: '1' };
  const git = (args, extra = {}) => gitExecAsync(cwd, args, { env: { ...gitEnv, ...extra } });

  // The key only ever goes to the saved address, never along a redirect.
  const call = async body => {
    let url;
    const key = cleanKey(env[WEBHOOK_ENV.key]);
    try { url = checkWebhookUrl(env[WEBHOOK_ENV.url]); } catch (err) { return `[webhook:key] ${err.message}`; }
    if (!key) return '[webhook:key] 没填密钥';
    try {
      const res = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ source: 'agent-fleet', ...body }),
      });
      await res.arrayBuffer().catch(() => {});
      return res.status === 200 ? '' : errorText(res.status);
    } catch (err) {
      return `[webhook:offline] ${err?.cause?.code ?? err?.name ?? '连不上'}`;
    }
  };

  return (async () => {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
      const err = await call({ test: true, prompt: '连通测试：只回一句“收到”，别的都不做。' });
      if (err) { fail(err); return done(1); }
      say('它收到了。');
      return done(0);
    }

    const remote = (await git(['remote', 'get-url', 'origin'])).trim();
    if (parseStoreUrl(remote)) { fail('[webhook:own]'); return done(1); }
    const online = args => runWithNetworkFallbackAsync(extra => git(args, extra), remote);
    const base = (await git(['rev-parse', 'HEAD'])).trim();
    const branch = `handoff/${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const ref = `refs/heads/${branch}`;
    let start = base;
    const index = path.join(os.tmpdir(), `af-index-${crypto.randomBytes(6).toString('hex')}`);
    try {
      // Unfinished files from an earlier round are part of the start point.
      const tmp = { GIT_INDEX_FILE: index };
      await git(['read-tree', 'HEAD'], tmp);
      await git(['add', '-A'], tmp);
      const tree = (await git(['write-tree'], tmp)).trim();
      if (tree !== (await git(['rev-parse', 'HEAD^{tree}'])).trim()) {
        start = (await git(['commit-tree', tree, '-p', base, '-m', 'handoff: unfinished work [skip ci]'])).trim();
      }
      await online(['push', '-q', 'origin', `${start}:${ref}`]);
    } catch (err) {
      fail(`[webhook:push] ${String(err?.stderr || err?.message).trim().slice(-300)}`);
      return done(1);
    } finally {
      fs.rmSync(index, { force: true });
    }

    const drop = names => online(['push', '-q', 'origin', ...names.map(n => `:${n}`)]).catch(() => {});
    try {
      const err = await call({ title, prompt: buildHandoffPrompt({ prompt, repoUrl: publicRepoUrl(remote), branch, start }) });
      if (err) { fail(err); return done(1); }
      say(`已经叫它了，等它把结果推到 ${branch}。`);

      const giveUpAt = Date.now() + Math.min(timeoutMs, WAIT_MS);
      let seen = start;
      while (!stopped && Date.now() < giveUpAt) {
        await nap(Math.min(pollMs, Math.max(0, giveUpAt - Date.now())));
        if (stopped) break;
        let tip = '';
        try { tip = (await online(['ls-remote', 'origin', ref])).split(/\s/)[0]; } catch { continue; }
        if (!tip || tip === seen) continue;
        try { await online(['fetch', '-q', 'origin', ref]); } catch { continue; }
        seen = tip;
        const message = (await git(['log', '-1', '--format=%B', tip])).trim();
        if (!message.includes(DONE_MARK)) { say('它推了一部分，还在做。'); continue; }
        try { await git(['merge-base', '--is-ancestor', start, tip]); } catch { fail('[webhook:base]'); return done(1); }
        await git(['reset', '-q', '--hard', tip]);
        await git(['clean', '-fdq']);
        await git(['reset', '-q', base]);
        say(message.replace(DONE_MARK, '').replace('[skip ci]', '').trim() || '做完了，没有写说明。');
        return done(0);
      }
      if (stopped) return done(-1);
      fail(`[webhook:silent] 等了 ${Math.round(Math.min(timeoutMs, WAIT_MS) / 60_000)} 分钟`);
      return done(1);
    } finally {
      // Also sweep branches left behind by a computer that was switched off in the middle.
      const old = await online(['ls-remote', 'origin', `${PREFIX}*`]).then(out => out.split('\n').map(l => l.split('\t')[1] ?? '')
        .filter(n => Date.now() - Number(/^refs\/heads\/handoff\/(\d{13})-/.exec(n)?.[1] ?? Date.now()) > STALE_MS)).catch(() => []);
      await drop([ref]);
      if (old.length) await drop(old);
    }
  })().catch(err => { fail(String(err?.stderr || err?.message || err).slice(-500)); return done(1); });
}
