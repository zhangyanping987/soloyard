import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { evaluateMergeGate } from '../templates/merge-gate.mjs';
import { applyProjectUpsert, applyRolePresetUpsert, sanitizeWorkerConfig } from '../worker/lib/config-store.mjs';
import { buildRolePrompt, isLeadRole, listRolePresets } from '../worker/lib/roles.mjs';
import { FleetRunner } from '../worker/runner.mjs';

test('listRolePresets returns aligned 6 built-in presets and merges custom presets', () => {
  const built = listRolePresets();
  const keys = built.map(p => p.key);
  for (const expected of ['lead', 'dev', 'frontend', 'art', 'research', 'qa']) {
    assert.ok(keys.includes(expected), `missing preset: ${expected}`);
  }
  const merged = listRolePresets([
    { key: 'ops', label: '运维', id: 'ops-1', aliases: ['SRE'], promptExtra: 'Manage deploy scripts.' },
  ]);
  assert.equal(merged.length, built.length + 1);
  assert.equal(merged.find(p => p.key === 'ops')?.custom, true);
});

test('buildRolePrompt, role boundary persistence, and heavy-task mutex slots', () => {
  assert.equal(isLeadRole({ id: 'lead' }), true);
  assert.equal(isLeadRole({ id: 'pm-1', aliases: ['项目负责人'] }), true);
  assert.equal(isLeadRole({ id: 'dev-1', aliases: ['后端'] }), false);

  const prompt = buildRolePrompt({
    role: {
      id: 'art-1',
      cli: 'doubao',
      does: '生成样张与说明.md',
      doesNot: '不修改业务代码',
      allowedScope: 'art/samples/**',
      promptExtra: '保持画风统一',
    },
    project: { repo: 'org/game' },
    task: { id: 5, title: '主界面背景样张', note: '出 3 张候选' },
    specPath: 'docs/tasks/5.md',
    guideFiles: ['AGENTS.md'],
    pc: 'pc-b',
    cli: 'doubao',
    unattended: true,
  });
  assert.match(prompt, /我是 art-1（模型名）｜仓库 org\/game｜负责：生成样张与说明\.md｜不做：不修改业务代码/);
  assert.match(prompt, /可改范围参考：art\/samples\/\*\*/);
  assert.match(prompt, /## 红线/);
  assert.match(prompt, /没人在旁边看着。先自己查文件/);
  assert.match(prompt, /未测/);
  assert.match(prompt, /保持画风统一/);

  const cfg = { pc: 'pc-b', slots: { total: 2 }, projects: [] };
  const { project } = applyProjectUpsert(cfg, {
    repo: 'org/game',
    roles: [{
      id: 'art-1',
      cli: 'doubao',
      does: '生成样张',
      doesNot: '不改代码',
      allowedScope: 'art/samples/**',
      heavy: true,
    }],
  });
  assert.equal(project.roles[0].heavy, true);
  assert.equal(project.roles[0].slots.heavy, 1);

  const sanitized = sanitizeWorkerConfig(cfg);
  assert.equal(sanitized.projects[0].roles[0].does, '生成样张');
  assert.equal(sanitized.projects[0].roles[0].doesNot, '不改代码');
  assert.equal(sanitized.projects[0].roles[0].allowedScope, 'art/samples/**');
  assert.equal(sanitized.projects[0].roles[0].heavy, true);

  const runner = new FleetRunner(cfg, { baseDir: os.tmpdir(), dryRun: true });
  runner.activeRuns.set('run-heavy-1', { slots: { heavy: 1 } });
  // Second heavy task must be blocked even though total slots = 2
  assert.equal(runner._canFitSlots({ heavy: 1 }), false);
  // Light/regular task can still run alongside the heavy task
  assert.equal(runner._canFitSlots({}), true);
});

test('custom presets and roles keep any capability and resource, and cleared fields stay cleared', () => {
  const cfg = {};
  applyRolePresetUpsert(cfg, { key: 'ops', label: '运维', id: 'ops-1', needs: ['os:linux', 'vpn'], slots: { deploy: 1, junk: 0 } });
  const preset = listRolePresets(cfg.rolePresets).find(p => p.key === 'ops');
  assert.deepEqual([preset.needs, preset.slots], [['os:linux', 'vpn'], { deploy: 1 }]);

  const config = { projects: [] };
  applyProjectUpsert(config, { repo: 'o/r', roles: [{ ...preset, cli: 'codex' }] });
  const saved = sanitizeWorkerConfig(config).projects[0].roles[0];
  assert.deepEqual([saved.needs, saved.slots], [['os:linux', 'vpn'], { deploy: 1 }]);
  applyProjectUpsert(config, { repo: 'o/r', roles: [{ id: 'ops-1', cli: 'codex' }] });
  assert.deepEqual(sanitizeWorkerConfig(config).projects[0].roles[0].slots, { deploy: 1 });
  applyProjectUpsert(config, { repo: 'o/r', roles: [{ id: 'ops-1', cli: 'codex', needs: [], slots: {}, heavy: false }] });
  assert.equal(config.projects[0].roles[0].needs, undefined);
  assert.equal(config.projects[0].roles[0].slots, undefined);
});

test('strict policy refuses a role that is not registered', () => {
  const run = policy => evaluateMergeGate({
    envelope: { schemaVersion: 1, task: 1, epoch: 1, role: 'ops-1', status: 'done' },
    policy, currentClaimEpoch: 1, changes: [{ status: 'M', path: 'deploy/a.sh' }],
  });
  assert.equal(run({ roles: {} }).ok, true);
  assert.match(run({ requireRolePolicy: true, roles: {} }).violations.join(), /no entry in policy\.roles/);
  assert.equal(run({ requireRolePolicy: true, roles: { ops: { allowedPaths: ['deploy/**'] } } }).ok, true);
});
