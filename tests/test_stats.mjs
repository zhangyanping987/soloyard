import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildRecords, filterRecords, readDeliveries, readRuns, readUsage, summarize } from '../worker/lib/stats.mjs';

const stamp = '2026-12-28';
const did = (who, time, used = '20 分钟', rest = '，好了') => `执行：${who}，完成 ${stamp} ${time} +0800（用时 ${used}）${rest}`;
const iso = hm => new Date(`${stamp}T${hm}:00+08:00`).toISOString();

test('sent back once, then accepted: one task, two runs, one redo, not passed at first', () => {
  const runs = [
    { runId: 'a', kind: 'run', repo: 'o/r', task: 5, role: 'dev-1', pc: 'pc-a', cli: 'mock', model: '', startedAt: iso('09:40'), endedAt: iso('10:01'), status: 'done', usage: { cost: { amount: 0.5, currency: 'USD' } } },
    { runId: 'b', kind: 'run', repo: 'o/r', task: 5, role: 'dev-1', pc: 'pc-a', cli: 'mock', model: '', startedAt: iso('10:30'), endedAt: iso('10:50'), status: 'done' },
  ];
  const note = `做个东西；${did('dev-1@pc-a（mock）', '10:00')}；打回 ${stamp} 10:10 +0800（负责人 AI lead@hub）：少了测试；${did('dev-1@pc-a（mock）', '10:50')}；验收通过 ${stamp} 11:00 +0800（负责人 AI lead@hub）`;
  // Two computers reporting the same run, and the same task seen on two boards.
  const { records } = buildRecords({ runs: [...runs, ...runs], tasks: [{ repo: 'o/r', id: 5, title: 'T', note }, { repo: 'o/r', id: 5, title: 'T', note }] });
  const [r] = summarize(records);
  assert.deepEqual([r.tasks, r.runs, r.accepted, r.redo, r.judged, r.firstPass], [1, 2, 1, 1, 1, 0]);
  assert.deepEqual(r.usage, { runs: 1, tokens: null, costs: { USD: 0.5 } });
  assert.equal(r.minutes, 41);
});

test('the verdict goes to the AI that handed the work in', () => {
  const note = `${did('dev-1@pc-a（one）', '10:00')}；打回 ${stamp} 10:10 +0800：不对；${did('dev-2@pc-b（two）', '11:00', '1 小时 5 分')}；验收通过 ${stamp} 11:10 +0800`;
  const { records } = buildRecords({ tasks: [{ repo: 'o/r', id: 1, title: 'T', note }] });
  const by = Object.fromEntries(summarize(records).map(r => [r.key, r]));
  assert.deepEqual([by.one.redo, by.one.judged, by.one.firstPass, by.one.accepted], [1, 1, 0, 0]);
  assert.deepEqual([by.two.redo, by.two.judged, by.two.accepted, by.two.minutes], [0, 0, 1, 65]);
});

test('stuck work sent out again is no rejection; wording in the request is not a verdict', () => {
  const note = `验收：两张图；等 3 验收通过；${did('dev-1@pc-a（m）', '10:00', '30 秒', '，阻塞：缺图')}；打回 ${stamp} 10:10 +0800：图补好了；${did('dev-1@pc-a（m）', '10:30')}；验收通过 ${stamp} 10:40 +0800`;
  assert.deepEqual(readDeliveries(note).map(d => [d.blocked, d.verdict]), [[true, ''], [false, 'accept']]);
  const [r] = summarize(buildRecords({ tasks: [{ repo: 'o/r', id: 1, note }] }).records);
  assert.deepEqual([r.redo, r.blocked, r.judged, r.firstPass], [0, 1, 1, 1]);
  // Accepted, then reopened.
  assert.deepEqual(readDeliveries(`${did('d@p（m）', '10:00')}；曾通过验收 ${stamp} 10:10 +0800；打回 ${stamp} 10:20 +0800：漏了`).map(d => d.verdict), ['redo']);
  // Sent back by mistake and accepted as it was.
  assert.deepEqual(readDeliveries(`${did('d@p（m）', '10:00')}；打回 ${stamp} 10:10 +0800：看错了；验收通过 ${stamp} 10:20 +0800`).map(d => d.verdict), ['accept']);
  assert.deepEqual(readDeliveries('由 dev-1 做；做法见 docs/tasks/1.md'), []);
});

test('runs are read once each, also those without an end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-stats-'));
  try {
    const base = { pc: 'pc-a', repo: 'o/r', task: 1, role: 'dev-1', cli: 'mock' };
    const log = [
      { ts: iso('10:00'), event: 'run_start', runId: 'a', ...base, model: 'm1' }, { ts: iso('10:20'), event: 'run_end', runId: 'a', status: 'done', finishedAt: iso('10:10'), usage: { tokens: 9 }, ...base },
      { ts: iso('11:00'), event: 'run_start', runId: 'b', ...base }, { ts: iso('12:00'), event: 'run_start', runId: 'c', ...base },
      { ts: iso('12:10'), event: 'review_start', runId: 'd', ...base, role: 'lead' }, { ts: iso('12:12'), event: 'task_review', runId: 'd', verdict: 'accept', ...base },
      { ts: iso('12:13'), event: 'task_review', verdict: 'accept', repo: 'o/r', task: 1 },
    ];
    fs.writeFileSync(path.join(dir, 'audit.log.1'), JSON.stringify(log[0]) + '\nnot json\n');
    fs.writeFileSync(path.join(dir, 'audit.log'), log.map(l => JSON.stringify(l)).join('\n'));
    const runs = readRuns(dir, { active: new Set(['c']) });
    assert.deepEqual(runs.map(r => [r.runId, r.kind, r.status]), [['a', 'run', 'done'], ['b', 'run', 'interrupted'], ['c', 'run', 'running'], ['d', 'review', 'done']]);
    assert.equal(runs[0].endedAt, iso('10:10'));
    const { records, reviews } = buildRecords({ runs });
    assert.deepEqual([records.length, reviews.length], [3, 1]);
    assert.deepEqual([filterRecords(records, { model: 'm1' }).length, filterRecords(records, { model: 'unknown' }).length, filterRecords(records, { since: Date.parse(iso('11:30')) }).length, filterRecords(records, { repo: 'x/y' }).length], [1, 2, 1, 0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('usage is only what the tool reported', () => {
  assert.equal(readUsage('done\n{"text":"the cost is 5"}'), null);
  assert.deepEqual(readUsage('{"type":"result","total_cost_usd":0.12,"usage":{"input_tokens":100,"output_tokens":20}}'), { tokens: 120, cost: { amount: 0.12, currency: 'USD' } });
  assert.deepEqual(readUsage('', [{ usage: { cost: { amount: 3, currency: 'CNY' } } }]), { cost: { amount: 3, currency: 'CNY' } });
});
