import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildReviewPrompt } from '../worker/lib/ai-review.mjs';
import { buildEnvelope, formatEvidenceForReview } from '../worker/lib/envelope.mjs';
import { expectedWorkspaceNames, pruneOrphanWorkspaces } from '../worker/lib/maintenance.mjs';
import {
  getSandboxCapability,
  resolveSandboxBackend,
  sandboxProblem,
  resolveSharedCaches,
  sanitizeEnv,
  wrapSandbox,
} from '../worker/lib/platform.mjs';
import { classifyProgressLine, createProgressTracker } from '../worker/lib/run-progress.mjs';
import {
  BUILTIN_SKILLS,
  formatSkillsPrompt,
  loadReusableSkills,
  matchSkillsForTask,
  sanitizeSkill,
} from '../worker/lib/skills.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, { dirty = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
  if (dirty) {
    fs.writeFileSync(path.join(dir, 'uncommitted.txt'), 'wip\n', 'utf8');
  }
}

test('#17 classifyProgressLine detects phases across common CLI outputs', () => {
  assert.equal(classifyProgressLine('Reading worker/runner.mjs'), 'reading');
  assert.equal(classifyProgressLine('Editing worker/lib/platform.mjs'), 'editing');
  assert.equal(classifyProgressLine('Running npm test now'), 'testing');
  assert.equal(classifyProgressLine('Hit rate limit (429), retrying...'), 'waiting');
  assert.equal(classifyProgressLine('结果：全部测试通过'), 'finishing');
  assert.equal(classifyProgressLine('   '), null);
});

test('#17 createProgressTracker tracks phase transitions, diff stats, dedupe, and cap', () => {
  const tracker = createProgressTracker({
    startedAt: '2026-01-01T00:00:00.000Z',
    now: Date.parse('2026-01-01T00:00:00.000Z'),
    maxTimeline: 3,
    maxFiles: 2,
  });

  // Initial phase is reading
  let snap = tracker.snapshot(Date.parse('2026-01-01T00:00:05.000Z'));
  assert.equal(snap.phase, 'reading');
  assert.equal(snap.elapsedSec, 5);
  assert.equal(snap.timeline.length, 1);

  // Duplicate reading does not add timeline entry
  assert.equal(tracker.onChunk('Reading another file', Date.parse('2026-01-01T00:00:06.000Z')), false);
  assert.equal(tracker.snapshot().timeline.length, 1);

  // noteDiff promotes reading -> editing and caps file list
  assert.equal(
    tracker.noteDiff({
      touchedFiles: ['a.mjs', 'b.mjs', 'c.mjs'],
      insertions: 12,
      deletions: 4,
    }, Date.parse('2026-01-01T00:00:10.000Z')),
    true,
  );
  snap = tracker.snapshot(Date.parse('2026-01-01T00:00:10.000Z'));
  assert.equal(snap.phase, 'editing');
  assert.equal(snap.filesChanged, 3);
  assert.equal(snap.insertions, 12);
  assert.equal(snap.deletions, 4);
  assert.deepEqual(snap.files, ['a.mjs', 'b.mjs']);

  // Transition through testing -> waiting -> finishing caps timeline at 3
  assert.equal(tracker.onChunk('node --test tests/a.mjs', Date.parse('2026-01-01T00:00:20.000Z')), true);
  assert.equal(tracker.onChunk('429 too many requests, backoff', Date.parse('2026-01-01T00:00:30.000Z')), true);
  assert.equal(tracker.setPhase('finishing', Date.parse('2026-01-01T00:00:40.000Z')), true);
  snap = tracker.snapshot(Date.parse('2026-01-01T00:00:40.000Z'));
  assert.equal(snap.phase, 'finishing');
  assert.equal(snap.timeline.length, 3);
  assert.deepEqual(snap.timeline.map(x => x.phase), ['testing', 'waiting', 'finishing']);
});

