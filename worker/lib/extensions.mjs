// Optional parts that live in extensions/<name>/. The program has to work the same without them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXTENSIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'extensions');

export function extensionFile(name, file) {
  const full = path.join(EXTENSIONS_DIR, name, file);
  return fs.existsSync(full) ? full : null;
}

export async function loadExtension(name, file) {
  const full = extensionFile(name, file);
  return full ? await import(pathToFileURL(full).href) : null;
}
