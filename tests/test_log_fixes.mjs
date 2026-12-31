import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { pickHeadline, withoutLocalPaths } from '../worker/lib/envelope.mjs';
import { readReply } from '../worker/adapters/base.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import { ghIsLocked, ghLoginLocked, gitAsksForLogin } from '../worker/lib/github-auth.mjs';
import { prepareRoleWorkspace } from '../worker/lib/git-engine.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupOriginAndMirror(root) {
  const originDir = path.join(root, 'origin');
  const mirrorDir = path.join(root, 'mirror.git');
  fs.mkdirSync(originDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev', '-q', originDir]);
  execFileSync('git', ['-C', originDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', originDir, 'config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(originDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', originDir, 'add', 'README.md']);
  execFileSync('git', ['-C', originDir, 'commit', '-q', '-m', 'init']);
  execFileSync('git', ['clone', '--bare', '-q', originDir, mirrorDir]);
  return { originDir, mirrorDir };
}

test('prepareRoleWorkspace self-heals broken non-git directory without deleting symlink targets', async () => {
  const root = makeTempDir('af-heal-ws-');
  const extDir = path.join(root, 'external-builds');
  const sentinel = path.join(extDir, 'keep-me.txt');
  const workspaceDir = path.join(root, 'workspaces', 'org_app-dev-1');

  try {
    const { mirrorDir } = setupOriginAndMirror(root);
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(sentinel, 'precious-data', 'utf8');

    // Case 1: directory exists WITHOUT .git, holding subfolder + symlink/junction to external target
    fs.mkdirSync(path.join(workspaceDir, 'UnityProject'), { recursive: true });
    fs.symlinkSync(extDir, path.join(workspaceDir, 'Builds'), process.platform === 'win32' ? 'junction' : 'dir');

    fs.writeFileSync(path.join(workspaceDir, 'draft.txt'), 'local changes');
    const res1 = await prepareRoleWorkspace(mirrorDir, workspaceDir, 'task/163-e1', { baseBranch: 'dev' });
    assert.equal(fs.readFileSync(path.join(res1.recoveredPath, 'draft.txt'), 'utf8'), 'local changes');
    assert.equal(res1.branchName, 'task/163-e1');
    assert.ok(fs.existsSync(path.join(workspaceDir, '.git')));
    assert.equal(execFileSync('git', ['-C', workspaceDir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).trim(), 'true');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'precious-data');

    // Case 2: corrupted .git file pointing to nonexistent gitdir
    fs.rmSync(path.join(workspaceDir, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(workspaceDir, '.git'), 'gitdir: /nonexistent/path/to/gitdir\n', 'utf8');
    fs.symlinkSync(extDir, path.join(workspaceDir, 'Builds'), process.platform === 'win32' ? 'junction' : 'dir');

    const res2 = await prepareRoleWorkspace(mirrorDir, workspaceDir, 'task/164-e1', { baseBranch: 'dev' });
    assert.equal(res2.branchName, 'task/164-e1');
    assert.equal(execFileSync('git', ['-C', workspaceDir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).trim(), 'true');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'precious-data');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickHeadline filters opening preamble chatter and supports preferTail', () => {
  const chatterThenReason = '先核对仓库与当前目录状态。仓库核对无误。\n真正原因：测试脚本缺少依赖';
  assert.equal(pickHeadline(chatterThenReason), '真正原因：测试脚本缺少依赖');
  assert.equal(pickHeadline(chatterThenReason, { preferTail: true }), '真正原因：测试脚本缺少依赖');
  assert.equal(pickHeadline('我先核对仓库身份和目录情况。'), '');
  assert.equal(pickHeadline('我先核对仓库。\n中间过程说明。\n最终阻塞：接口返回 500 无法继续', { preferTail: true }), '最终阻塞：接口返回 500 无法继续');
  assert.equal(pickHeadline('先核对仓库信息。\n结果：修复完成，测试全部通过'), '修复完成，测试全部通过');
});

test('FleetRunner consolidates node-wide GitHub network outage alerts and deduplicates audit spam', () => {
  const dataDir = makeTempDir('af-net-dedupe-');
  try {
    const runner = new FleetRunner({
      pc: 'test-node',
      dataDir,
      projects: [
        { repo: 'org/a', branch: 'dev', roles: [] },
        { repo: 'org/b', branch: 'dev', roles: [] },
        { repo: 'org/c', branch: 'dev', roles: [] },
      ],
    });
    const err = new Error('fatal: unable to access https://github.com/org/a.git/: Could not resolve host: github.com');
    runner._noteEvalError('org/a', err);
    runner._noteEvalError('org/b', err);
    runner._noteEvalError('org/c', err);

    const alerts = runner.getRunnerAlerts().filter(a => a.code === 'plan_unreadable');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].conclusion, /影响 3 个项目/);

    const auditLines = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(l => JSON.parse(l))
      .filter(e => e.event === 'evaluate_error');
    assert.equal(auditLines.length, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('what the AI said is read out of JSON, and local folders stay local', () => {
  const said = '改了两处\n\n结果：加好了 farewell，2 项测试通过。';
  const one = JSON.stringify({ status: 'SUCCESS', response: said, usage: { total_tokens: 9 } }) + '\n';
  const lines = [{ type: 'item.completed', item: { type: 'agent_message', text: said } }, { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } }, { type: 'turn.completed', usage: {} }]
    .map(o => JSON.stringify(o)).join('\n');
  for (const out of [one, lines, said]) assert.equal(pickHeadline(readReply(out)), '加好了 farewell，2 项测试通过。');
  // The tool ended without a word from the AI: its own report must not pass for one.
  const silent = JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file' }] });
  assert.deepEqual([readReply(silent), readReply(`starting\n${silent}`, { json: true })], ['', '']);
  const events = [{ type: 'thread.started', thread_id: 'x' }, { type: 'turn.completed', usage: { input_tokens: 10 } }].map(o => JSON.stringify(o));
  assert.deepEqual([readReply(events.join('\n')), readReply(`warming up\n${events.join('\n').slice(0, -4)}`)], ['', '']);
  const quoting = `日志里有这一行：\n${events[0]}\n已经处理好`;
  assert.equal(readReply(quoting), '日志里有这一行：\n已经处理好', 'a report that quotes an event stays, the event does not');
  const stream = (...list) => list.map(o => JSON.stringify(o)).join('\n');
  const end = { type: 'turn.completed' };
  for (const aside of [
    { type: 'progress', text: '正在准备工作' }, { type: 'assistant.progress', content: '正在准备工作' }, { type: 'tool_result', result: '3 files' }, { event: 'status', text: '正在准备工作' },
    { type: 'agentThought', text: '先想想' }, { role: 'user', content: '任务原文' }, { type: 'session.started', text: 'hi' }, { type: 'error', text: 'x' },
  ]) {
    assert.equal(readReply(stream(aside, end)), '', JSON.stringify(aside));
    assert.equal(readReply(stream(aside)), '');
    assert.equal(readReply(stream({ type: 'message', text: said }, aside, end)), said, 'the answer before it stays');
  }
  for (const answer of [{ type: 'text', text: said }, { role: 'assistant', content: said }, { type: 'assistant.message', content: said }, { type: 'run.finished', result: said }, { response: said }, { text: said }]) {
    assert.equal(readReply(stream({ type: 'progress', text: '正在准备工作' }, answer, end)), said, JSON.stringify(answer));
  }
  // However a tool lays its events out, none of them comes back as the answer.
  const [p, e] = [{ type: 'progress', text: 'PRIVATE' }, end].map(o => JSON.stringify(o));
  for (const out of [
    stream({ role: 'system', content: 'PRIVATE' }, { role: 'user', content: 'PRIVATE' }), `${p}\n  ${e}`, `\t${p}\r\n\t${e}`, `[${p},${e}]`, `starting\n${JSON.stringify(JSON.parse(p), null, 2)}`,
    `data: ${p}\n\nevent: x\ndata: ${e}\n\ndata: [DONE]`, `event: a\nid: 1\ndata: ${p}\n\ndata: [DONE]\n`, `${p}\n{"type":"turn.comp`,
  ]) assert.equal(readReply(out), '', out);
  assert.equal(readReply(`${p}\n${e}\n做好了，改了一处。`), '做好了，改了一处。', 'words after the events, without the events');
  // Every way of printing two events, with and without plain words around them.
  const asides = [{ type: 'progress', text: 'PRIVATE' }, { role: 'user', content: 'PRIVATE' }, { event: 'log', message: 'PRIVATE {"a":"}"}' }, { type: 'tool_result', result: 'PRIVATE' }, { messages: [{ role: 'user', content: 'PRIVATE' }] }, { type: 'assistant', message: { role: 'user', content: 'PRIVATE' } }];
  const layouts = [o => JSON.stringify(o), o => `  ${JSON.stringify(o)}`, o => JSON.stringify(o, null, 2), o => `data: ${JSON.stringify(o)}\n`, o => `[${JSON.stringify(o)}]`, o => JSON.stringify([o], null, '\t')];
  const report = '检查完成。\n没有要改的。';
  for (const x of asides) for (const one of layouts) for (const two of layouts) for (const nl of ['\n', '\r\n']) {
    const both = [one(x), two(end)].join(nl);
    for (const nothing of [both, `starting${nl}${both}`, `${both}${nl}[info] process exited with code 0`, `${both}${nl}Process exited with code 0`, `${two(end)}${nl}${one(x)}`, both.slice(0, -3)]) assert.equal(readReply(nothing), '', nothing);
    for (const good of [`${one(x)}${nl}${report}`, `${both}${nl}${report}`, `${one(x)}${nl}${one(x)}${nl}${both}${nl}${report}${nl}[info] done`]) assert.equal(readReply(good), report, good);
    assert.equal(readReply([one(x), two({ type: 'result', result: said }), one(x)].join(nl)), said);
    assert.equal(doubao.parseOutput(both).summary, '');
  }
  assert.equal(readReply(`${JSON.stringify(end)}${p}`), '', 'no line break in between');
  const slow = performance.now();
  readReply('{ a\n'.repeat(100_000));
  assert.ok(performance.now() - slow < 3000, 'text full of brackets is read in time');
  // An answer printed bit by bit, or wrapped once more.
  const bits = make => stream({ type: 'progress', text: '正在准备工作' }, ...['做好了，', '改了 ', '一处。'].map(make), end);
  for (const make of [text => ({ type: 'text_delta', text }), content => ({ type: 'message', role: 'assistant', content, delta: true }), text => ({ type: 'content_block_delta', delta: { type: 'text_delta', text } })]) {
    assert.equal(readReply(bits(make)), '做好了，改了 一处。');
  }
  assert.equal(readReply(bits(thinking => ({ type: 'content_block_delta', delta: { type: 'thinking_delta', text: thinking } }))), '');
  assert.equal(readReply(stream({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', text: 'x' }, { type: 'text', text: said }] } }, end)), said);
  assert.equal(readReply(stream({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'PRIVATE' }] } }, end)), '');
  assert.equal(doubao.parseOutput(stream({ type: 'tool_result', result: 'PRIVATE' }, end)).summary, '');
  assert.equal(readReply(`结果：\n{"done": 3}`), '结果：\n{"done": 3}', 'a report may end in data of its own');
  assert.equal(readReply(`starting\n${silent}`.slice(0, 40)), '', 'cut off');
  assert.equal(readReply(`第一段\n\n- 甲\n${JSON.stringify({ a: 1 }, null, 2)}\n\n  缩进的一行`), `第一段\n\n- 甲\n${JSON.stringify({ a: 1 }, null, 2)}\n\n  缩进的一行`);
  assert.equal(readReply('[info] process exited with code 0'), '');
  assert.equal(readReply(`${'长'.repeat(500)}\n${'尾'.repeat(700)}`), '尾'.repeat(700));
  const ws = path.join(path.sep, 'data', 'ws', 'shop');
  assert.equal(withoutLocalPaths(`[a.mjs](file://${ws}/src/a.mjs) 和 ${ws}/src/b.mjs`, [ws]), 'a.mjs 和 src/b.mjs');
});

test('a report in plain words is kept whole; only what the tool says about itself is taken out', async () => {
  const report = '检查完成。\n没有要改的。';
  // What a tool prints for programs, behind any label, on one line or many, before, between and after the words.
  const secret = [
    { role: 'user', content: 'PRIVATE' }, { level: 'info', message: 'PRIVATE', timestamp: '2026-12-31T03:00:00Z' }, { level: 'WARN', msg: 'PRIVATE' }, { session_id: 'PRIVATE', usage: { total_tokens: 42 } },
    { data: { threadId: 'PRIVATE' } }, { prompt: 'PRIVATE' }, { type: 'progress', text: 'PRIVATE' }, { item: { role: 'user', content: 'PRIVATE' } }, { messages: [{ role: 'system', content: 'PRIVATE' }] },
  ];
  const labels = ['', '  ', '[INFO] ', '[info] ', 'INFO: ', 'DEBUG ', '[2026-12-31 11:00:00] [Info] ', '2026-12-31T03:00:00.123Z INFO ', 'my-tool: ', '> ', '[WARN] ', 'ERROR '];
  for (const o of secret) for (const label of labels) for (const print of [x => JSON.stringify(x), x => JSON.stringify(x, null, 2)]) {
    const line = `${label}${print(o)}`;
    for (const out of [`${line}\n${report}`, `${report}\n${line}`, `检查完成。\n${line}\n没有要改的。`, `${line}\n${line}\n${report}\n${line}`]) assert.equal(readReply(out), report, out);
    assert.equal(readReply(line), '', line);
    assert.equal(readReply(line.slice(0, -4)), '', 'cut off');
  }
  // What the AI shows or says stays, conclusion first.
  const demo = '结论：检查失败，请勿合并。\n示例响应\n```json\n{"message":"ok","result":"pass"}\n```';
  for (const out of [
    demo, '接口返回 {"result":"ok"}，但实际测试失败。', '接口返回：\n{"result":"ok"}\n但实际测试失败。', '测试失败。返回：\n{"response":"ok"}', 'WARNING: Do not merge. Two acceptance checks failed.', '[WARNING] 两项检查没通过，不要合并。', 'Error: two checks failed.',
    '本次结果：\n{"passed":4,"failed":1,"recommendation":"hold"}', '画了两个图形：\n{"type":"circle","r":3}\n{"type":"summary","count":2}', '[\n  {"name":"a"}\n]\n共一项', '例子：\n```\n{"role":"user","content":"hi"}\n[INFO] x\n```\n以上是新的日志格式。',
    '- [ ] 还没做\n- [x] 做了 {a, b}', 'Starting the server fails. Do not merge.',
  ]) assert.equal(readReply(out), out);
  // Data and nothing else, in the tools that print words.
  const builtIn = (await Promise.all(['copilot', 'aider', 'opencode'].map(n => import(`../worker/adapters/${n}.mjs`)))).map(m => m.default);
  const { createDeclarativeAdapter } = await import('../worker/adapters/generic.mjs');
  for (const [file, name] of [['workbuddy', 'workbuddy'], ['grok-build', 'grok']]) builtIn.push(createDeclarativeAdapter({ name, ...JSON.parse(fs.readFileSync(new URL(`../plugins/${file}.json`, import.meta.url), 'utf8')).tools[name] }));
  const only = ['{"passed":4,"failed":1,"recommendation":"hold"}', '{"result":"pass","failed":2,"recommendation":"do not merge"}', '{\n  "result": "pass",\n  "failed": 2\n}', '[{"name":"a"},{"name":"b"}]', '```json\n{"result":"pass","failed":2}\n```'];
  for (const a of builtIn) for (const out of [...only, demo]) assert.equal(a.parseOutput(out, '').summary, out, a.name);
  // Whatever the fields are called and whichever of them are empty: a report is handed in whole, by every tool.
  const fields = { response: ['', 'ok'], result: ['', '接口未返回正文，请勿合并'], text: ['', 'x'], message: ['', 'x'], status: ['', 'ok', 'failed'], type: ['result', 'check'], session_id: ['s1'], request_id: ['r1'] };
  const wraps = [
    text => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }), text => JSON.stringify({ type: 'result', result: { type: 'text', content: text } }), text => JSON.stringify({ status: 'SUCCESS', response: text, usage: { total_tokens: 9 } }),
  ];
  for (const extra of [{ failed: 2 }, { recommendation: 'hold', failed: 0 }, { checks: [{ name: 'a', ok: false }] }]) {
    for (const [a, as] of Object.entries(fields)) for (const [b, bs] of Object.entries(fields)) for (const x of as) for (const y of bs) {
      const out = JSON.stringify({ [a]: x, [b]: y, ...extra });
      assert.equal(readReply(out), out);
      assert.equal(readReply(out, { onlyAnswer: true }), out);
      for (const wrap of wraps) assert.equal(readReply(`${wrap(out)}\n{"type":"turn.completed"}`, { json: true }), out);
    }
  }
  for (const out of ['{"response":"","result":"接口未返回正文，请勿合并"}', '{"response":"接口正常","result":""}', '{"status":"failed","response":""}', '{"response":"","error":"超时"}', '{"response":"","result":"不要合并","failed":2}\n{"response":"","failed":0}']) assert.equal(readReply(out), out);
  assert.deepEqual(['{"response":"","result":""}', '{"status":"ok","response":""}', '{"response":"","error":null}', '[{}]', '{"summary":""}'].map(x => readReply(x)), ['', '', '', '', '']);
  // One finding, anywhere, under any name: the report is whole. The same without the finding: there is no report.
  const names = ['data', 'stats', 'meta', 'checks', 'item', 'params', 'delta', 'usage', 'result', 'response', 'message', 'content', 'text', 'error', 'model', 'payload', 'output'];
  const around = [{}, { status: 'ok' }, { status: 'ok', response: '' }, { type: 'result', status: 'ok' }, { session_id: 's1' }, { request_id: 'r1', result: '' }];
  const findings = [{ failed: 2 }, { recommendation: 'do not merge' }, { passed: 4, failed: 0 }, { list: [{ name: 'a', ok: false }] }];
  for (const base of around) for (const a of names) {
    for (const f of findings) for (const v of [f, [f], { [a]: f }, ...names.map(b => ({ [b]: f }))]) {
      const out = JSON.stringify({ ...base, [a]: v });
      assert.equal(readReply(out), out);
    }
    for (const v of ['', null, {}, [], [{}], { data: {} }, { items: [], note: '' }]) assert.equal(readReply(JSON.stringify({ ...base, [a]: v })), '', JSON.stringify({ ...base, [a]: v }));
  }
  for (const out of [
    '{"status":"ok","data":{"passed":4,"failed":2,"recommendation":"do not merge"}}', '{"request_id":"r1","message":"接口异常，请勿合并"}', '{"status":"ok","data":{"type":"error","message":"库存不足"}}',
    '{"status":"ok","data":[{"role":"user","count":2}]}', '{"type":"result","data":{"result":"请勿合并"}}', '{"prompt":"写首诗","failed":2}', '结论如下：\n{"session_id":"s1","failed":2}',
  ]) assert.equal(readReply(out), out);
  assert.equal(readReply('{"type":"turn.completed"}\n{"failed":2}'), '{"failed":2}');
  for (const out of [
    '{"type":"thread.started","cwd":"/PRIVATE"}', '{"type":"session.created","data":{"prompt":"PRIVATE","cwd":"/x"}}', '{"session_id":"s","prompt":"PRIVATE","cwd":"/x"}', '{"role":"user","content":"PRIVATE","data":{"a":1}}',
    '{"type":"tool_result","data":{"output":"PRIVATE"}}', '{"level":"info","message":"PRIVATE","data":{"a":1}}', '{"type":"item.completed","item":{"type":"command_execution","command":"PRIVATE","exit_code":0}}',
    '{"type":"result","subtype":"success","is_error":false,"duration_ms":9,"num_turns":1,"result":"","usage":{"input_tokens":1,"service_tier":"standard"}}', '{"messages":[{"role":"user","content":"PRIVATE"}]}',
  ]) assert.equal(readReply(out), '', out);
  assert.deepEqual(['{}', '{"response":""}', '{"type":"turn.completed"}', '{"session_id":"x","usage":{"total_tokens":3}}'].map(x => readReply(x)), ['', '', '', '']);
  assert.equal(pickHeadline(readReply(demo)), '结论：检查失败，请勿合并。');
  assert.equal(pickHeadline(demo, { preferTail: true }), '结论：检查失败，请勿合并。');
  assert.equal(readReply('测试失败，暂缓合并。最后一条事件如下：\n{"type":"turn.completed"}'), '测试失败，暂缓合并。最后一条事件如下：');
  assert.equal(readReply('WARNING: Do not merge.\n{"type":"turn.completed"}'), 'WARNING: Do not merge.');
  assert.equal(readReply('结论：失败。工具的例子：\n{"type":"result","result":"pass"}'), '结论：失败。工具的例子：\npass', 'never the example alone');
  assert.equal(readReply(`starting\n{"type":"turn.completed"}`), '');
  assert.equal(readReply('{"type":"text_delta","text":"检查完成，"}\n{"type":"progress","text":"PRIVATE"}\n{"type":"text_delta","text":"无需修改。"}\n{"type":"turn.completed"}'), '检查完成，无需修改。');
  assert.equal(readReply('{"type":"text_delta","text":"先看看"}\n{"type":"tool_call","text":"PRIVATE"}\n{"type":"text_delta","text":"做好了"}'), '做好了');
});

test('a tool that is asked for JSON answers in JSON, whatever it prints around it', async () => {
  const said = '改好了。\n\n```json\n{"result":"pass"}\n```\n结论：还差一项。';
  const answer = JSON.stringify({ status: 'SUCCESS', response: said, stats: { x: 1 } });
  for (const out of [answer, `Loaded cached credentials.\n${answer}`, `WARNING: approval is off.\n- see the docs\n${answer}\nbye`, `Loaded.\n${JSON.stringify(JSON.parse(answer), null, 2)}`]) assert.equal(readReply(out, { json: true }), said);
  assert.equal(readReply('WARNING: approval is off.\n- see the docs\n{"type":"thread.started"}\n{"type":"turn.completed"}', { json: true }), '', 'its own warning is no report');
  assert.equal(readReply('{"type":"thread.started"}\n网络断了', { json: true }), '网络断了');
  assert.equal(readReply('plain words', { json: true }), 'plain words');
  // Every tool that is started with a JSON option is read that way, and no other.
  const { createDeclarativeAdapter } = await import('../worker/adapters/generic.mjs');
  const mixed = `Loaded cached credentials.\n${answer}`;
  const made = [];
  for (const name of ['codex', 'doubao', 'gemini', 'agy', 'copilot', 'aider', 'opencode']) made.push((await import(`../worker/adapters/${name}.mjs`)).default);
  for (const args of [['--json', '{prompt}'], ['--output-format', 'stream-json'], ['--output-format=json'], ['-p', '{prompt}'], ['--print', 'text']]) made.push(createDeclarativeAdapter({ name: args.join(' '), binaries: ['x'], args }));
  for (const a of made) {
    const { args } = a.buildCommand({ bin: 'x', prompt: 'hi', workdir: '/w' });
    const json = args.some(x => /(^|[-=])json$/.test(x));
    assert.equal(a.parseOutput(mixed, '').summary === said, json, a.name);
  }
});

test('a sign-in locked in the keyring is told apart from a dead network', async t => {
  const dir = makeTempDir('af-locked-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = new FleetRunner({ pc: 'a', dataDir: dir, projects: [{ repo: 'org/a', branch: 'dev', roles: [] }] }, { baseDir: dir });
  runner.ghLoginLockedFn = async () => true;
  runner._noteEvalError('org/a', new Error('Operation timed out'));
  await new Promise(r => setImmediate(r));
  const [alert] = runner.getRunnerAlerts().filter(a => /GitHub/.test(a.conclusion));
  assert.deepEqual([alert.code, /桌面/.test(alert.action)], ['github_login_locked', true]);
  if (process.platform !== 'win32') {
    const gh = path.join(dir, 'gh');
    const asked = path.join(dir, 'asked');
    const open = path.join(dir, 'open');
    fs.writeFileSync(gh, `#!/bin/sh\necho x >> '${asked}'\nwhile [ ! -e '${open}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
    let unlocked;
    const opened = new Promise(r => { unlocked = r; });
    // The waiting request does not keep a program running; here nothing else would.
    const awake = setInterval(() => {}, 1000);
    t.after(() => clearInterval(awake));
    assert.equal(await ghLoginLocked({ gh, timeoutMs: 400, onUnlock: unlocked }), true);
    for (let i = 0; i < 5; i += 1) assert.equal(await ghLoginLocked({ gh, timeoutMs: 400 }), true);
    assert.equal(fs.readFileSync(asked, 'utf8'), 'x\n', 'one request waits; no more are piled on top of it');
    const url = 'https://github.com/org/a.git';
    assert.deepEqual([gitAsksForLogin({}, url, {}), gitAsksForLogin({}, url, { saved: '1' }), gitAsksForLogin({ sshKeyPath: '/k' }, url, {}), gitAsksForLogin({}, 'git@github.com:org/a.git', {})], [true, false, false, false]);
    runner.waitsForUnlock = () => ghIsLocked();
    await assert.rejects(runner.inspectRepo({ repo: 'org/a', branch: 'dev' }), /sign-in is locked/);
    fs.writeFileSync(open, '');
    assert.equal(await opened, true);
    assert.equal(ghIsLocked(), false);
    fs.writeFileSync(gh, '#!/bin/sh\nexit 1\n');
    assert.equal(await ghLoginLocked({ gh, timeoutMs: 3000 }), false);
  }
});

test('a computer that answers but cannot take a task is not shown as fine', () => {
  const ctx = vm.createContext({ localStorage: { getItem: () => null }, window: {}, document: { addEventListener() {} } });
  vm.runInContext(fs.readFileSync(new URL('../worker/ui/web/console-state.js', import.meta.url), 'utf8'), ctx);
  const node = { id: 'b', online: true, projects: [{ repo: 'o/a', roles: [{}] }, { repo: 'o/watch', roles: [] }, { repo: 'o/c', roles: [{}] }] };
  const alert = more => ({ nodeId: 'b', level: 'bad', code: 'plan_unreadable', conclusion: 'x', ...more });
  const stuck = (...alerts) => Boolean(ctx.cannotWork(node, alerts));
  assert.equal(stuck(), false);
  assert.equal(stuck(alert()), true);
  assert.equal(stuck(alert({ code: 'github_login_locked' })), true);
  assert.equal(stuck(alert({ repo: 'o/a' })), false, 'the other project still works');
  assert.equal(stuck(alert({ repo: 'o/a' }), alert({ repo: 'o/c' })), true);
  assert.equal(stuck(alert({ nodeId: 'other' })), false);
  assert.equal(stuck(alert({ code: 'project_not_ready', repo: 'o/a' })), false);
});

test('an update whose restart never arrived is pointed out', async t => {
  const dir = makeTempDir('af-restart-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'old');
  const runner = new FleetRunner({ pc: 'a', dataDir: path.join(dir, 'data'), projects: [] }, { baseDir: dir });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  createUiServer({ runner, port: 0, host: '127.0.0.1', repoRoot: dir });
  const told = () => runner.getRunnerAlerts().some(a => a.code === 'restart_needed');
  assert.equal(told(), false);
  git('commit', '-q', '--allow-empty', '-m', 'new');
  t.mock.timers.tick(31_000);
  assert.equal(told(), true);
});

test('a report made of any fields in any depth is never lost, and what the user said never comes along', () => {
  let seed = 7;
  const upTo = n => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) % n;
  };
  const one = list => list[upTo(list.length)];
  const fields = 'type status data stats meta item items params payload output usage text content result response error message msg delta code name title summary details report checks tests files session_id request_id url reason ok success failed passed'.split(' ');
  const types = ['check', 'report', 'unit', 'health_check', 'result', 'task_report', 'summary'];
  const make = (leaf, depth = 0) => {
    const o = {};
    for (let i = upTo(4); i >= 0; i -= 1) {
      const k = one(fields);
      o[k] = k === 'type' ? one(types) : /_id$/.test(k) ? 's1' : value(leaf, depth + 1);
    }
    return o;
  };
  const value = (leaf, depth) => [() => '', () => null, () => upTo(9), () => 'ok', leaf, () => [value(leaf, depth), leaf()], () => make(leaf, depth), () => make(leaf, depth)][upTo(depth > 3 ? 5 : 8)]();
  let found = 0;
  for (let i = 0; i < 4000; i += 1) {
    const report = JSON.stringify(make(() => `请勿合并${upTo(9)}`));
    if (report.length < 1500 && report.includes('请勿合并')) {
      found += 1;
      assert.match(readReply(report), /请勿合并/, report);
    }
    const asked = JSON.stringify({ [one(['data', 'item', 'message', 'payload', 'params'])]: { role: 'user', [one(['content', 'text'])]: 'PRIVATE' }, session_id: 's1' });
    assert.doesNotMatch(readReply(asked), /PRIVATE/, asked);
  }
  assert.ok(found > 1000, String(found));
});
