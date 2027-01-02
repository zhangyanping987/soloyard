// Auto-loads all built-in compliant adapters plus optional custom JS/JSON adapters
// from `customAdaptersDir` (kept outside the open-source repository).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import aider from './aider.mjs';
import agy from './agy.mjs';
import claude from './claude.mjs';
import codex from './codex.mjs';
import copilot from './copilot.mjs';
import doubao from './doubao.mjs';
import gemini from './gemini.mjs';
import { createDeclarativeAdapter } from './generic.mjs';
import opencode from './opencode.mjs';

// Products that changed their name after people had already saved them under the old one.
const RENAMED = { cursor: { was: ['cursor', 'cursor agent', 'cursor cli'], now: 'Grok Build' } };

// Start commands this program once wrote itself. One still saved unchanged gets the current one from the plug-in file:
// the old ones print nothing until the end and cannot pass the chosen model on.
const OLD_ARGS = {
  cursor: {
    plugin: 'grok-build.json',
    args: [['-p', '{prompt}'], ['-p', '--force', '--trust', '--workspace', '{workdir}', '{prompt}']],
  },
};

function currentArgs(spec) {
  const old = OLD_ARGS[spec.name];
  if (!old?.args.some(a => JSON.stringify(a) === JSON.stringify(spec.args))) return null;
  try {
    const file = fileURLToPath(new URL(`../../plugins/${old.plugin}`, import.meta.url));
    const args = JSON.parse(fs.readFileSync(file, 'utf8')).tools[spec.name].args;
    return Array.isArray(args) ? args : null;
  } catch { return null; }
}

const BUILTINS = [codex, claude, gemini, copilot, opencode, aider, doubao, agy];

export async function loadAdapters({ customAdaptersDir = null, baseDir = process.cwd() } = {}) {
  const map = new Map();
  for (const a of BUILTINS) map.set(a.name, a);

  if (customAdaptersDir) {
    const dir = path.isAbsolute(customAdaptersDir) ? customAdaptersDir : path.resolve(baseDir, customAdaptersDir);
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, file);
        try {
          if (file.endsWith('.json')) {
            const spec = JSON.parse(fs.readFileSync(full, 'utf8'));
            const renamed = RENAMED[spec.name];
            if (renamed?.was.includes(String(spec.displayName ?? spec.name).toLowerCase())) spec.displayName = renamed.now;
            spec.args = currentArgs(spec) ?? spec.args;
            const adapter = createDeclarativeAdapter(spec);
            map.set(adapter.name, adapter);
          } else if (file.endsWith('.mjs')) {
            const mod = await import(pathToFileURL(full).href);
            const adapter = mod.default ?? mod.adapter;
            if (adapter?.name && typeof adapter.detect === 'function') {
              map.set(adapter.name, { ...adapter, builtin: false });
            }
          }
        } catch {
          // Skip broken custom adapter without blocking healthy ones
        }
      }
    }
  }
  return map;
}
