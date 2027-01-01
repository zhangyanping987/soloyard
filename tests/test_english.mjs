import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliFiles, missingEnglish, serverFiles, stringsIn, webFiles } from '../scripts/i18n-scan.mjs';
import { inTheirLanguage, langOf, systemLocale, toEnglish } from '../worker/lib/lang.mjs';

const BIN = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));

test('everything a person can read has English', () => {
  assert.deepEqual([...missingEnglish([...webFiles(), ...serverFiles(), ...cliFiles()])], []);
});

test('the scanner sees strings, not comments or patterns', () => {
  const src = "// 注释\nconst a = /[中]'/; const b = '文字'; const c = `甲${x ? '乙' : `丙${y}`}丁`; const d = 6 / 2; const e = '尾';";
  assert.deepEqual(stringsIn(src).map(s => s.text).sort(), ['丙{}', '乙', '尾', '文字', '甲{}丁'].sort());
});

test('values inside a sentence are kept, and what people wrote themselves is left alone', () => {
  assert.equal(toEnglish('没更新成：网络不通'), 'Update failed: No network');
  assert.equal(toEnglish('已释放 org/demo 任务 #7，别的电脑可以重新接'), 'Released task #7 of org/demo. Another machine can take it');
  assert.equal(toEnglish('  没登录成。复制下面的命令，到 gpu-1 的终端里运行试试。'), '  Sign-in failed. Copy the command below and try it in a terminal on gpu-1.');
  assert.equal(toEnglish('    [红灯] 本机磁盘只剩 0.6GB（安全线 15GB） → 请先清理旧备份或缓存，否则将暂停领新任务'), '    [Problem] Only 0.6GB of disk left on this machine (safe level 15GB) → Remove old backups or caches, or no new tasks will be taken');
  assert.equal(toEnglish('laptop 磁盘还剩 5GB，不多了'), 'laptop has 5GB of disk space left, not much');
  assert.equal(toEnglish('laptop 磁盘只剩 4.7GB，先不接新任务了'), 'laptop has only 4.7GB of disk space left, so no new task starts');
  assert.equal(toEnglish('laptop 没有文件隔离，AI 能碰到项目以外的文件'), 'laptop has no file isolation; AIs can reach files outside the project');
  for (const own of ['修复登录页按钮颜色', '首页 的设置', '给商店加一个购物车页面']) assert.equal(toEnglish(own), own);
});

test('a config without a language stays Chinese; a new one follows the system', () => {
  const saved = process.env.AGENT_FLEET_LANG;
  delete process.env.AGENT_FLEET_LANG;
  try {
    assert.equal(langOf({}), 'zh');
    assert.equal(langOf({ ui: { locale: 'zh-CN' } }), 'zh');
    assert.equal(langOf({ ui: { locale: 'en-US' } }), 'en');
    assert.equal(inTheirLanguage('做这个', {}), '做这个');
    assert.match(inTheirLanguage('做这个', { ui: { locale: 'en-US' } }), /^做这个\n\n[^]*in English/);
  } finally { if (saved !== undefined) process.env.AGENT_FLEET_LANG = saved; }
  assert.equal(systemLocale({ LANG: 'zh_CN.UTF-8' }), 'zh-CN');
  assert.equal(systemLocale({ LANG: 'de_DE.UTF-8' }), 'en-US');
  assert.equal(systemLocale({}, 'zh-Hans-CN'), 'zh-CN');
});

test('the command line speaks English, but output for programs is not touched', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lang-'));
  const cfg = path.join(home, 'worker.json');
  const run = (...a) => execFileSync(process.execPath, [BIN, ...a, '--config', cfg], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_FLEET_LANG: '' } });
  try {
    fs.writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, pc: '甲', projects: [], ui: { locale: 'en-US' } }));
    assert.match(run('status'), /Machine name: 甲/);
    assert.doesNotMatch(run('help'), /[\u4e00-\u9fff]/);
    assert.equal(JSON.parse(run('status', '--json')).pc, '甲');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
