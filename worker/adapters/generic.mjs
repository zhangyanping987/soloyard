// Declarative zero-code CLI adapter loader.
// Lets users plug ANY new CLI in by dropping a small JSON file into `customAdaptersDir`.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { findBinary, realProgram } from '../lib/platform.mjs';
import { classifyWebhookError, WEBHOOK_ENV } from '../lib/webhook-job.mjs';
import { looksFinished, defaultClassifyError, probeVersion, readReply } from './base.mjs';

// How known CLIs open and continue a session; a JSON file can set the same two fields for any other CLI.
const SESSION_ARGS = {
  cursor: { newSessionArgs: ['create-chat'], resumeArgs: ['--resume', '{sessionId}'] },
};

// An AI started by a web address (see lib/webhook-job.mjs): there is no program to find, only an address and a key.
function createWebhookAdapter(spec) {
  const displayName = spec.displayName ?? spec.name;
  return {
    name: spec.name,
    displayName,
    builtin: false,
    protocol: 'webhook',
    maxConcurrent: Number.isInteger(spec.maxConcurrent) && spec.maxConcurrent > 0 ? spec.maxConcurrent : 1,
    configDirs: [],
    shareDirs: [],
    argsTemplate: null,
    supportsResume: false,
    detect: () => ({ installed: true, bin: 'webhook', version: null }),
    checkAuth: (_detected, { extraEnv = {} } = {}) => (extraEnv[WEBHOOK_ENV.url] && extraEnv[WEBHOOK_ENV.key]
      ? { status: 'ready (lazy)', fixHint: '', fixCommand: '' }
      : { status: 'need_key', fixHint: '还没填网址和密钥', fixCommand: '' }),
    buildCommand: ({ bin }) => ({ cmd: bin, args: [], protocol: 'webhook' }),
    parseOutput: stdout => ({ sessionId: null, summary: readReply(stdout) }),
    classifyError: (output, code) => classifyWebhookError(output, code, displayName),
  };
}

// With no model or effort chosen the tool's own default counts: the option goes, together with the flag in front of it.
function dropUnset(args, map) {
  return args.filter((a, i) => {
    const unset = s => ['model', 'effort'].some(k => !map[k] && s?.includes(`{${k}}`));
    return !unset(a) && !(a.startsWith('-') && ['{model}', '{effort}'].includes(args[i + 1]) && unset(args[i + 1]));
  });
}

// Several tools print one JSON object per line and end with { "type": "result", "result": "…" }.
function lastResult(stdout) {
  for (const line of String(stdout ?? '').trimEnd().split('\n').slice(-5).reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'result' && typeof o.result === 'string') return { text: o.result.trim(), sessionId: typeof o.session_id === 'string' ? o.session_id : null };
    } catch { /* cut off, or plain text */ }
  }
  return null;
}

