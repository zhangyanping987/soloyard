// Lifecycle hooks extension runner: beforeClaim, beforeRun, afterRun, onConflict, onAlert.
// Supports local JS (.mjs) modules OR external commands (JSON passed on stdin, zero shell concat).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const HOOK_EVENTS = ['beforeClaim', 'beforeRun', 'afterRun', 'onConflict', 'onAlert'];

function runExternalHook(cmd, payload, timeoutMs = 15_000) {
  return new Promise(resolve => {
    const child = spawn(cmd, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve({ ok: false, error: 'hook timed out' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 4000) });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function runHooks(hooksConfig, eventName, payload, { baseDir = process.cwd() } = {}) {
  const list = hooksConfig?.[eventName];
  if (!Array.isArray(list) || list.length === 0) return [];
  const results = [];
  for (const entry of list) {
    const resolved = path.isAbsolute(entry) ? entry : path.resolve(baseDir, entry);
    try {
      if (resolved.endsWith('.mjs') || resolved.endsWith('.js')) {
        if (!fs.existsSync(resolved)) {
          results.push({ entry, ok: false, error: 'file not found' });
          continue;
        }
        const mod = await import(pathToFileURL(resolved).href);
        const fn = mod[eventName] ?? mod.default;
        if (typeof fn === 'function') {
          const out = await fn(payload);
          results.push({ entry, ok: true, result: out });
        } else {
          results.push({ entry, ok: false, error: 'no exported hook function' });
        }
      } else {
        results.push({ entry, ...(await runExternalHook(resolved, { event: eventName, ...payload })) });
      }
    } catch (err) {
      results.push({ entry, ok: false, error: err?.message ?? String(err) });
    }
  }
  return results;
}
