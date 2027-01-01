#!/usr/bin/env node
// Syncs tracked files from this development repo to the public candidate directory,
// excluding internal extensions/ and verifying check, i18n-scan, and npm test in an isolated temp copy.
// Never commits or pushes automatically.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getFlag = (f, fallback = '') => {
  const i = args.indexOf(f);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

const dryRun = hasFlag('--dry-run');
const skipTests = hasFlag('--skip-tests');
const sourceDir = path.resolve(getFlag('--source', ROOT));
const outDir = path.resolve(sourceDir, getFlag('--out', '../agent-fleet-public'));
const EXCLUDED = rel => rel.startsWith('extensions/') || /(^|\/)\.env($|\.)/i.test(rel);

function listTracked(dir) {
  const raw = execFileSync('git', ['-C', dir, 'ls-files', '-z'], { encoding: 'utf8' });
  return raw.split('\0').filter(Boolean);
}

const sourceFiles = listTracked(sourceDir);
const included = sourceFiles.filter(f => !EXCLUDED(f));
const excluded = sourceFiles.filter(f => EXCLUDED(f));

const existingTarget = fs.existsSync(path.join(outDir, '.git')) ? listTracked(outDir) : [];
const includedSet = new Set(included);
const toRemove = existingTarget.filter(f => !includedSet.has(f));

console.log(`Source:   ${sourceDir}`);
console.log(`Target:   ${outDir}`);
console.log(`Included: ${included.length} files`);
console.log(`Excluded: ${excluded.length} files (${excluded.slice(0, 5).join(', ')}${excluded.length > 5 ? ', ...' : ''})`);
console.log(`To remove from target: ${toRemove.length}`);

if (dryRun) {
  console.log('Dry run complete; no files written.');
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
for (const rel of toRemove) {
  fs.rmSync(path.join(outDir, rel), { force: true });
}
for (const rel of included) {
  const src = path.join(sourceDir, rel);
  const dst = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const mode = fs.statSync(src).mode;
  try { fs.chmodSync(dst, mode); } catch { /* Windows */ }
}

// Run verification inside an isolated temp copy so target working tree stays clean.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sy-export-'));
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, argv, label) => {
  console.log(`==> ${label}`);
  const r = spawnSync(cmd, argv, { cwd: tmp, stdio: 'inherit', shell: process.platform === 'win32' && cmd.endsWith('.cmd') });
  if (r.status !== 0) throw new Error(`${label} failed (exit ${r.status})`);
};

try {
  for (const rel of included) {
    const src = path.join(outDir, rel);
    const dst = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    try { fs.chmodSync(dst, fs.statSync(src).mode); } catch { /* Windows */ }
  }
  run(npmCmd, ['run', 'check'], 'npm run check');
  run(process.execPath, ['./scripts/i18n-scan.mjs'], 'i18n-scan');
  if (!skipTests) run(npmCmd, ['test'], 'npm test');
  console.log(`Export verified in ${outDir}. Review git diff there, then commit/push manually.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
