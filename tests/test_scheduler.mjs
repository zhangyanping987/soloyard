import assert from 'node:assert/strict';
import { test } from 'node:test';
import doubaoAdapter from '../worker/adapters/doubao.mjs';
import { createDeclarativeAdapter } from '../worker/adapters/generic.mjs';
import { recommendSlotsForHardware } from '../worker/lib/platform.mjs';
import {
  canFitResources,
  evaluateTaskEligibility,
  hasRequiredCapabilities,
  mergeResourceDemands,
  rankNodesForTask,
  selectAvailableCli,
} from '../worker/lib/scheduler.mjs';

test('mergeResourceDemands takes max per resource key without double-charging', () => {
  const merged = mergeResourceDemands(
    { heavy: 1, gpu: 1 },
    { gpu: 1, comfyui: true, ram: 2 },
    null
  );
  assert.deepEqual(merged, { heavy: 1, gpu: 1, comfyui: 1, ram: 2 });
});

test('hasRequiredCapabilities validates normalized tags and reports missing ones', () => {
  const ok = hasRequiredCapabilities(['GPU', 'comfyui'], ['code', 'gpu', 'comfyui', 'os:linux']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);

  const fail = hasRequiredCapabilities(['gpu', 'unity'], ['code', 'gpu', 'os:linux']);
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.missing, ['unity']);
});

test('canFitResources enforces total slots and default-1 mutex resources', () => {
  const runs = [{ slots: { heavy: 1 } }];
  assert.equal(canFitResources({ heavy: 1 }, { activeRuns: runs, limits: { total: 3 } }).ok, false);
  assert.equal(canFitResources({}, { activeRuns: runs, limits: { total: 3 } }).ok, true);
  assert.equal(canFitResources({ unity: 1 }, {
    activeRuns: [{ slots: { unity: 1 } }],
    limits: { total: 3 },
    defaultOneKeys: ['heavy', 'unity'],
  }).ok, false);
  assert.equal(canFitResources({ gpu: 1 }, { activeRuns: [], limits: { total: 2, gpu: 0 } }).ok, false);
  assert.equal(canFitResources({ gpu: 1 }, { activeRuns: [], limits: { total: 2, gpu: 1 } }).ok, true);
});

test('selectAvailableCli enforces maxConcurrent and falls back to secondary CLI', () => {
  assert.equal(doubaoAdapter.maxConcurrent, 1);
  const custom = createDeclarativeAdapter({ name: 'solo', binaries: [process.execPath], maxConcurrent: 1 });
  assert.equal(custom.maxConcurrent, 1);

  const adapters = new Map([
    ['doubao', { name: 'doubao', maxConcurrent: 1, detect: () => ({ installed: true, bin: '/bin/doubao' }) }],
    ['workbuddy', { name: 'workbuddy', maxConcurrent: null, detect: () => ({ installed: true, bin: '/bin/wb' }) }],
  ]);
  const doctorClis = [
    { name: 'doubao', status: 'ready (lazy)', bin: '/bin/doubao' },
    { name: 'workbuddy', status: 'ready', bin: '/bin/wb' },
  ];

  // With no active doubao run, selects primary doubao
  const first = selectAvailableCli({
    role: { id: 'art-1', cli: 'doubao', fallbackClis: ['workbuddy'] },
    adapters,
    doctorClis,
    activeRuns: [],
  });
  assert.equal(first?.adapter.name, 'doubao');

  // When doubao is already running once, falls back to workbuddy
  const second = selectAvailableCli({
    role: { id: 'dev-1', cli: 'doubao', fallbackClis: ['workbuddy'] },
    adapters,
    doctorClis,
    activeRuns: [{ cli: 'doubao' }],
  });
  assert.equal(second?.adapter.name, 'workbuddy');
});

