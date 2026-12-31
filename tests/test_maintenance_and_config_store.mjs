import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  applyPeerRemove,
  applyPeerUpsert,
  applyProjectUpsert,
  applyRemoteAccessUpdate,
  buildCustomAdapterSpec,
  normalizeRepoSlug,
  parseJoinCommand,
  parsePeerPairingCode,
} from '../worker/lib/config-store.mjs';
import { gitExec } from '../worker/lib/git-engine.mjs';
import { pruneRuntimeRuns, rotateAuditLog, runMaintenance } from '../worker/lib/maintenance.mjs';

test('pruneRuntimeRuns enforces maxAgeDays and maxRuns, skips active runs, and respects dryRun', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gc-rt-'));
  try {
    const now = Date.now();
    const day = 86_400_000;
    const mk = (name, ageDays) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'output.log'), 'x'.repeat(100));
      const ts = new Date(now - ageDays * day);
      fs.utimesSync(dir, ts, ts);
    };
    mk('run-newest', 1);
    mk('run-mid', 2);
    mk('run-count-overflow', 3);
    mk('run-old', 30);
    mk('run-old-active', 40);

    const active = new Set(['run-old-active']);
    const dry = pruneRuntimeRuns(tmp, { maxAgeDays: 14, maxRuns: 2, activeRunIds: active, dryRun: true, now });
    assert.equal(dry.removed, 2);
    assert.equal(dry.kept, 3);
    assert.ok(fs.existsSync(path.join(tmp, 'run-old')));
    assert.ok(fs.existsSync(path.join(tmp, 'run-count-overflow')));

    const real = pruneRuntimeRuns(tmp, { maxAgeDays: 14, maxRuns: 2, activeRunIds: active, dryRun: false, now });
    assert.equal(real.removed, 2);
    assert.equal(real.kept, 3);
    assert.ok(real.freedBytes >= 200);
    assert.equal(fs.existsSync(path.join(tmp, 'run-newest')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'run-old-active')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'run-old')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'run-count-overflow')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rotateAuditLog rotates only above maxBytes and respects dryRun', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gc-audit-'));
  try {
    const log = path.join(tmp, 'audit.log');
    fs.writeFileSync(log, 'a'.repeat(50));
    const small = rotateAuditLog(log, { maxBytes: 100 });
    assert.equal(small.rotated, false);

    fs.writeFileSync(log, 'b'.repeat(200));
    const dry = rotateAuditLog(log, { maxBytes: 100, dryRun: true });
    assert.equal(dry.rotated, true);
    assert.equal(fs.existsSync(`${log}.1`), false);

    const rot = rotateAuditLog(log, { maxBytes: 100 });
    assert.equal(rot.rotated, true);
    assert.equal(fs.statSync(`${log}.1`).size, 200);
    assert.equal(fs.statSync(log).size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runMaintenance integrates runtime pruning, audit rotation, and mirror gc', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gc-all-'));
  try {
    const rt = path.join(tmp, 'runtime');
    const mirrors = path.join(tmp, 'mirrors');
    const bare = path.join(mirrors, 'org_demo.git');
    fs.mkdirSync(rt, { recursive: true });
    fs.mkdirSync(bare, { recursive: true });
    gitExec(bare, ['init', '--bare', '-b', 'dev']);

    const res = await runMaintenance({ dataDir: tmp, dryRun: false });
    assert.equal(res.ok, true);
    assert.equal(res.mirrors.checked, 1);
    assert.equal(res.mirrors.pruned, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('config-store helpers normalize slugs, parse codes, mutate peers/projects/adapters safely', () => {
  assert.equal(normalizeRepoSlug('https://github.com/acme/demo.git'), 'acme/demo');
  assert.equal(normalizeRepoSlug('git@github.com:acme/demo.git'), 'acme/demo');

  const join = parseJoinCommand('soloyard join https://relay.example.com/bell tok123 --pc box1');
  assert.deepEqual(join, { url: 'https://relay.example.com/bell', token: 'tok123', pc: 'box1' });

  const parsed = parsePeerPairingCode('fleet-peer://http://10.0.0.2:4310#sec-1#Laptop%20Pro');
  assert.deepEqual(parsed, { url: 'http://10.0.0.2:4310', token: 'sec-1', name: 'Laptop Pro' });

  const relayParsed = parsePeerPairingCode('fleet-peer://relay://worker-a#sec-r1#Worker%20A');
  assert.deepEqual(relayParsed, { url: 'relay://worker-a', token: 'sec-r1', name: 'Worker A' });

  const cfg = { pc: 'hub', projects: [] };
  const raRelay = applyRemoteAccessUpdate(cfg, { relayOnly: true });
  assert.equal(raRelay.relayOnly, true);
  assert.equal(cfg.ui.host, '127.0.0.1');
  assert.ok(raRelay.token.length >= 20);

  const ra = applyRemoteAccessUpdate(cfg, { enabled: true });
  assert.equal(ra.enabled, true);
  assert.ok(ra.token.length >= 20);
  assert.equal(cfg.ui.host, '0.0.0.0');

  const peer = applyPeerUpsert(cfg, { pairingCode: 'fleet-peer://http://10.0.0.2:4310#sec-1#box2' });
  assert.equal(peer.id, 'box2');
  applyPeerRemove(cfg, 'box2');
  assert.equal(cfg.ui.peers.length, 0);

  const relayPeer = applyPeerUpsert(cfg, { pairingCode: 'fleet-peer://relay://pc-b#sec-2' });
  assert.equal(relayPeer.id, 'pc-b');
  assert.equal(relayPeer.url, 'relay://pc-b');
  applyPeerRemove(cfg, 'pc-b');
  assert.equal(cfg.ui.peers.length, 0);

  const { project } = applyProjectUpsert(cfg, {
    repo: 'acme/app',
    displayName: '示例应用',
    roles: [{ id: 'dev-1', cli: 'doubao', aliases: '开发, dev', fallbackClis: 'workbuddy', needs: ['gpu'] }],
  });
  assert.equal(project.displayName, '示例应用');
  assert.deepEqual(project.roles[0].aliases, ['开发', 'dev']);
  assert.deepEqual(project.roles[0].fallbackClis, ['workbuddy']);
  assert.deepEqual(project.roles[0].needs, ['gpu']);

  // Pure-board / HQ observe-only mode allows roles: [] and preserves or clears displayName
  const { project: hq } = applyProjectUpsert(cfg, {
    repo: 'acme/hq-board',
    displayName: '指挥部项目',
    roles: [],
  });
  assert.deepEqual(hq.roles, []);
  assert.equal(hq.displayName, '指挥部项目');
  const { project: hqCleared } = applyProjectUpsert(cfg, {
    repo: 'acme/hq-board',
    displayName: '',
    roles: [],
  });
  assert.equal(hqCleared.displayName, undefined);

  const acpSpec = buildCustomAdapterSpec({ name: 'MyAcp', binary: 'myacp', protocol: 'acp' });
  assert.equal(acpSpec.name, 'myacp');
  assert.equal(acpSpec.protocol, 'acp');
  assert.deepEqual(acpSpec.args, ['acp']);
});