test('#18 expectedWorkspaceNames and pruneOrphanWorkspaces keep active/running/dirty safely', () => {
  const names = expectedWorkspaceNames({
    projects: [
      { repo: 'org/app', roles: [{ id: 'dev-1' }, { id: 'lead', workspaceDir: '/tmp/custom-lead' }] },
    ],
  });
  assert.ok(names.has('org_app-dev-1'));
  assert.ok(names.has('org_app-lead'));
  assert.ok(names.has('org_app-intervene'));
  assert.ok(names.has('org_app-advice'));
  assert.ok(names.has('custom-lead'));

  const wsRoot = makeTempDir('af-ws-gc-');
  try {
    const activeDir = path.join(wsRoot, 'org_app-dev-1');
    const runningDir = path.join(wsRoot, 'org_app-running');
    const dirtyOrphan = path.join(wsRoot, 'old_repo-dirty');
    const cleanOrphan = path.join(wsRoot, 'old_repo-clean');
    initGitRepo(activeDir);
    initGitRepo(runningDir);
    initGitRepo(dirtyOrphan, { dirty: true });
    initGitRepo(cleanOrphan);

    // Null activeNames skips safely
    const skipped = pruneOrphanWorkspaces(wsRoot, { activeNames: null });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.removed, 0);
    assert.ok(fs.existsSync(cleanOrphan));

    // dryRun reports removal without deleting
    const dry = pruneOrphanWorkspaces(wsRoot, {
      activeNames: new Set(['org_app-dev-1']),
      runningNames: new Set(['org_app-running']),
      dryRun: true,
    });
    assert.equal(dry.removed, 1);
    assert.equal(dry.skippedDirty, 1);
    assert.deepEqual(dry.removedNames, ['old_repo-clean']);
    assert.ok(fs.existsSync(cleanOrphan));
    assert.ok(fs.existsSync(dirtyOrphan));

    // Real run removes clean orphan, keeps active/running/dirty
    const real = pruneOrphanWorkspaces(wsRoot, {
      activeNames: new Set(['org_app-dev-1']),
      runningNames: new Set(['org_app-running']),
    });
    assert.equal(real.removed, 1);
    assert.equal(real.skippedDirty, 1);
    assert.ok(fs.existsSync(activeDir));
    assert.ok(fs.existsSync(runningDir));
    assert.ok(fs.existsSync(dirtyOrphan));
    assert.ok(!fs.existsSync(cleanOrphan));

    // forceDirty removes dirty orphan
    const forced = pruneOrphanWorkspaces(wsRoot, {
      activeNames: new Set(['org_app-dev-1']),
      runningNames: new Set(['org_app-running']),
      forceDirty: true,
    });
    assert.equal(forced.removed, 1);
    assert.deepEqual(forced.removedNames, ['old_repo-dirty']);
    assert.ok(!fs.existsSync(dirtyOrphan));
  } finally {
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('#18 resolveSharedCaches and sanitizeEnv allow only safe cache keys and paths', () => {
  const caches = resolveSharedCaches({
    PNPM_STORE_DIR: '/var/cache/pnpm',
    PIP_CACHE_DIR: '/var/cache/pip',
    UV_CACHE_DIR: 'relative/path',
    CARGO_HOME: '/home/user/.ssh/cargo',
    NPM_CONFIG_CACHE: '/home/user/.agent-fleet/npm',
    ARBITRARY_SECRET: '/tmp/secret',
  });
  assert.deepEqual(caches, {
    PNPM_STORE_DIR: path.resolve('/var/cache/pnpm'),
    PIP_CACHE_DIR: path.resolve('/var/cache/pip'),
  });

  const env = sanitizeEnv({ PATH: '/usr/bin', GITHUB_TOKEN: 'secret' }, {
    sharedCaches: { PNPM_STORE_DIR: '/var/cache/pnpm', BAD_KEY: '/tmp/x' },
    extra: { CUSTOM_FLAG: '1' },
  });
  assert.equal(env.PNPM_STORE_DIR, path.resolve('/var/cache/pnpm'));
  assert.equal(env.BAD_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.CUSTOM_FLAG, '1');
});

test('#18 resolveSandboxBackend and wrapSandbox dispatch env-only, container, and bwrap cleanly', () => {
  const tmp = makeTempDir('af-sbx-');
  const cacheDir = path.join(tmp, 'pnpm-store');
  const workdir = path.join(tmp, 'work');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(workdir, { recursive: true });

  try {
    // Explicit env-only
    const envOnly = wrapSandbox('echo', ['hi'], { workdir, sandboxBackend: 'env-only' });
    assert.equal(envOnly.sandboxed, false);
    assert.equal(envOnly.backend, 'env-only');

    // Isolation chosen by name but not usable: nothing runs, rather than running without it
    const noImg = resolveSandboxBackend({
      sandboxBackend: 'container',
      findBinaryFn: name => (name === 'docker' ? '/usr/bin/docker' : null),
    });
    assert.equal(noImg.backend, 'unavailable');
    const none = () => null;
    for (const o of [{ sandboxBackend: 'container', containerConfig: { image: 'node:22' } }, { sandboxBackend: 'container' }, { sandboxBackend: 'bwrap' }]) {
      assert.throws(() => wrapSandbox('echo', ['hi'], { workdir, findBinaryFn: none, ...o }), /现在用不了/);
    }
    assert.equal(resolveSandboxBackend({ sandboxBackend: 'bwrap', platform: 'darwin' }).backend, 'unavailable');
    assert.equal(resolveSandboxBackend({ findBinaryFn: none }).backend, 'env-only', 'automatic may still go without');
    assert.match(sandboxProblem({ sandboxBackend: 'container' }), /容器/);
    for (const typo of ['docker', 'bwrp', 'strict']) {
      assert.equal(resolveSandboxBackend({ sandboxBackend: typo, findBinaryFn: none }).backend, 'unavailable', typo);
      assert.match(sandboxProblem({ sandboxBackend: typo }), new RegExp(typo));
    }
    assert.equal(sandboxProblem({}, { findBinaryFn: none }), '');

    // Container with mock docker binary and image builds safe invocation
    const ctr = wrapSandbox('node', ['-v'], {
      workdir,
      sandboxBackend: 'container',
      containerConfig: { image: 'node:22-slim', network: 'none' },
      sharedCaches: { PNPM_STORE_DIR: cacheDir },
      findBinaryFn: name => (name === 'docker' ? '/usr/bin/docker' : null),
    });
    assert.equal(ctr.sandboxed, true);
    assert.equal(ctr.backend, 'container');
    assert.equal(ctr.cmd, '/usr/bin/docker');
    assert.ok(ctr.args.includes('--rm'));
    assert.ok(ctr.args.includes('--network'));
    assert.ok(ctr.args.includes('none'));
    assert.ok(ctr.args.includes(`${workdir}:${workdir}`));
    assert.ok(ctr.args.includes(`${cacheDir}:${cacheDir}`));
    assert.deepEqual(ctr.args.slice(-3), ['node:22-slim', 'node', '-v']);

    // Capability helper reports backend field
    const cap = getSandboxCapability(false, { sandboxBackend: 'env-only' });
    assert.equal(cap.backend, 'env-only');
    assert.equal(cap.supported, false);

    // bwrap backend binds existing shared cache dir (when running on Linux)
    if (process.platform === 'linux') {
      const bw = wrapSandbox('echo', ['ok'], {
        workdir,
        sandboxBackend: 'bwrap',
        sharedCaches: { PNPM_STORE_DIR: cacheDir },
        findBinaryFn: name => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
      });
      assert.equal(bw.sandboxed, true);
      assert.equal(bw.backend, 'bwrap');
      assert.equal(bw.cmd, '/usr/bin/bwrap');
      const idx = bw.args.indexOf(cacheDir);
      assert.ok(idx > 0 && bw.args[idx - 1] === '--bind' && bw.args[idx + 1] === cacheDir);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#19 skills sanitizeSkill strips executable fields and loadReusableSkills merges sources', () => {
  assert.equal(sanitizeSkill({ id: 'BAD ID', checklist: ['x'] }), null);
  assert.equal(sanitizeSkill({ id: 'empty', checklist: [] }), null);
  const clean = sanitizeSkill({
    id: 'custom-qa',
    label: 'QA Check',
    matchRoles: ['QA'],
    matchTags: ['smoke'],
    checklist: ['核对回归用例'],
    command: 'rm -rf /',
    script: 'malicious.sh',
    exec: 'curl evil',
  });
  assert.deepEqual(Object.keys(clean).sort(), ['checklist', 'id', 'label', 'matchRoles', 'matchTags']);
  assert.equal('command' in clean, false);

  const dir = makeTempDir('af-skills-');
  try {
    fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify({
      id: 'perf-check',
      label: '性能核对',
      matchTags: ['perf'],
      checklist: ['避免无上限轮询'],
    }), 'utf8');
    const skills = loadReusableSkills({
      skills: [
        { id: 'unity-build', enabled: false },
        { id: 'api-safety', label: '接口安全', matchTags: ['api'], checklist: ['校验权限'] },
      ],
      skillsDir: dir,
    });
    const ids = skills.map(s => s.id);
    assert.ok(ids.includes('code-tests'));
    assert.ok(!ids.includes('unity-build'));
    assert.ok(ids.includes('api-safety'));
    assert.ok(ids.includes('perf-check'));

    const matched = matchSkillsForTask({
      skills: BUILTIN_SKILLS,
      role: { id: 'frontend' },
      task: { title: '修复 drawer 样式', note: '补充 ui 测试' },
    });
    assert.equal(matched[0].id, 'frontend-visual');
    const prompt = formatSkillsPrompt(matched);
    assert.match(prompt, /执行与验收核对清单（Skills）/);
    assert.match(prompt, /前端界面与视觉验收/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#19 envelope evidence bundle formats cleanly and embeds in buildReviewPrompt', () => {
  const env = buildEnvelope({
    runId: 'run-123',
    task: 7,
    epoch: 2,
    status: 'done',
    role: 'dev-1',
    pc: 'node-a',
    cli: 'codex',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:02:00.000Z',
    filesChanged: 2,
    insertions: 30,
    deletions: 5,
    localTestCmd: 'npm test',
    localTestExitCode: 0,
    evidence: {
      touchedFiles: ['worker/a.mjs', 'tests/a.mjs', 'worker/a.mjs'],
      filesChanged: 2,
      insertions: 30,
      deletions: 5,
      localTestCmd: 'npm test',
      localTestExitCode: 0,
      artifacts: ['out/shot.png'],
      skillsApplied: ['code-tests', 'frontend-visual'],
    },
  });

  assert.deepEqual(env.evidence.files, ['worker/a.mjs', 'tests/a.mjs']);
  assert.equal(env.evidence.diffSummary, '2 files (+30 / -5)');
  assert.equal(env.evidence.testExitCode, 0);
  assert.deepEqual(env.evidence.skillsApplied, ['code-tests', 'frontend-visual']);

  const evText = formatEvidenceForReview(env.evidence);
  assert.match(evText, /交付证据包/);
  assert.match(evText, /2 files \(\+30 \/ -5\)/);
  assert.match(evText, /本地测试：通过/);
  assert.match(evText, /code-tests/);

  const reviewPrompt = buildReviewPrompt({
    level: 'lead',
    project: { repo: 'org/app' },
    task: { id: 7, title: 'Add evidence bundle', note: '' },
    commits: ['abc1234'],
    stat: 'worker/a.mjs | 30 +++',
    cli: 'codex',
    pc: 'node-a',
    evidence: evText,
    skills: formatSkillsPrompt([BUILTIN_SKILLS[0]]),
  });
  assert.match(reviewPrompt, /交付证据包/);
  assert.match(reviewPrompt, /执行与验收核对清单（Skills）/);
});