test('evaluateTaskEligibility merges role and task requirements seamlessly', () => {
  const adapters = new Map([
    ['workbuddy', { name: 'workbuddy', maxConcurrent: null, detect: () => ({ installed: true, bin: '/bin/wb' }) }],
  ]);
  const doctorClis = [{ name: 'workbuddy', status: 'ready', bin: '/bin/wb' }];

  const missCap = evaluateTaskEligibility({
    role: { id: 'dev-1', cli: 'workbuddy', needs: ['code'] },
    task: { id: 1, needs: ['gpu'] },
    capabilities: ['code', 'os:linux'],
    activeRuns: [],
    limits: { total: 2 },
    adapters,
    doctorClis,
  });
  assert.equal(missCap.ok, false);
  assert.equal(missCap.reason, 'missing_capability');
  assert.deepEqual(missCap.missing, ['gpu']);

  const ok = evaluateTaskEligibility({
    role: { id: 'dev-1', cli: 'workbuddy', needs: ['code'], slots: { heavy: 1 } },
    task: { id: 2, needs: ['gpu'], slots: { gpu: 1 } },
    capabilities: ['code', 'gpu', 'os:linux'],
    activeRuns: [],
    limits: { total: 2, gpu: 1 },
    adapters,
    doctorClis,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.demand, { heavy: 1, gpu: 1 });
  assert.equal(ok.selected?.adapter.name, 'workbuddy');
});

test('rankNodesForTask filters offline/paused/incapable nodes and prefers targetPc & free capacity', () => {
  const nodes = [
    {
      id: 'offline-pc',
      name: 'offline-pc',
      online: false,
      capabilities: ['code', 'gpu'],
      slots: { total: 3, gpu: 1, heavy: 1 },
      activeRuns: [],
    },
    {
      id: 'cpu-pc',
      name: 'laptop',
      online: true,
      paused: false,
      hardware: { memGb: 16 },
      capabilities: ['code', 'os:win32'],
      slots: { total: 2, gpu: 0, heavy: 1 },
      activeRuns: [],
      clis: [{ name: 'workbuddy', installed: true, lastSmoke: { kind: 'ready_code' } }],
    },
    {
      id: 'gpu-busy',
      name: 'pc-b',
      online: true,
      paused: false,
      hardware: { memGb: 32 },
      capabilities: ['code', 'gpu', 'os:linux'],
      slots: { total: 3, gpu: 1, heavy: 1 },
      activeRuns: [{ slots: { gpu: 1, heavy: 1 } }],
      clis: [{ name: 'workbuddy', installed: true, lastSmoke: { kind: 'ready_code' } }],
    },
    {
      id: 'gpu-free',
      name: 'pc-a',
      online: true,
      paused: false,
      hardware: { memGb: 64 },
      capabilities: ['code', 'gpu', 'os:linux', 'ram:high'],
      slots: { total: 3, gpu: 1, heavy: 1 },
      activeRuns: [],
      clis: [{ name: 'workbuddy', installed: true, lastSmoke: { kind: 'ready_code' } }],
    },
  ];

  const ranked = rankNodesForTask({
    task: { needs: ['gpu'], slots: { heavy: 1, gpu: 1 } },
    nodes,
  });
  assert.equal(ranked[0].node.name, 'pc-a');
  assert.equal(ranked[0].eligible, true);
  assert.equal(ranked.find(r => r.node.name === 'pc-b')?.eligible, false);
  assert.equal(ranked.find(r => r.node.name === 'laptop')?.eligible, false);
  assert.equal(ranked.find(r => r.node.name === 'offline-pc')?.eligible, false);

  const pinned = rankNodesForTask({
    task: { targetPc: 'laptop' },
    nodes,
  });
  assert.equal(pinned[0].node.name, 'laptop');
  assert.equal(pinned[0].eligible, true);
  assert.equal(pinned.filter(r => r.eligible).length, 1);

  assert.deepEqual(recommendSlotsForHardware({ memGb: 64, gpu: 'RTX', unity: null }), { total: 3, heavy: 1, gpu: 1, unity: 0 });
  assert.deepEqual(recommendSlotsForHardware({ memGb: 16, gpu: null, unity: '/u' }), { total: 2, heavy: 1, gpu: 0, unity: 1 });
  assert.deepEqual(recommendSlotsForHardware({ memGb: 8, gpu: null, unity: null }), { total: 1, heavy: 1, gpu: 0, unity: 0 });
});
