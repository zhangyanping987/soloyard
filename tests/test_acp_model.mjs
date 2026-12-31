import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { answerPermission, runAcpProcess } from '../worker/lib/acp-client.mjs';

// Offers m1 and m2, works with whichever is current, and says so.
const TOOL = `
import readline from 'node:readline';
let current = 'm1';
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', l => {
  const { id, method, params } = JSON.parse(l);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new') send({ id, result: { sessionId: 's', models: { currentModelId: current, availableModels: [{ modelId: 'm1' }, { modelId: 'm2' }] } } });
  else if (method === 'session/set_model') {
    if (!['m1', 'm2'].includes(params.modelId)) return send({ id, error: { code: -32602, message: 'unknown model' } });
    current = params.modelId; send({ id, result: {} });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'worked with ' + current } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (id) send({ id, result: {} });
});
`;

test('the chosen model is really switched to, and an unknown one stops the run', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acp-model-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const file = path.join(dir, 'tool.mjs');
  fs.writeFileSync(file, TOOL);
  const run = model => runAcpProcess(process.execPath, [file], { cwd: dir, env: process.env, prompt: 'hi', model, timeoutMs: 20_000 });
  const [none, same, other, wrong] = await Promise.all([run(undefined), run('m1'), run('m2'), run('nope')]);
  assert.match(none.stdout, /worked with m1/);
  assert.match(same.stdout, /worked with m1/);
  assert.match(other.stdout, /worked with m2/);
  assert.equal(other.code, 0);
  assert.notEqual(wrong.code, 0);
  assert.doesNotMatch(wrong.stdout, /worked with/);
  assert.match(wrong.stderr, /nope/);
});

// Says what it is told to say, in the order and under the names given in SAY; asks for permission with the options in ASK.
const TALKER = `
import readline from 'node:readline';
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const say = () => { for (const [sessionUpdate, text] of JSON.parse(process.env.SAY)) send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate, content: { type: 'text', text } } } }); };
let prompt;
readline.createInterface({ input: process.stdin }).on('line', l => {
  const { id, method, result } = JSON.parse(l);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/load') { say(); send({ id, result: {} }); }
  else if (method === 'session/new') send({ id, result: { sessionId: 's' } });
  else if (method === 'session/prompt') {
    prompt = id;
    if (process.env.ASK) send({ id: 99, method: 'session/request_permission', params: { sessionId: 's', options: JSON.parse(process.env.ASK) } });
    else { say(); send({ id, result: { stopReason: 'end_turn' } }); }
  } else if (id === 99) {
    send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result.outcome) } } } });
    send({ id: prompt, result: { stopReason: 'end_turn' } });
  } else if (id) send({ id, result: {} });
});
`;

test('only what the AI says is handed on, word for word; permission is given for this once and never for good', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acp-talk-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const file = path.join(dir, 'tool.mjs');
  fs.writeFileSync(file, TALKER);
  const adapter = createDeclarativeAdapter({ name: 'x', binaries: ['x'], protocol: 'acp', args: ['acp'] });
  const run = async (say, { ask = null, resumeSessionId = null } = {}) => {
    const r = await runAcpProcess(process.execPath, [file], { cwd: dir, env: { ...process.env, SAY: JSON.stringify(say), ASK: ask ? JSON.stringify(ask) : '' }, prompt: 'hi', resumeSessionId, timeoutMs: 20_000 });
    assert.equal(r.code, 0, r.stderr);
    return { ...r, summary: adapter.parseOutput(r.stdout).summary };
  };
  const aside = ['user_message_chunk', 'agent_thought_chunk', 'tool_call_update', 'plan', 'something_new'].map(k => [k, 'PRIVATE']);
  const said = (...parts) => parts.map(p => ['agent_message_chunk', p]);
  const data = '{"result":"pass","failed":2,"recommendation":"do not merge"}';
  const [mixed, silent, replayed, json, asLog] = await Promise.all([
    run([...aside, ...said('检查完成，'), ...aside, ...said('无需修改。'), ...aside]), run(aside), run([...aside, ...said('做好了')], { resumeSessionId: 's' }), run(said(data)), run(said('[INFO] {"role":"user"} 是新的日志格式。')),
  ]);
  assert.equal(mixed.summary, '检查完成，无需修改。');
  assert.equal(silent.summary, '');
  assert.equal(replayed.summary, '做好了', 'once, not the replay as well');
  assert.equal(json.summary, data);
  assert.equal(asLog.summary, '[INFO] {"role":"user"} 是新的日志格式。');
  for (const r of [mixed, silent, replayed]) assert.doesNotMatch(r.stdout, /PRIVATE/);

  const [once, always, no] = [['o', 'allow_once'], ['a', 'allow_always'], ['r', 'reject_once']].map(([optionId, kind]) => ({ optionId, kind }));
  for (const options of [[once, always, no], [always, once], [no, always, once]]) assert.deepEqual(answerPermission(options), { allowed: true, outcome: { outcome: 'selected', optionId: 'o' } });
  assert.deepEqual(answerPermission([always, no]), { allowed: false, outcome: { outcome: 'selected', optionId: 'r' } });
  assert.equal(answerPermission([{ optionId: 'allow-once' }]).allowed, true, 'older tools leave the kind out');
  for (const options of [[always], [{ optionId: 'yes' }], [{ optionId: 'allow-once', kind: 'allow_always' }], [], undefined]) assert.deepEqual(answerPermission(options), { allowed: false, outcome: { outcome: 'cancelled' } });
  const [yes, refused] = await Promise.all([run([], { ask: [always, once] }), run([], { ask: [always] })]);
  assert.deepEqual([yes.stdout, refused.stdout], ['{"outcome":"selected","optionId":"o"}', '{"outcome":"cancelled"}']);
  assert.match(refused.stderr, /refused/);
});
