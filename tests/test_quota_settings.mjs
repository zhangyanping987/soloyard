import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyRelayUpdate, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

test('quotaPolicy.resumeCodex defaults to false in schema and sanitizeWorkerConfig', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/worker.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.quotaPolicy.properties.resumeCodex.type, 'boolean');
  assert.equal(schema.properties.quotaPolicy.properties.resumeCodex.default, false);
  assert.equal(sanitizeWorkerConfig({}).quotaPolicy.resumeCodex, false);
  assert.equal(sanitizeWorkerConfig({ quotaPolicy: { resumeCodex: 'true' } }).quotaPolicy.resumeCodex, false);
  assert.equal(sanitizeWorkerConfig({ quotaPolicy: { resumeCodex: true } }).quotaPolicy.resumeCodex, true);
});

test('applyRelayUpdate validates resumeCodex boolean strictly and preserves sibling settings', () => {
  const cfg = {
    reviewPolicy: { mode: 'step', maxRework: 3 },
    modelProfiles: { codex: { models: ['gpt-5-codex'], defaultModel: 'gpt-5-codex', fallbackModels: [] } },
    quotaPolicy: {
      preferExpiring: true,
      resumeCodex: false,
      reservedClis: ['gemini'],
      expiresAt: { doubao: '2030-01-01T23:59:59.000Z' },
    },
  };
  for (const bad of ['true', 'false', 1, 0, null, {}, []]) {
    assert.throws(() => applyRelayUpdate(structuredClone(cfg), { quotaPolicy: { resumeCodex: bad } }));
  }

  // Partial update enabling resumeCodex keeps every other setting intact.
  applyRelayUpdate(cfg, { quotaPolicy: { resumeCodex: true } });
  assert.equal(cfg.quotaPolicy.resumeCodex, true);
  assert.equal(cfg.quotaPolicy.preferExpiring, true);
  assert.deepEqual(cfg.quotaPolicy.reservedClis, ['gemini']);
  assert.deepEqual(cfg.quotaPolicy.expiresAt, { doubao: '2030-01-01T23:59:59.000Z' });
  assert.equal(cfg.reviewPolicy.mode, 'step');
  assert.equal(cfg.modelProfiles.codex.defaultModel, 'gpt-5-codex');

  // Updating other quotaPolicy fields keeps resumeCodex enabled.
  applyRelayUpdate(cfg, { quotaPolicy: { reservedClis: ['copilot'] } });
  assert.equal(cfg.quotaPolicy.resumeCodex, true);
  assert.deepEqual(cfg.quotaPolicy.reservedClis, ['copilot']);

  // Explicit false disables it cleanly.
  applyRelayUpdate(cfg, { quotaPolicy: { resumeCodex: false } });
  assert.equal(cfg.quotaPolicy.resumeCodex, false);
  assert.equal(cfg.quotaPolicy.preferExpiring, true);
});

test('POST /api/config/relay persists resumeCodex across runner reload', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-quota-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'worker.json');
  const initial = {
    pc: 'cfg-test',
    dataDir: path.join(dir, 'data'),
    trigger: { mode: 'direct' },
    quotaPolicy: {
      preferExpiring: true,
      reservedClis: ['gemini'],
      expiresAt: { codex: '2030-05-01T23:59:59.000Z' },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(initial, null, 2));

  const runner = new FleetRunner(structuredClone(initial), { baseDir: dir, configPath });
  const ui = createUiServer({ runner, port: 0, configPath });
  const addr = await ui.listen(0, '127.0.0.1');
  t.after(() => ui.close());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const get0 = await (await fetch(`${baseUrl}/api/config`)).json();
  assert.equal(get0.quotaPolicy.resumeCodex, false);

  const badRes = await fetch(`${baseUrl}/api/config/relay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quotaPolicy: { resumeCodex: 'yes' } }),
  });
  assert.equal(badRes.status, 400);

  const onRes = await fetch(`${baseUrl}/api/config/relay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quotaPolicy: { resumeCodex: true } }),
  });
  assert.equal(onRes.status, 200);
  const onBody = await onRes.json();
  assert.equal(onBody.config.quotaPolicy.resumeCodex, true);
  assert.equal(onBody.config.quotaPolicy.preferExpiring, true);
  assert.deepEqual(onBody.config.quotaPolicy.reservedClis, ['gemini']);

  // Reload from disk and verify persistence.
  const reloaded = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const runner2 = new FleetRunner(reloaded, { baseDir: dir, configPath });
  assert.equal(runner2.getSanitizedConfig().quotaPolicy.resumeCodex, true);
  assert.equal(runner2.getSanitizedConfig().quotaPolicy.preferExpiring, true);

  const offRes = await fetch(`${baseUrl}/api/config/relay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quotaPolicy: { resumeCodex: false } }),
  });
  assert.equal(offRes.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).quotaPolicy.resumeCodex, false);
});
