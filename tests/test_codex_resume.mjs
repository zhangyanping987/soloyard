import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureCodexThread, codexCheckpoint, codexResumeArgs } from '../worker/lib/codex-resume.mjs';
import { rememberSession, findSession } from '../worker/lib/sessions.mjs';
import codex from '../worker/adapters/codex.mjs';

const id = '01234567-89ab-7cde-8123-456789abcdef';
const event = JSON.stringify({ type: 'thread.started', thread_id: id });
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-thread-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const workspaceDir = path.join(dir, 'some work');
  fs.mkdirSync(workspaceDir);
  return { dir, run: { repo: 'org/sample', task: 2, cli: 'codex', model: 'sample-model', accountId: 'one',
    pc: 'unit', role: 'dev', runId: 'interrupted', workspaceDir } };
};

test('captures a fragmented native first event even if the log tail later rolls over', () => {
  for (let i = 0; i <= event.length; i++) {
    const reader = captureCodexThread();
    reader.write('\r\n' + event.slice(0, i));
    reader.write(event.slice(i) + '\r\n');
    reader.write('x'.repeat(4_000_000));
    assert.equal(reader.finish(), id);
  }
  const reader = captureCodexThread();
  reader.write(event);
  assert.equal(reader.finish(), id);
});

test('invalid or nested output cannot silently select the latest session', () => {
  for (const line of ['broken', 'x'.repeat(20000), event.replace(id, '--last'), JSON.stringify({ output: JSON.parse(event) })]) {
    const reader = captureCodexThread();
    reader.write(line + '\n' + event + '\n');
    assert.equal(reader.finish(), null);
  }
  assert.equal(codex.supportsResume, false);
});

test('a saved thread survives disk reload only in its original scope and does not change draft contents', t => {
  const { dir, run } = fixture(t);
  const draft = path.join(run.workspaceDir, 'draft.txt');
  fs.writeFileSync(draft, 'unfinished');
  const key = run.repo + ':' + run.task;
  rememberSession(dir, key, codexCheckpoint(run, id));
  const saved = findSession(dir, key, run);
  const prompt = '--do not parse this as a flag';
  const args = codexResumeArgs(saved, run, prompt);
  assert.deepEqual(args.slice(-4), ['resume', id, '--', prompt]);
  assert.ok(args.includes('workspace-write') && args.includes('sample-model'));
  assert.ok(!args.includes('--last'));
  assert.equal(findSession(dir, key, { ...run, now: saved.at + 8 * 86400000 }), null);
  assert.throws(() => codexResumeArgs(null, run, prompt));
  for (const [key, value] of Object.entries({ repo: 'other/org', task: 3, role: 'qa', model: 'other',
    accountId: 'two', cli: 'other', pc: 'remote', runId: 'new' })) {
    assert.throws(() => codexResumeArgs(saved, { ...run, [key]: value }, prompt));
  }
  assert.throws(() => codexResumeArgs({ ...saved, sessionId: '--last' }, run, prompt));
  assert.equal(fs.readFileSync(draft, 'utf8'), 'unfinished');
});

test('refuses replaced or linked folders and does not pass a literal default model', t => {
  const { dir, run } = fixture(t);
  delete run.model;
  const saved = codexCheckpoint(run, id);
  assert.ok(!codexResumeArgs(saved, run, 'continue').includes('--model'));
  const backup = path.join(dir, 'original');
  fs.renameSync(run.workspaceDir, backup);
  fs.mkdirSync(run.workspaceDir);
  assert.throws(() => codexResumeArgs(saved, run, 'continue'));
  const alias = path.join(dir, 'shortcut');
  fs.symlinkSync(backup, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => codexCheckpoint({ ...run, workspaceDir: alias }, id));
});
