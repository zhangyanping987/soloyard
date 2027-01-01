// Shared CLI adapter helpers (5-method contract: detect, checkAuth, buildCommand, parseOutput, classifyError).
import { execFileSync } from 'node:child_process';
import { findBinary, realProgram } from '../lib/platform.mjs';
import { parseRetryAfterMs } from '../lib/retry-time.mjs';
import { readReply } from './reply.mjs';

export { readReply };

export function probeVersion(bin, args = ['--version']) {
  try {
    const out = execFileSync(...realProgram(bin, args), {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out.split(/\r?\n/)[0].slice(0, 120);
  } catch {
    return null;
  }
}

// Phrases a CLI prints about its own state. They must read as an error, not merely mention the topic:
// an agent that built a login page or a 403 handler says "login" and "403" in its report too.
const CLI_ERROR_PATTERNS = [
  ['quota_exceeded', /quota.{0,40}(exceed|reach|exhaust|insufficient|used up)|(exceed|reach|exhaust|insufficient|out of).{0,40}quota|rate.?limit(ed| exceeded| reached)|too many requests|insufficient.{0,30}(credit|balance)|out of (usage|credits)|increase your limit|(hit|reached).{0,20}(usage|spend).{0,10}limit|(额度|积分|余额).{0,6}(不足|用完|耗尽|用尽|不够|受限|超限|已达)|(超出|用完|耗尽|达到).{0,6}(额度|积分|余额)|RESOURCE_EXHAUSTED|(使用量|用量)已?经?(超出|超过|达到)[^。；\n]{0,8}(限制|上限)|请求[^。；\n]{0,4}(超出|超过|达到)[^。；\n]{0,4}频率(限制|上限)|\bHTTP(\/\d(\.\d)?)? 429(\s*[:：]|\s+Too Many)/i],
  ['need_login', /not logged ?in|please (log|sign) ?in|(login|log in|sign in|authentication) (is )?(required|failed|expired)|must (log|sign) ?in|unauthori[sz]ed|invalid api key|token.{0,20}expired|auth_unavailable|no auth type is selected|configure an auth type|llm not set|会话已失效|未登录|请(先|重新)登录|登录.{0,6}(过期|失效)/i],
  ['access_blocked', /account.{0,30}(suspended|banned|blocked|disabled)|access (denied|blocked)|(http|status|error)\D{0,12}403|403 forbidden|风控|(账号|账户).{0,6}(封禁|被封|受限)/i],
  ['sandbox_error', /failed to initialize sandbox|sbox_sdk_failed|shell_session_start_failed/i],
  ['network_error', /ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|network (error|is unreachable|request failed)/i],
  ['disk_full', /ENOSPC/i],
];
// Looser wording, trusted only when the CLI itself exited with an error.
const CLI_FAILURE_HINTS = [
  ['server_error', /\b(http|status|error|code)\D{0,12}5(00|02|03|04|29)\b|internal server error|bad gateway|service unavailable|gateway time-?out|overloaded|request timed out|请求超时|服务(器)?(繁忙|暂时不可用|内部错误)/i],
  ['quota_exceeded', /quota|rate.?limit|额度|积分|余额|\b(http|status)( code)?[ :=]{0,3}429\b/i],
  ['need_login', /log ?in|authentication|\b401\b|登录/i],
  ['access_blocked', /\b403\b|forbidden|blocked|suspended|banned|封禁/i],
  ['network_error', /network/i],
];
const CLI_ERRORS = {
  quota_exceeded: { retryable: false, cooldownMs: 60 * 60_000, conclusion: '额度用完或请求太频繁', action: '到时间自动接着做；急用就换一个账号或 AI' },
  need_login: { retryable: false, cooldownMs: 30 * 60_000, conclusion: '没登录或登录过期', action: '到“⋯ → AI 工具”里重新登录，再点“测试能不能用”，马上恢复' },
  access_blocked: { retryable: false, cooldownMs: 24 * 60 * 60_000, conclusion: '访问被拒绝，账号可能受限', action: '先看看账号状态，确认没事后点“测试能不能用”恢复' },
  sandbox_error: { retryable: false, cooldownMs: 10 * 60_000, conclusion: '隔离环境没启动起来', action: '检查这台电脑的 bwrap 权限' },
  network_error: { retryable: true, cooldownMs: 2 * 60_000, conclusion: '网络不通', action: '过一会儿会自动重试' },
  server_error: { retryable: true, cooldownMs: 2 * 60_000, conclusion: 'AI 服务那边临时出错', action: '过一会儿会自动重试' },
  disk_full: { retryable: false, cooldownMs: 30 * 60_000, conclusion: '硬盘满了', action: '清理硬盘，至少留 15GB' },
};
const REPORT_MIN_CHARS = 600;

// `madeChanges`: the run left file changes behind, so the CLI plainly worked.
export function looksFinished(output, code, { madeChanges = false } = {}) {
  return code === 0 && (madeChanges || String(output ?? '').trim().length >= REPORT_MIN_CHARS);
}

export function defaultClassifyError(output, code, opts = {}) {
  if (looksFinished(output, code, opts)) return { kind: 'ok', retryable: false };
  const tail = String(output ?? '').slice(-4000);
  const clear = CLI_ERROR_PATTERNS.find(([, re]) => re.test(tail))?.[0];
  if (clear === 'quota_exceeded') {
    // The tool often says when it is back. A minute extra: asking on the dot gets refused again.
    const wait = parseRetryAfterMs(tail);
    if (wait !== null) return { kind: clear, ...CLI_ERRORS[clear], cooldownMs: Math.min(wait + 60_000, 24 * 60 * 60_000) };
  }
  if (clear) return { kind: clear, ...CLI_ERRORS[clear] };
  if (code === 0) return { kind: 'ok', retryable: false };
  const hint = CLI_FAILURE_HINTS.find(([, re]) => re.test(tail.slice(-1500)))?.[0];
  // A guess must not lock the tool for a day.
  if (hint) return { kind: hint, ...CLI_ERRORS[hint], cooldownMs: Math.min(CLI_ERRORS[hint].cooldownMs, 60 * 60_000) };
  return { kind: 'unknown', retryable: false, cooldownMs: 0, conclusion: `AI 工具异常退出（退出码 ${code}）`, action: '看运行日志找原因' };
}

export function extractSessionId(stdout) {
  const s = String(stdout ?? '');
  const m = [...s.matchAll(/"(?:session_id|conversation_id)"\s*:\s*"?([\w-]{6,})/g)].pop();
  return m?.[1] ?? null;
}

export function createSimpleAdapter({
  name,
  displayName,
  binaries,
  versionArgs = ['--version'],
  authCheck = null, // { args, okRegex, failRegex, fixCommand }
  lazyAuth = false,
  loginCommand = '',
  maxConcurrent = null,
  supportsResume = false,
  pinsSessionId = false, // the CLI accepts a session id of our choosing for a new session
  supportsEffort = false, // buildArgs passes `effort` on
  effortNeedsModel = false,
  renameArgs = null, // ({ sessionId, title }) => args, for CLIs that can rename a session
  json = false, // buildArgs asks for JSON output
  sessionIdRegex = null, // finds the session id in live output (required with renameArgs)
  buildArgs,
  parseOutput,
  classifyError,
}) {
  return {
    name,
    displayName: displayName ?? name,
    builtin: true,
    maxConcurrent: Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : null,
    supportsResume: Boolean(supportsResume),
    pinsSessionId: Boolean(pinsSessionId),
    supportsEffort: Boolean(supportsEffort),
    effortNeedsModel: Boolean(effortNeedsModel),
    renameArgs: renameArgs && sessionIdRegex ? renameArgs : null,
    sessionIdRegex,
    detect() {
      const bin = findBinary(binaries);
      if (!bin) return { installed: false, bin: null, version: null };
      return { installed: true, bin, version: probeVersion(bin, versionArgs) };
    },
    checkAuth(detected) {
      if (!detected?.installed) {
        return { status: 'not_installed', fixHint: `未检测到 ${this.displayName}`, fixCommand: '' };
      }
      if (authCheck?.args) {
        try {
          const out = execFileSync(...realProgram(detected.bin, authCheck.args), {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (authCheck.failRegex && new RegExp(authCheck.failRegex, 'i').test(out)) {
            return {
              status: 'need_login',
              fixHint: `${this.displayName} 未登录`,
              fixCommand: authCheck.fixCommand ?? loginCommand,
            };
          }
          if (!authCheck.okRegex || new RegExp(authCheck.okRegex, 'i').test(out)) {
            return { status: 'ready', fixHint: '', fixCommand: '' };
          }
        } catch (err) {
          const msg = `${err?.stdout ?? ''} ${err?.stderr ?? ''}`;
          if (/not logged|unauthori|login|401/i.test(msg)) {
            return {
              status: 'need_login',
              fixHint: `${this.displayName} 登录失效`,
              fixCommand: authCheck.fixCommand ?? loginCommand,
            };
          }
          if (lazyAuth) return { status: 'ready (lazy)', fixHint: '无零额度探测接口，将在首次执行时确认登录态', fixCommand: '' };
        }
      }
      return lazyAuth
        ? { status: 'ready (lazy)', fixHint: '无零额度探测接口，将在首次执行时确认登录态', fixCommand: loginCommand }
        : { status: 'ready', fixHint: '', fixCommand: '' };
    },
    buildCommand({ bin, prompt, workdir, model, effort, sessionId, permissionMode }) {
      return { cmd: bin, args: buildArgs({ prompt, workdir, model, effort, sessionId, permissionMode }) };
    },
    parseOutput(stdout, stderr) {
      if (parseOutput) return parseOutput(stdout, stderr);
      return { sessionId: extractSessionId(stdout), summary: readReply(stdout, { json }) };
    },
    classifyError(output, code, opts) {
      return classifyError ? classifyError(output, code, opts) : defaultClassifyError(output, code, opts);
    },
  };
}
