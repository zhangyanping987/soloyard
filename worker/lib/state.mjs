// Atomic file persistence and cross-platform PID locking.
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

export function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function isProcessAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireLock(lockPath, ttlMs = 5 * 60 * 60_000) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
      fs.writeFileSync(lockPath, payload, { flag: 'wx' });
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    try {
      const stat = fs.statSync(lockPath);
      const data = readJsonSafe(lockPath, {});
      const expired = Date.now() - stat.mtimeMs > ttlMs;
      if (!expired && isProcessAlive(Number(data.pid))) return false;
      fs.rmSync(lockPath, { force: true });
    } catch {
      continue;
    }
  }
  return false;
}

export function releaseLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

export function formatUtcIso(ts = Date.now()) {
  return new Date(ts).toISOString();
}

export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
