// Zero-dependency generic ACP (Agent Client Protocol) JSON-RPC 2.0 stdio client.
// Runs the ACP server subprocess (optionally wrapped in bwrap) with empty clientCapabilities
// so all file/shell tool calls execute strictly inside the sandboxed subprocess.
import { spawn } from 'node:child_process';
import { IS_WIN, killProcessTree, realProgram } from './platform.mjs';

const MAX_BUF = 300_000;

function appendTail(prev, chunk) {
  const next = prev + chunk;
  return next.length > MAX_BUF ? next.slice(-MAX_BUF) : next;
}

// Allows what the tool asks for this one time. A tool may keep an "always" beyond this run, and nobody agreed to that,
// so when it offers nothing else the answer is no.
export function answerPermission(options) {
  const list = Array.isArray(options) ? options.filter(o => typeof o?.optionId === 'string') : [];
  const pick = (kind, id) => list.find(o => o.kind === kind) ?? list.find(o => !o.kind && id.test(o.optionId));
  const once = pick('allow_once', /^allow[-_]?once$/i);
  const chosen = once ?? pick('reject_once', /^reject[-_]?once$/i);
  return { allowed: Boolean(once), outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } };
}

// Only what the AI says to people. The user's own words, its thoughts and anything unknown have other names.
function answerText(update) {
  if (update.sessionUpdate !== 'agent_message_chunk') return '';
  return [update.content?.text, update.text].find(t => typeof t === 'string') ?? '';
}