export function createDeclarativeAdapter(spec) {
  if (spec?.name && spec.protocol === 'webhook') return createWebhookAdapter(spec);
  if (!spec?.name || !spec?.binaries) {
    throw new Error('Declarative adapter JSON requires `name` and `binaries`');
  }
  const argsTemplate = Array.isArray(spec.args) ? spec.args : ['{prompt}'];
  const json = argsTemplate.some(a => /^(-{1,2}[\w-]+=)?-{0,2}(stream-|streaming-)?json(l|-stream)?$/i.test(String(a))); // it is asked to print JSON
  const versionArgs = Array.isArray(spec.versionArgs) ? spec.versionArgs : ['--version'];
  const protocol = spec.protocol === 'acp' ? 'acp' : 'cli';
  const known = protocol === 'cli' ? SESSION_ARGS[spec.name] ?? {} : {};
  const resumeArgs = Array.isArray(spec.resumeArgs) ? spec.resumeArgs.map(String) : known.resumeArgs ?? null;
  const newSessionArgs = Array.isArray(spec.newSessionArgs) ? spec.newSessionArgs.map(String) : known.newSessionArgs ?? null;

  return {
    name: spec.name,
    displayName: spec.displayName ?? spec.name,
    builtin: false,
    expectedVersion: spec.expectedVersion ?? null,
    protocol,
    maxConcurrent: Number.isInteger(spec.maxConcurrent) && spec.maxConcurrent > 0 ? spec.maxConcurrent : null,
    configDirs: Array.isArray(spec.configDirs) ? spec.configDirs.map(String) : [],
    shareDirs: Array.isArray(spec.shareDirs) ? spec.shareDirs.map(String) : [],
    argsTemplate,
    supportsResume: protocol === 'acp' || Boolean(resumeArgs),
    newSessionArgs: resumeArgs ? newSessionArgs : null, // prints the id of a new, empty session
    detect() {
      // A saved full path goes stale when the tool is reinstalled elsewhere; its name still finds it.
      const names = [spec.binaries].flat();
      const bin = findBinary(names) ?? findBinary(names.filter(n => path.isAbsolute(n)).map(n => path.basename(n)));
      if (!bin) return { installed: false, bin: null, version: null };
      return { installed: true, bin, version: probeVersion(bin, versionArgs) };
    },
    checkAuth(detected) {
      if (!detected?.installed) {
        return { status: 'not_installed', fixHint: `未检测到 ${this.displayName}`, fixCommand: spec.installCommand ?? '' };
      }
      if (this.expectedVersion && detected.version && !detected.version.includes(this.expectedVersion)) {
        return {
          status: 'version_mismatch',
          fixHint: `${this.displayName} 版本不匹配（期望 ${this.expectedVersion}，当前 ${detected.version}）`,
          fixCommand: spec.installCommand ?? '',
        };
      }
      if (spec.authCheck?.args) {
        try {
          const out = execFileSync(...realProgram(detected.bin, spec.authCheck.args), {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (spec.authCheck.failRegex && new RegExp(spec.authCheck.failRegex, 'i').test(out)) {
            return { status: 'need_login', fixHint: `${this.displayName} 未登录`, fixCommand: spec.loginCommand ?? '' };
          }
          return { status: 'ready', fixHint: '', fixCommand: '' };
        } catch {
          return { status: 'ready (lazy)', fixHint: '登录态将在首次执行时校验', fixCommand: spec.loginCommand ?? '' };
        }
      }
      return { status: 'ready (lazy)', fixHint: '无零额度探测接口，将在首次执行时确认登录态', fixCommand: spec.loginCommand ?? '' };
    },
    buildCommand({ bin, prompt, workdir, model, effort, title, sessionId }) {
      const map = { prompt: prompt ?? '', workdir: workdir ?? '', model: model === 'default' ? '' : model ?? '', effort: effort ?? '', title: title ?? '', sessionId: sessionId ?? '' };
      const args = dropUnset([...(sessionId && resumeArgs ? resumeArgs : []), ...argsTemplate].map(String), map)
        .map(a => a.replace(/\{(prompt|workdir|model|effort|title|sessionId)\}/g, (_, k) => map[k]));
      return { cmd: bin, args, protocol };
    },
    parseOutput(stdout) {
      let sessionId = null;
      if (spec.sessionIdRegex) {
        try {
          const m = new RegExp(spec.sessionIdRegex).exec(String(stdout ?? ''));
          sessionId = m?.[1] ?? null;
        } catch { /* ignore */ }
      }
      const done = lastResult(stdout);
      return { sessionId: sessionId ?? done?.sessionId ?? null, summary: readReply(stdout, { json, onlyAnswer: protocol === 'acp' }) };
    },
    classifyError(output, code, opts) {
      if (Array.isArray(spec.errorPatterns) && !looksFinished(output, code, opts)) {
        const tail = String(output ?? '').slice(-4000);
        for (const p of spec.errorPatterns) {
          if (p?.regex && new RegExp(p.regex, 'i').test(tail)) {
            return {
              kind: p.kind ?? 'error',
              retryable: Boolean(p.retryable),
              cooldownMs: Number(p.cooldownMs ?? 0),
              conclusion: p.conclusion ?? `${this.displayName} 报错`,
              action: p.action ?? '查看日志',
            };
          }
        }
      }
      return defaultClassifyError(output, code, opts);
    },
  };
}
