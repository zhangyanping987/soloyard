import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import codex from '../worker/adapters/codex.mjs';
import copilot from '../worker/adapters/copilot.mjs';
import doubao from '../worker/adapters/doubao.mjs';
import gemini from '../worker/adapters/gemini.mjs';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { cliInfoStale, loadCliInfo, parseFacts, parseModels, readCliInfo, saveCliInfo } from '../worker/lib/cli-info.mjs';
import { effortLevelsOf, resolveEffort } from '../worker/lib/model-policy.mjs';
import { listPlugins, normalizePlugin, toolOf } from '../worker/lib/plugins.mjs';
import { runAcpProcess } from '../worker/lib/acp-client.mjs';
import { applyProjectUpsert } from '../worker/lib/config-store.mjs';
import { appendPlanTask } from '../worker/lib/tasks-cli.mjs';
import { parseMarkdownPlan } from '../worker/sources/markdown-plan.mjs';

// The answers below are cut from what the real tools print.
const REAL = {
  codex: JSON.stringify({ models: [
    { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], visibility: 'list', context_window: 272000 },
    { slug: 'internal-review', display_name: 'x', visibility: 'hide' },
  ] }),
  doubao: '[cli-chat] {"level":"info"}\n{"type":"result","result":{"type":"model_list","models":[{"id":"9","name":"Auto","is_default":true,"efforts":["low","medium"],"default_effort":"medium"}]}}\n',
  workbuddy: JSON.stringify({ ok: true, count: 1, models: [{ id: 'glm-5.4', name: 'GLM-5.4', isDefault: false, credits: 'x0.40', maxInputTokens: 200000, supportsImages: true, reasoning: { effort: 'high' } }] }, null, 2),
  cursor: 'Available models\n\nauto - Auto (current, default)\ncursor-grok-4.5-high - Grok 4.5\n\nTip: use --model <id>\n',
  agy: 'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n',
  opencode: 'opencode/big-pickle\nopenrouter/z-ai/glm-5.4:free\n',
};

test('every tool that can list its models is read in its own format', () => {
  const read = cli => parseModels(toolOf(cli).models, REAL[cli]);
  assert.deepEqual(read('codex'), [{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'high'], effort: 'low', context: 272000 }]);
  assert.deepEqual(read('doubao'), [{ id: '9', name: 'Auto', isDefault: true, efforts: ['low', 'medium'], effort: 'medium' }]);
  assert.deepEqual(read('workbuddy'), [{ id: 'glm-5.4', name: 'GLM-5.4', effort: 'high', rate: 'x0.40', context: 200000, images: true }]);
  assert.deepEqual(read('cursor'), [{ id: 'auto', name: 'Auto', isDefault: true }, { id: 'cursor-grok-4.5-high', name: 'Grok 4.5' }]);
  assert.deepEqual(read('agy'), [{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }]);
  assert.deepEqual(read('opencode').map(m => m.id), ['opencode/big-pickle', 'openrouter/z-ai/glm-5.4:free']);
  assert.deepEqual(parseModels(toolOf('codex').models, 'Error: not logged in'), []);
  // A name that could be read as an option or a web address never becomes a model.
  assert.deepEqual(parseModels({ list: 'm', id: 'id' }, JSON.stringify({ m: [{ id: '--danger' }, { id: 'https://x.test' }, { id: 5 }] })).map(m => m.id), ['5']);
});

test('only the listed facts are kept, never the account', () => {
  const spec = toolOf('cursor').facts[0];
  const facts = parseFacts(spec, JSON.stringify({ cliVersion: '1', latestVersion: '2', subscriptionTier: 'Pro', userEmail: 'a@b.test' }));
  assert.deepEqual(facts, { version: '1', latestVersion: '2', plan: 'Pro' });
});

test('a failed reading keeps the last good list, and is tried again the next day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-info-'));
  try {
    const ask = out => readCliInfo('codex', { bin: 'codex', env: {}, cwd: dir, sandboxOpts: { useBwrap: false }, spawnFn: async () => ({ stdout: out }) });
    saveCliInfo(dir, 'codex', await ask(REAL.codex));
    const later = saveCliInfo(dir, 'codex', await ask('network error'));
    assert.equal(later.models.length, 1);
    assert.match(later.error, /没读到/);
    assert.equal(cliInfoStale(later), false);
    assert.equal(cliInfoStale(later, Date.now() + 25 * 3_600_000), true);
    assert.equal(cliInfoStale(null), true);
    assert.equal(saveCliInfo(dir, 'codex', await ask(REAL.codex)).error, undefined);
    assert.equal(loadCliInfo(dir).codex.models[0].id, 'gpt-6.3-astra');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the effort comes from the task, then the role, then the tool, and only where it is understood', () => {
  const base = { config: { modelProfiles: { codex: { effort: 'medium' } } }, role: { cli: 'codex', effort: 'high' }, adapter: codex };
  assert.deepEqual(resolveEffort({ ...base, task: { effort: 'low' } }), { source: 'task', effort: 'low' });
  assert.equal(resolveEffort(base).source, 'role');
  assert.equal(resolveEffort({ ...base, role: { cli: 'codex' } }).source, 'cli');
  assert.deepEqual(resolveEffort({ adapter: codex }), { effort: undefined });
  // Meant for another tool, or a backup tool has taken over.
  assert.equal(resolveEffort({ role: { cli: 'codex' }, task: { effort: 'low', modelCli: 'doubao' }, adapter: codex }).effort, undefined);
  assert.equal(resolveEffort({ role: { cli: 'codex', effort: 'high' }, adapter: doubao }).effort, undefined);
  // The model says which levels it has.
  const info = { models: [{ id: 'hy', efforts: ['high'] }] };
  const no = resolveEffort({ role: { cli: 'doubao', effort: 'low' }, adapter: doubao, info, model: 'hy' });
  assert.equal(no.effort, undefined);
  assert.match(no.note, /没有“low”/);
  assert.match(resolveEffort({ role: { cli: 'gemini', effort: 'low' }, adapter: gemini }).note, /不能指定/);
  // Copilot refuses an effort while it picks the model itself.
  assert.match(resolveEffort({ role: { cli: 'copilot', effort: 'low' }, adapter: copilot }).note, /先选定模型/);
  assert.equal(resolveEffort({ role: { cli: 'copilot', effort: 'low' }, adapter: copilot, model: 'gpt-x' }).effort, 'low');
  assert.deepEqual(effortLevelsOf(gemini), []);
});

