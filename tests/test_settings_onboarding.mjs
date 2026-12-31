import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { getSandboxCapability } from '../worker/lib/platform.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('applyRelayUpdate validates and persists #16/#18 settings and sanitizeWorkerConfig exposes them', () => {
  const cfg = { pc: 'hub', trigger: { mode: 'direct' } };
  applyRelayUpdate(cfg, {
    nodeRole: 'hub',
    runGuard: { maxRepeatErrors: 5, idleMinutes: 15, maxDeletedFiles: 20, maxDeletedLines: 800 },
    budgets: { dailyRuns: 30, dailyMinutes: 180 },
    sandboxBackend: 'env-only',
    sharedCaches: {
      PNPM_STORE_DIR: '/var/cache/pnpm',
      BAD_KEY: '/tmp/nope',
      CARGO_HOME: '/home/user/.ssh/cargo',
    },
  });

  assert.equal(cfg.nodeRole, 'hub');
  assert.deepEqual(cfg.runGuard, { maxRepeatErrors: 5, idleMinutes: 15, maxDeletedFiles: 20, maxDeletedLines: 800 });
  assert.deepEqual(cfg.budgets, { dailyRuns: 30, dailyMinutes: 180 });
  assert.equal(cfg.sandboxBackend, 'env-only');
  assert.deepEqual(cfg.sharedCaches, { PNPM_STORE_DIR: path.resolve('/var/cache/pnpm') });

  const clean = sanitizeWorkerConfig(cfg);
  assert.deepEqual(clean.runGuard, cfg.runGuard);
  assert.deepEqual(clean.budgets, cfg.budgets);
  assert.equal(clean.sandboxBackend, 'env-only');
  assert.deepEqual(clean.sharedCaches, { PNPM_STORE_DIR: path.resolve('/var/cache/pnpm') });

  // Reject invalid sandboxBackend
  assert.throws(() => applyRelayUpdate(cfg, { sandboxBackend: 'invalid-backend' }));

  // Clearing budgets (0) & sharedCaches (null)
  applyRelayUpdate(cfg, { budgets: { dailyRuns: 0, dailyMinutes: 0 }, sharedCaches: null, runGuard: null });
  assert.equal(cfg.budgets, undefined);
  assert.equal(cfg.sharedCaches, undefined);
  assert.equal(cfg.runGuard, undefined);
});

test('getSandboxCapability honors explicit sandboxBackend option', () => {
  const cap = getSandboxCapability(true, { sandboxBackend: 'env-only' });
  assert.equal(cap.backend, 'env-only');
  assert.equal(cap.supported, false);
});

test('zero-prerequisite launchers exist and shell scripts pass syntax checks', () => {
  const bat = path.join(ROOT, 'scripts', 'Soloyard.bat');
  const cmd = path.join(ROOT, 'scripts', 'Soloyard.command');
  const sh = path.join(ROOT, 'scripts', 'install.sh');
  const ps1 = path.join(ROOT, 'scripts', 'install.ps1');
  assert.ok(fs.existsSync(bat));
  assert.ok(fs.existsSync(cmd));
  assert.ok(fs.readFileSync(sh, 'utf8').includes('open_url_if_desktop'));
  assert.ok(fs.readFileSync(ps1, 'utf8').includes('Create-DesktopShortcut'));
  // Windows has a bash.exe that only says there is no Linux installed.
  try { execFileSync('bash', ['-c', 'true'], { stdio: 'ignore' }); } catch { return; }
  for (const file of [sh, cmd]) execFileSync('bash', ['-n', path.basename(file)], { cwd: path.dirname(file) });
});
