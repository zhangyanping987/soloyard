// Protocol only. Scheduling, exclusive ownership and quota checks belong to
// the caller. Nothing in this module spawns a process or looks up --last.
import fs from 'node:fs';
import { normalizeModelId } from './model-policy.mjs';

const validThread = id => typeof id === 'string' &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) && !/^[0-]+$/.test(id);

// Feed only native stdout (UTF-8 chunks). The process log keeps just a tail.
// Only trust the first nonempty event, never subsequent tool output or stderr.
export function captureCodexThread() {
  const limit = 16 * 1024;
  let line = '', done = false, id = null;
  function parse() {
    done = true;
    try {
      const event = JSON.parse(line);
      if (event?.type === 'thread.started' && validThread(event.thread_id)) id = event.thread_id;
    } catch { /* missing or corrupt evidence cannot select a conversation */ }
    line = '';
  }
  return {
    write(chunk) {
      if (done) return;
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf('\n', offset);
        const count = (end === -1 ? chunk.length : end) - offset;
        if (line.length + count > limit) { done = true; line = ''; return; }
        line += chunk.slice(offset, offset + count);
        if (end === -1) break;
        if (line.trim()) return parse();
        line = '';
        offset = end + 1;
      }
    },
    finish() {
      if (!done) parse();
      return id;
    },
  };
}

function workspaceIdentity(dir) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error('无法确认原工作目录');
  return JSON.stringify([fs.realpathSync.native(dir), String(stat.dev), String(stat.ino)]);
}

// Persist these fields alongside the run's checkpoint, not a prompt, account
// credential or transcript. Recreating a directory at the same path is unsafe.
export function codexCheckpoint(run, threadId) {
  if (run?.cli !== 'codex' || !validThread(threadId) || !Number.isSafeInteger(run.task) || run.task <= 0 ||
      ![run.repo, run.role, run.accountId, run.runId, run.pc, run.workspaceDir].every(x => typeof x === 'string' && x.trim())) {
    throw new Error('原任务或会话信息不完整');
  }
  const { repo, task, role, accountId, runId, pc } = run;
  const model = normalizeModelId(run.model);
  return { repo, task, role, accountId, runId, pc, cli: 'codex', sessionId: threadId,
    model: model === 'default' ? '' : model, workspace: workspaceIdentity(run.workspaceDir) };
}

// 'expected' must describe the interrupted attempt, never the new dispatch.
// Use the original workspace sandbox and pass the prompt as one positional arg.
export function codexResumeArgs(saved, expected, prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少续接指令');
  const checked = codexCheckpoint(expected, saved?.sessionId);
  if (!Object.entries(checked).every(([key, value]) => Object.hasOwn(saved, key) && saved[key] === value)) {
    throw new Error('会话与原任务不匹配，已停止续接');
  }
  return ['exec', '--sandbox', 'workspace-write', '--json', '--skip-git-repo-check',
    ...(checked.model ? ['--model', checked.model] : []), 'resume', checked.sessionId, '--', prompt];
}