test('each tool gets the effort in its own words, and nothing when none was chosen', () => {
  const args = (a, effort) => a.buildCommand({ bin: 'x', prompt: 'P', workdir: '/w', model: 'm', effort }).args.join(' ');
  assert.match(args(codex, 'high'), /-c model_reasoning_effort="high" P$/);
  assert.match(args(doubao, 'high'), /--effort high/);
  assert.match(args(copilot, 'high'), /--reasoning-effort high/);
  for (const a of [codex, doubao, copilot]) assert.doesNotMatch(args(a, undefined), /effort/);
  const own = createDeclarativeAdapter({ name: 'own', binaries: ['own'], args: ['--think', '{effort}', '{prompt}'] });
  assert.equal(args(own, 'low'), '--think low P');
  assert.equal(args(own, ''), 'P');
  assert.deepEqual(effortLevelsOf(own), ['low', 'medium', 'high']);
});

test('task and role keep their effort when saved, and a wrong word is refused', () => {
  const { content } = appendPlanTask('', { title: 'Think hard', assignee: 'dev-1', effort: 'high', modelCli: 'codex' });
  const task = parseMarkdownPlan(content).tasks[0];
  assert.equal(task.effort, 'high');
  assert.equal(task.modelCli, 'codex');
  assert.throws(() => appendPlanTask('', { title: 'x', effort: 'very; rm -rf' }), /思考强度/);
  const config = { projects: [] };
  const role = effort => ({ repo: 'a/b', roles: [{ id: 'dev-1', cli: 'codex', effort }] });
  assert.equal(applyProjectUpsert(config, role('high')).project.roles[0].effort, 'high');
  assert.equal(applyProjectUpsert(config, role('')).project.roles[0].effort, undefined);
  assert.throws(() => applyProjectUpsert(config, role('loud')), /思考强度/);
});

test('an ACP tool is told how hard to think through its own setting, and works on when it refuses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acp-effort-'));
  const server = path.join(dir, 'acp.mjs');
  fs.writeFileSync(server, `
    import readline from 'node:readline';
    const say = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
    let level = 'none';
    readline.createInterface({ input: process.stdin }).on('line', l => {
      const m = JSON.parse(l);
      if (m.method === 'initialize') say({ id: m.id, result: { agentCapabilities: {} } });
      if (m.method === 'session/new') say({ id: m.id, result: { sessionId: 's1', configOptions: process.argv[2] === 'plain' ? [] : [{ id: 'thought_level', category: 'thought_level' }] } });
      if (m.method === 'session/set_config_option') {
        if (m.params.value === 'max') return say({ id: m.id, error: { message: 'no such level' } });
        level = m.params.configId + '=' + m.params.value;
        say({ id: m.id, result: { configOptions: [] } });
      }
      if (m.method === 'session/prompt') {
        say({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'level ' + level } } } });
        say({ id: m.id, result: {} });
      }
    });`);
  try {
    const run = (effort, ...extra) => runAcpProcess(process.execPath, [server, ...extra], { cwd: os.tmpdir(), env: process.env, prompt: 'go', effort, timeoutMs: 15_000 });
    const [set, none, refused, plain] = await Promise.all([run('high'), run(null), run('max'), run('high', 'plain')]);
    assert.deepEqual([set, none, refused, plain].map(r => [r.code, r.stdout]), [[0, 'level thought_level=high'], [0, 'level none'], [0, 'level none'], [0, 'level none']]);
    assert.match(refused.stderr, /was not taken/);
    assert.match(plain.stderr, /no effort setting/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a plugin of your own can say how to list its models, and mistakes are named', () => {
  const plugin = models => normalizePlugin({ id: 'mine', label: 'Mine', tools: { mine: { binaries: ['mine'], args: ['{prompt}'], models } } });
  assert.equal(plugin({ args: ['ls'], line: '^(?<id>\\S+)$' }).tools.mine.models.line, '^(?<id>\\S+)$');
  assert.throws(() => plugin({ args: ['ls'] }), /list 和 id/);
  assert.throws(() => plugin({ args: ['ls'], line: '(' }), /正则/);
  assert.throws(() => plugin({ args: ['ls'], line: '^x$' }), /\?<id>/);
  assert.ok(listPlugins().filter(p => Object.values(p.tools).some(t => t.models)).length >= 5);
});
