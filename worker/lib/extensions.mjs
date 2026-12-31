// Optional parts that live in extensions/<name>/. The program has to work the same without them,
// and one that is broken or does not fit this version counts as not being there.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EXTENSIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'extensions');
export const MARKER = '.installed.json';

// '' = not here, 'own' = came with the program or was copied in by hand, otherwise the commit the button installed.
export function extensionVersion(name, root = EXTENSIONS_DIR) {
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) return '';
  try { return String(JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')).commit || 'own'); } catch { return 'own'; }
}

const started = new Map(); // what this process is running, which only changes with a restart
const broken = new Map();
export const runningVersion = name => started.get(name) ?? '';
export const extensionError = name => broken.get(name) ?? '';

export function extensionFile(name, file, root = EXTENSIONS_DIR) {
  const full = path.join(root, name, file);
  return !broken.has(name) && fs.existsSync(full) ? full : null;
}

export async function loadExtension(name, file, root = EXTENSIONS_DIR) {
  if (!started.has(name)) started.set(name, extensionVersion(name, root));
  const full = extensionFile(name, file, root);
  if (!full) return null;
  try {
    return await import(pathToFileURL(full).href);
  } catch (err) {
    broken.set(name, String(err?.message ?? err).split('\n')[0].slice(0, 200));
    return null;
  }
}
