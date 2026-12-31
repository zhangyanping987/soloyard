// Each AI on this computer checks itself once and reports what it can do, what blocks it and what is missing.
// Answers with a known truth (a command's output, the colour of a picture) are verified here, not taken on trust.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadAdapters } from '../adapters/index.mjs';
import { assertCliEnabled } from './config-store.mjs';
import { launchCli } from './doctor.mjs';
import { removeTempDir } from './platform.mjs';
import { withSessionTitle } from './roles.mjs';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

const REPORT_FILE = 'selfcheck.json';
const COLORS = { red: [220, 30, 30], green: [30, 170, 60], blue: [30, 70, 220], yellow: [245, 220, 40], black: [10, 10, 10], white: [250, 250, 250] };
export const ABILITIES = { files: '读写文件', commands: '运行命令', web: '上网', seeImage: '看图', makeImage: '出图', browser: '开浏览器' };

export function solidPng([r, g, b], size = 64) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([r, g, b])))]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return ~c >>> 0;
}

export function buildSelfCheckPrompt() {
  return `请检查你自己在这台电脑上能做什么。只在当前文件夹里写文件，只看不改：不装软件，不改设置，不删东西，不打开也不操作桌面软件，不生成图片和视频。
每项真的试过再写；没试过写 "untested"，不要猜。不要写邮箱、手机号、密钥、令牌、IP。

1. 运行 node probe.mjs，记下它输出的那串字符
2. 看图片 probe.png 是什么颜色（只能靠看图功能，不许用程序读像素）：${Object.keys(COLORS).join(' / ')}，看不了就写 "cannot"
3. 打开 https://example.com 看能不能上网；再看有没有能用的浏览器（无界面的也算）
4. 看看这台电脑装了哪些桌面 AI 软件（豆包、WorkBuddy、Grok Bot、Grok Build（原 Cursor）等），只看安装文件夹
5. 想想你平时写代码还缺什么工具，或者被什么挡住

把结果写进当前文件夹的 ${REPORT_FILE}，格式照这样，不要多写别的文件：
{
  "model": "你用的模型，不知道写 unknown",
  "commandOutput": "第 1 步的输出",
  "imageColor": "第 2 步的颜色",
  "abilities": { "web": "yes 或 no 或 untested", "makeImage": "有没有出图功能，不用真的出", "browser": "" },
  "skills": ["能用的技能、插件、MCP 名字，最多 20 个"],
  "desktopApps": [{ "name": "", "version": "" }],
  "blocked": ["被什么挡住过"],
  "missing": [{ "name": "缺的工具", "why": "为什么需要" }],
  "summary": "一句话总结"
}`;
}

const text = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v, max, pick) => (Array.isArray(v) ? v : []).map(pick).filter(Boolean).slice(0, max);
const answer = v => {
  const s = String(v ?? '').trim().toLowerCase();
  if (v === true || /^(yes|能|有)/.test(s)) return 'yes';
  if (v === false || /^(no\b|不能|没有)/.test(s)) return 'no';
  return 'untested';
};

export function readSelfCheckReport(raw, { token, color }) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!r) return null;
  const named = x => (typeof x === 'string' ? { name: text(x, 60) } : x?.name ? { name: text(x.name, 60) } : null);
  return {
    model: text(r.model, 60),
    abilities: {
      files: 'yes',
      commands: String(r.commandOutput ?? '').includes(token) ? 'yes' : 'no',
      web: answer(r.abilities?.web),
      seeImage: String(r.imageColor ?? '').trim().toLowerCase() === color ? 'yes' : 'no',
      makeImage: answer(r.abilities?.makeImage),
      browser: answer(r.abilities?.browser),
    },
    skills: list(r.skills, 20, x => text(x, 60)),
    desktopApps: list(r.desktopApps, 12, x => (named(x) ? { ...named(x), version: text(x.version, 30) } : null)),
    blocked: list(r.blocked, 8, x => text(x)),
    missing: list(r.missing, 8, x => (named(x) ? { ...named(x), why: text(x.why) } : null)),
    summary: text(r.summary, 300),
  };
}

const storePath = dataDir => path.join(dataDir, 'self-check.json');

export function loadSelfChecks(dataDir) {
  const d = readJsonSafe(storePath(dataDir), {});
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

function save(dataDir, name, record) {
  writeJsonAtomic(storePath(dataDir), { ...loadSelfChecks(dataDir), [name]: record });
}

export async function runSelfCheck(name, config = {}, {
  baseDir = process.cwd(), dataDir, timeoutMs = 6 * 60_000, accountId = 'default', cliHome = null, accountsRoot = null,
} = {}) {
  assertCliEnabled(config, name, '自查');
  const adapter = (await loadAdapters({ customAdaptersDir: config.customAdaptersDir ?? null, baseDir })).get(name);
  const bin = adapter?.detect()?.bin;
  if (!bin) throw new Error(`这台电脑没装 ${adapter?.displayName || name}`);

  const token = crypto.randomBytes(6).toString('hex');
  const color = Object.keys(COLORS)[crypto.randomInt(Object.keys(COLORS).length)];
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `af-check-${name}-`));
  const startedAt = Date.now();
  try {
    fs.writeFileSync(path.join(workdir, 'probe.mjs'), `console.log(Buffer.from('${Buffer.from(token).toString('base64')}', 'base64').toString());\n`);
    fs.writeFileSync(path.join(workdir, 'probe.png'), solidPng(COLORS[color]));
    const title = `自查 ${text(config.pc, 10) || '本机'} ${adapter.name}`.slice(0, 20);
    const { res } = await launchCli(adapter, bin, {
      prompt: withSessionTitle(title, buildSelfCheckPrompt()),
      title, workdir, timeoutMs, config, dataDir, accountId, cliHome, accountsRoot,
      permissionMode: config.permissionModes?.[adapter.name],
    });
    const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const report = readSelfCheckReport(readJsonSafe(path.join(workdir, REPORT_FILE)), { token, color });
    const cls = report ? null : adapter.classifyError(output, res.code);
    const record = {
      ok: Boolean(report),
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      ...(report ?? {
        error: res.timedOut ? '等太久没做完' : (res.code !== 0 && cls?.conclusion) || '它没有交出结果',
        action: res.timedOut ? '过一会儿再试' : (res.code !== 0 && cls?.action) || '先点“测试能不能用”',
      }),
    };
    save(dataDir, name, record);
    return record;
  } finally {
    removeTempDir(workdir);
  }
}

export function recordSelfCheckError(dataDir, name, err) {
  save(dataDir, name, { ok: false, checkedAt: new Date().toISOString(), error: text(err?.message ?? err), action: '' });
}
