#!/usr/bin/env node
// Pure-Node cross-platform repository verification script (`npm run check`).
// Checks:
//   1. JS syntax (`node --check`) for all .mjs files and worker/ui/web/*.js
//   2. JSON parsing for package.json, schemas/*.json, templates/*.json
//   3. Shell syntax (`bash -n`) for scripts/install.sh and relay/install-relay.sh on non-Windows
//   4. Frontend /api/* route coverage against worker/ui/server.mjs & worker/ui/*-routes.mjs
//   5. Basic secret / personal-domain leak scan
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function walkFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, predicate));
    else if (predicate(full)) out.push(full);
  }
  return out;
}

// 1. JS syntax check (all .mjs files + all worker/ui/web/*.js browser scripts)
const webDir = path.join(ROOT, 'worker', 'ui', 'web');
const extDir = path.join(ROOT, 'extensions');
const jsFiles = [
  ...walkFiles(ROOT, f => f.endsWith('.mjs')),
  ...walkFiles(webDir, f => f.endsWith('.js')),
  ...walkFiles(extDir, f => f.endsWith('.js')),
].filter(f => fs.existsSync(f));

for (const f of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(ROOT, f)}: ${err.stderr?.toString() || err.message}`);
  }
}

// 2. JSON validity check
const jsonFiles = [
  path.join(ROOT, 'package.json'),
  ...walkFiles(path.join(ROOT, 'schemas'), f => f.endsWith('.json')),
  ...walkFiles(path.join(ROOT, 'templates'), f => f.endsWith('.json')),
].filter(f => fs.existsSync(f));

for (const f of jsonFiles) {
  try {
    JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${path.relative(ROOT, f)}: ${err.message}`);
  }
}

// 3. Shell script syntax check (Unix only)
let shellChecked = 0;
if (process.platform !== 'win32') {
  for (const rel of ['scripts/install.sh', 'scripts/Soloyard.command', 'relay/install-relay.sh']) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    try {
      execFileSync('bash', ['-n', full], { stdio: 'pipe' });
      shellChecked += 1;
    } catch (err) {
      errors.push(`Shell syntax error in ${rel}: ${err.stderr?.toString() || err.message}`);
    }
  }
}

// 4. Frontend API route coverage check across all worker/ui/web/*.js and worker/ui/*-routes.mjs
const uiDir = path.join(ROOT, 'worker', 'ui');
const serverSources = [
  path.join(uiDir, 'server.mjs'),
  ...walkFiles(uiDir, f => f.endsWith('-routes.mjs')),
  ...walkFiles(extDir, f => f.endsWith('routes.mjs')),
  path.join(ROOT, 'worker', 'lib', 'signin.mjs'),
]
  .filter(f => fs.existsSync(f))
  .map(f => fs.readFileSync(f, 'utf8'))
  .join('\n');

const webJsContent = [...walkFiles(webDir, f => f.endsWith('.js')), ...walkFiles(extDir, f => f.endsWith('.js'))]
  .map(f => fs.readFileSync(f, 'utf8'))
  .join('\n');
const calledRoutes = new Set([...webJsContent.matchAll(/['`](\/api\/[a-zA-Z0-9/_-]+)/g)].map(m => m[1]));
const definedRoutes = new Set([...serverSources.matchAll(/route === ['"](\/api\/[a-zA-Z0-9/_-]+)/g)].map(m => m[1]));
const allowedPrefixes = ['/api/node/', '/api/logs/', '/api/artifact'];
const missingRoutes = [...calledRoutes].filter(
  r => !definedRoutes.has(r) && !allowedPrefixes.some(p => r.startsWith(p))
);
if (missingRoutes.length > 0) {
  errors.push(`Unmatched frontend API routes: ${missingRoutes.join(', ')}`);
}

// 5. Secret / personal-host leak scan
const leakPatterns = [
  { label: 'GitHub PAT (classic)', re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub PAT (fine-grained)', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'Private key header', re: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/ },
];
// Your own domains, addresses and names must not be written here: this file is public too. They go into
// .git/info/leak-patterns, one "label<TAB>regex" per line, which git never commits.
try {
  const gitDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  for (const line of fs.readFileSync(path.resolve(ROOT, gitDir, 'info', 'leak-patterns'), 'utf8').split(/\r?\n/)) {
    const [label, re] = line.split('\t');
    if (re && !label.startsWith('#')) leakPatterns.push({ label, re: new RegExp(re, 'i') });
  }
} catch { /* no private list on this computer */ }
const scanTargets = [
  'bin', 'worker', 'relay', 'scripts', 'skills', 'templates', 'schemas', 'tests', 'docs',
  'plugins', 'extensions', '.github',
  'README.md', 'README.zh-CN.md', 'SECURITY.md', 'CHANGELOG.md', 'CODE_OF_CONDUCT.md',
  'AGENTS.md', 'llms.txt', 'CONTRIBUTING.md', 'LICENSE', 'package.json',
];
for (const rel of scanTargets) {
  const target = path.join(ROOT, rel);
  if (!fs.existsSync(target)) continue;
  const st = fs.statSync(target);
  const files = st.isDirectory()
    ? walkFiles(target, f => !/\.(png|jpg|jpeg|gif|ico|bin|woff2?)$/i.test(f))
    : [target];
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8');
    for (const pat of leakPatterns) {
      if (pat.re.test(content)) {
        errors.push(`Potential leak (${pat.label}) in ${path.relative(ROOT, f)}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error('CHECK FAILED:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `CHECK OK: ${jsFiles.length} JS/MJS, ${jsonFiles.length} JSON, ${shellChecked} shell scripts, ${calledRoutes.size} API routes, leak scan clean`
);