export function runAcpProcess(
  cmd,
  args,
  { cwd, env, prompt, model = null, effort = null, resumeSessionId = null, timeoutMs = 4 * 60 * 60_000, onSpawn, onStdout, onStderr } = {}
) {
  return new Promise(resolve => {
    let thinking = null; // the tool's own setting for how hard to think
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let sessionId = null;
    const usage = [];
    let replaying = false; // session/load repeats the old conversation before it answers
    let settled = false;
    let cleanupTimer = null;

    const pushStdout = text => {
      if (!text) return;
      stdout = appendTail(stdout, text);
      onStdout?.(text);
    };
    const pushStderr = text => {
      if (!text) return;
      stderr = appendTail(stderr, text);
      onStderr?.(text);
    };

    const child = spawn(...realProgram(cmd, args), {
      cwd,
      env,
      windowsHide: true,
      detached: !IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stopChild = () => {
      try { child.stdin?.end(); } catch { /* ignore */ }
      killProcessTree(child.pid);
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      resolve({
        code: result.code ?? -1,
        stdout,
        stderr,
        timedOut: Boolean(result.timedOut),
        sessionId: result.sessionId ?? sessionId,
        usage,
      });
    };

    const timer = setTimeout(() => {
      stopChild();
      pushStderr('\nTimed out\n');
      finish({ code: -2, timedOut: true });
    }, timeoutMs);

    onSpawn?.(child.pid, stopChild);

    const send = obj => {
      if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch (err) {
        pushStderr(`\n[acp] write failed: ${err.message}\n`);
      }
    };

    const completeAndClose = (code, extraErr = '') => {
      if (extraErr) pushStderr(`\n${extraErr}\n`);
      if (sessionId && code === 0) {
        send({ jsonrpc: '2.0', id: 4, method: 'session/close', params: { sessionId } });
      }
      try { child.stdin?.end(); } catch { /* ignore */ }
      cleanupTimer = setTimeout(() => {
        killProcessTree(child.pid);
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
      }, 300);
      cleanupTimer.unref?.();
      finish({ code, timedOut: false, sessionId });
    };

    const sendPrompt = () => send({
      jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: String(prompt ?? '') }] },
    });
    const setEffortThenPrompt = () => {
      if (!effort) return sendPrompt();
      if (!thinking) {
        pushStderr('[acp] this tool has no effort setting, using its default\n');
        return sendPrompt();
      }
      send({ jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId, configId: thinking.id, value: effort } });
    };

    const handleMessage = msg => {
      if (!msg || typeof msg !== 'object') return;

      // Server-initiated RPC request (e.g. session/request_permission)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        if (msg.method === 'session/request_permission') {
          const { allowed, outcome } = answerPermission(msg.params?.options);
          if (!allowed) pushStderr('[acp] the tool did not offer to allow this once, so it was refused\n');
          send({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
          return;
        }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
        return;
      }

      // Server notification
      if (msg.method === 'session/update') {
        const update = msg.params?.update;
        if (replaying || !update || typeof update !== 'object') return;
        if (update.sessionUpdate === 'usage_update') {
          if (update.cost) usage.push({ usage: { cost: update.cost } });
          return;
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const label = update.title || update.name || update.toolCallId || 'tool';
          const st = update.status || 'running';
          pushStderr(`[acp-tool] ${label} (${st})\n`);
          return;
        }
        pushStdout(answerText(update));
        return;
      }

      // Responses to our client requests (1=initialize, 2=session/new, 3=session/prompt)
      if (msg.id === 1) {
        if (msg.error) {
          completeAndClose(1, `[acp] initialize error: ${msg.error.message || JSON.stringify(msg.error)}`);
          return;
        }
        const params = {
          cwd,
          mcpServers: [],
          ...(model && model !== 'default' ? { model } : {}),
        };
        const caps = msg.result?.agentCapabilities ?? {};
        const resume = !resumeSessionId ? null : caps.sessionCapabilities?.resume ? 'session/resume' : caps.loadSession ? 'session/load' : null;
        if (resumeSessionId && !resume) {
          completeAndClose(1, '[acp] this tool cannot continue an earlier session');
          return;
        }
        replaying = Boolean(resume);
        send({ jsonrpc: '2.0', id: 2, method: resume ?? 'session/new', params: resume ? { ...params, sessionId: resumeSessionId } : params });
        return;
      }

      if (msg.id === 2) {
        if (msg.error) {
          completeAndClose(1, `[acp] session error: ${msg.error.message || JSON.stringify(msg.error)}`);
          return;
        }
        replaying = false;
        sessionId = msg.result?.sessionId ?? resumeSessionId;
        if (!sessionId) {
          completeAndClose(1, '[acp] session/new returned empty sessionId');
          return;
        }
        thinking = msg.result?.configOptions?.find(o => o?.category === 'thought_level' || o?.id === 'thought_level') ?? null;
        // The model named in session/new is not part of the protocol, so a tool may ignore it.
        if (model && model !== 'default' && msg.result?.models && msg.result.models.currentModelId !== model) {
          send({ jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId, modelId: model } });
        } else setEffortThenPrompt();
        return;
      }

      if (msg.id === 4) {
        // Never work on quietly with another model than the one that was asked for.
        if (msg.error) completeAndClose(1, `[acp] model not found: ${model}: ${msg.error.message || JSON.stringify(msg.error)}`);
        else setEffortThenPrompt();
        return;
      }

      if (msg.id === 5) {
        if (msg.error) pushStderr(`[acp] effort ${effort} was not taken, using the default: ${msg.error.message || ''}\n`);
        sendPrompt();
        return;
      }

      if (msg.id === 3) {
        if (msg.error) {
          completeAndClose(1, `[acp] prompt error: ${msg.error.message || JSON.stringify(msg.error)}`);
          return;
        }
        if (msg.result?.usage) usage.push({ usage: msg.result.usage });
        completeAndClose(0);
      }
    };

    child.stdout.setEncoding('utf8').on('data', chunk => {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          pushStderr(line + '\n');
          continue;
        }
        handleMessage(msg);
      }
    });

    child.stderr.setEncoding('utf8').on('data', chunk => {
      pushStderr(chunk);
    });

    child.on('error', err => {
      pushStderr(`\n${err.message}\n`);
      finish({ code: -1, timedOut: false });
    });

    child.on('close', code => {
      if (lineBuf.trim()) {
        try {
          handleMessage(JSON.parse(lineBuf.trim()));
        } catch {
          pushStderr(lineBuf.trim() + '\n');
        }
        lineBuf = '';
      }
      finish({ code: code === 0 ? 1 : (code ?? -1), timedOut: false });
    });

    // Kick off ACP handshake
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'agent-fleet', version: '1.0.0' },
      },
    });
  });
}
