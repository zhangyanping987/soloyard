import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  gitExec,
  gitExecAsync,
  githubDetourEnv,
  githubRelayPort,
  isOfflineError,
  listActiveClaims,
  prepareRoleWorkspace,
  releaseClaim,
  renewClaim,
  tryClaim,
  verifyLfsTracked,
  pushTaskBranch,
  largeFilesFor,
  pullLargeFiles,
  pullPictures,
  retryOffline,
} from '../worker/lib/git-engine.mjs';

test('git-engine: tryClaim CAS, expired lease epoch increment, preemption, and persistent cache', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-git-test-'));
  try {
    const bare = path.join(tmp, 'remote.git');
    const seed = path.join(tmp, 'seed');
    const cloneA = path.join(tmp, 'cloneA');
    const cloneB = path.join(tmp, 'cloneB');

    fs.mkdirSync(bare);
    gitExec(bare, ['init', '--bare', '-b', 'dev']);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['config', 'user.email', 'test@example.invalid']);
    gitExec(seed, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\nLibrary/\n');
    fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
    gitExec(seed, ['add', '.']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);

    gitExec(tmp, ['clone', '-q', bare, cloneA]);
    gitExec(tmp, ['clone', '-q', bare, cloneB]);

    const t0 = Date.now();
    // 1. Node A claims task 7 -> epoch 1
    const c1 = await tryClaim(cloneA, 7, { role: 'dev-1', pc: 'pc-a', runId: 'run-a', leaseMinutes: 20, now: t0 });
    assert.equal(c1.acquired, true);
    assert.equal(c1.epoch, 1);

    // 2. Node B cannot steal active lease
    const c2 = await tryClaim(cloneB, 7, { role: 'dev-2', pc: 'pc-b', runId: 'run-b', leaseMinutes: 20, now: t0 + 60_000 });
    assert.equal(c2.acquired, false);
    assert.equal(c2.reason, 'active_lease');

    // 3. After lease expires, Node B takes over -> epoch 2
    const c3 = await tryClaim(cloneB, 7, { role: 'dev-2', pc: 'pc-b', runId: 'run-b', leaseMinutes: 20, now: t0 + 25 * 60_000 });
    assert.equal(c3.acquired, true);
    assert.equal(c3.epoch, 2);

    // 4. Node A renew detects preemption cleanly
    const rA = await renewClaim(cloneA, 7, { epoch: 1, runId: 'run-a', role: 'dev-1', pc: 'pc-a', now: t0 + 26 * 60_000 });
    assert.equal(rA.ok, false);
    assert.equal(rA.kind, 'preempted');
    assert.equal(rA.currentEpoch, 2);

    // 5. listActiveClaims sees epoch 2
    const active = await listActiveClaims(cloneA, { repo: 'org/test', now: t0 + 26 * 60_000 });
    assert.equal(active.length, 1);
    assert.equal(active[0].epoch, 2);

    // 6. Release claim
    await releaseClaim(cloneB, 7);
    assert.equal((await listActiveClaims(cloneA, { repo: 'org/test', now: t0 + 26 * 60_000 })).length, 0);

    // 7. Persistent workspace preserves ignored caches (Library/, node_modules/)
    const mirror = path.join(tmp, 'mirror.git');
    const ws = path.join(tmp, 'ws-dev1');
    gitExec(tmp, ['clone', '--bare', bare, mirror]);
    await prepareRoleWorkspace(mirror, ws, 'task/7-e1', { baseBranch: 'dev' });
    fs.mkdirSync(path.join(ws, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'Library', 'cache.bin'), 'keep-me');
    fs.writeFileSync(path.join(ws, 'stray.txt'), 'remove-me');

    await prepareRoleWorkspace(mirror, ws, 'task/8-e1', { baseBranch: 'dev' });
    assert.equal(fs.existsSync(path.join(ws, 'Library', 'cache.bin')), true);
    assert.equal(fs.existsSync(path.join(ws, 'stray.txt')), false);

    // Another role takes the same task over, in a new folder and then in one it already has.
    const other = path.join(tmp, 'ws-dev-2');
    fs.writeFileSync(path.join(ws, 'half-done.txt'), 'still here');
    await prepareRoleWorkspace(mirror, other, 'task/8-e1', { baseBranch: 'dev' });
    assert.equal(gitExec(other, ['branch', '--show-current']).trim(), 'task/8-e1');
    assert.equal(fs.readFileSync(path.join(ws, 'half-done.txt'), 'utf8'), 'still here');
    await prepareRoleWorkspace(mirror, ws, 'task/8-e1', { baseBranch: 'dev' });
    assert.equal(gitExec(ws, ['branch', '--show-current']).trim(), 'task/8-e1');
    // The folder that held it was deleted by hand.
    fs.rmSync(ws, { recursive: true, force: true });
    await prepareRoleWorkspace(mirror, other, 'task/8-e1', { baseBranch: 'dev' });
    assert.equal(gitExec(other, ['branch', '--show-current']).trim(), 'task/8-e1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gitExecAsync runs without blocking the event loop', async () => {
  let timerFired = false;
  const timerPromise = new Promise(resolve => {
    setImmediate(() => {
      timerFired = true;
      resolve();
    });
  });
  const gitPromise = gitExecAsync(process.cwd(), ['--version']);
  await timerPromise;
  assert.equal(timerFired, true);
  const out = await gitPromise;
  assert.match(out, /git version/i);
});

test('concurrent multi-branch CAS merge into dev loses zero task branches', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-cas-merge-'));
  try {
    const bare = path.join(tmp, 'remote.git');
    const seed = path.join(tmp, 'seed');
    fs.mkdirSync(bare);
    gitExec(bare, ['init', '--bare', '-b', 'dev']);
    gitExec(tmp, ['clone', '-q', bare, seed]);
    gitExec(seed, ['config', 'user.email', 'test@example.invalid']);
    gitExec(seed, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(seed, 'README.md'), 'init\n');
    gitExec(seed, ['add', '.']);
    gitExec(seed, ['commit', '-q', '-m', 'init']);
    gitExec(seed, ['push', '-q', 'origin', 'dev']);

    const tasks = [1, 2, 3, 4];
    for (const id of tasks) {
      const ws = path.join(tmp, `t-${id}`);
      gitExec(tmp, ['clone', '-q', '-b', 'dev', bare, ws]);
      gitExec(ws, ['config', 'user.email', 'test@example.invalid']);
      gitExec(ws, ['config', 'user.name', 'Test']);
      gitExec(ws, ['checkout', '-q', '-b', `task/${id}-e1`]);
      fs.writeFileSync(path.join(ws, `file-${id}.txt`), `task-${id}\n`);
      gitExec(ws, ['add', '.']);
      gitExec(ws, ['commit', '-q', '-m', `task ${id}`]);
      gitExec(ws, ['push', '-q', 'origin', `task/${id}-e1`]);
    }

    // Merge all 4 branches concurrently with up to 8 CAS retries (mirrors merge-task.yml)
    await Promise.all(tasks.map(async id => {
      const ws = path.join(tmp, `m-${id}`);
      await gitExecAsync(tmp, ['clone', '-q', '-b', 'dev', bare, ws]);
      gitExec(ws, ['config', 'user.email', 'test@example.invalid']);
      gitExec(ws, ['config', 'user.name', 'Test']);
      for (let attempt = 1; attempt <= 8; attempt++) {
        await gitExecAsync(ws, ['fetch', '-q', 'origin', 'dev', `task/${id}-e1`]);
        gitExec(ws, ['reset', '-q', '--hard', 'origin/dev']);
        gitExec(ws, ['merge', '-q', '--no-edit', `origin/task/${id}-e1`]);
        try {
          await gitExecAsync(ws, ['push', '-q', 'origin', 'HEAD:dev']);
          return;
        } catch {
          await new Promise(r => setTimeout(r, 20 * attempt + Math.floor(Math.random() * 40)));
        }
      }
      throw new Error(`CAS merge exhausted for task/${id}-e1`);
    }));

    const verify = path.join(tmp, 'verify');
    gitExec(tmp, ['clone', '-q', '-b', 'dev', bare, verify]);
    for (const id of tasks) {
      assert.equal(fs.existsSync(path.join(verify, `file-${id}.txt`)), true, `missing file-${id}.txt`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a spare GitHub address is reached through a loopback relay, and given up when it stays silent', async () => {
  const upstream = net.createServer(s => s.on('error', () => {}).on('data', d => s.write(`echo:${d}`)));
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const port = await githubRelayPort('127.0.0.1', upstream.address().port);
  const talk = (...sends) => new Promise((resolve, reject) => {
    const c = net.connect({ host: '127.0.0.1', port });
    let got = '';
    c.on('error', reject).on('close', () => resolve(got)).on('data', d => {
      got += d;
      if (sends.length > 0) c.write(sends.shift());
      else c.end();
    });
    c.write(sends.shift());
  });
  try {
    assert.equal(await talk('CONNECT github.com:443 HTTP/1.1\r\n\r\n', 'hi'), 'HTTP/1.1 200 OK\r\n\r\necho:hi');
    assert.match(await talk('CONNECT example.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/);

    const mute = net.createServer(s => s.on('error', () => {}));
    await new Promise(r => mute.listen(0, '127.0.0.1', r));
    const quiet = await githubRelayPort('127.0.0.1', mute.address().port, { quietMs: 300 });
    const started = Date.now();
    await new Promise(resolve => {
      const c = net.connect({ host: '127.0.0.1', port: quiet });
      c.on('error', () => {}).on('close', resolve).on('data', () => c.write('hello'));
      c.write('CONNECT github.com:443 HTTP/1.1\r\n\r\n');
    });
    assert.ok(Date.now() - started < 5000, 'it must not hang');
    mute.close();
    // What different versions of git say when the relay gives up; the next address then gets its turn.
    for (const said of ['gnutls_handshake() failed: The TLS connection was non-properly terminated.', 'Received HTTP code 502 from proxy after CONNECT', 'CONNECT tunnel failed, response 502', 'OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443', 'schannel: failed to receive handshake, SSL/TLS connection failed', 'schannel: server closed abruptly (missing close_notify)']) {
      assert.equal(isOfflineError(new Error(`fatal: unable to access 'https://github.com/a/b.git/': ${said}`)), true, said);
    }

    // A dead address for github.com: the tool is sent around it. A working one, or the person's own proxy, is left alone.
    const detour = (env, ways) => githubDetourEnv({ env, probe: async () => ways });
    assert.match((await detour({}, ['127.0.0.1'])).HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(await detour({}, ['', '127.0.0.1']), {});
    assert.deepEqual(await detour({}, []), {});
    assert.deepEqual(await detour({ https_proxy: 'http://x' }, ['127.0.0.1']), {});
  } finally {
    upstream.close();
  }
});

test('git-engine: a picture made just now counts as a large file, and is uploaded with the branch', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lfs-test-'));
  try {
    const bare = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(bare);
    gitExec(bare, ['init', '-q', '--bare', '-b', 'dev']);
    gitExec(tmp, ['clone', '-q', bare, work]);
    gitExec(work, ['config', 'user.email', 'test@example.invalid']);
    gitExec(work, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(work, '.gitattributes'), 'art/*.png filter=lfs diff=lfs merge=lfs -text\n');
    gitExec(work, ['add', '.']);
    gitExec(work, ['commit', '-q', '-m', 'init']);
    gitExec(work, ['push', '-q', 'origin', 'HEAD:dev']);

    fs.mkdirSync(path.join(work, 'art'));
    fs.writeFileSync(path.join(work, 'art', '新 图.png'), 'picture');
    fs.writeFileSync(path.join(work, 'art', '新 图 [1].png'), 'second');
    fs.writeFileSync(path.join(work, 'plain.jpg'), 'not a large file');
    const ready = () => {};
    assert.deepEqual(largeFilesFor({ lfs: { include: { 'dev-1': ['UnityProject/**', '--all', ''] } } }, 'dev-1'), ['UnityProject/**']);
    assert.deepEqual(largeFilesFor({}, 'dev-1'), []);
    assert.deepEqual(verifyLfsTracked(work, ['art/新 图.png', 'a.txt'], { ready }), { ok: true, untracked: [], lfs: true });
    assert.deepEqual(verifyLfsTracked(work, ['a.txt'], { ready }), { ok: true, untracked: [], lfs: false });
    assert.deepEqual(verifyLfsTracked(work, ['other.png'], { ready }).untracked, ['other.png']);
    // Without git-lfs the picture itself would end up in git.
    assert.equal(verifyLfsTracked(work, ['art/新 图.png'], { ready: () => { throw new Error('no git-lfs'); } }).ok, false);

    try { gitExec(work, ['lfs', 'version']); } catch { return t.diagnostic('git-lfs is not installed: upload not tested'); }
    // Installed but never switched on: checking the hand-over switches it on, so the picture goes up as a large file.
    const noGlobal = process.env.GIT_CONFIG_GLOBAL;
    const noSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'empty.gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
      assert.throws(() => gitExec(work, ['config', 'filter.lfs.clean']));
      assert.equal(verifyLfsTracked(work, ['art/新 图.png']).ok, true);
      assert.match(gitExec(work, ['config', '--local', 'filter.lfs.clean']), /git-lfs clean/);
    } finally {
      if (noGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = noGlobal;
      if (noSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = noSystem;
    }
    gitExec(work, ['checkout', '-q', '-b', 'task/1-e1']);
    gitExec(work, ['add', '-A']);
    gitExec(work, ['commit', '-q', '-m', 'art']);
    await pushTaskBranch({ workspaceDir: work, branch: 'task/1-e1', lfs: true });
    const oid = /sha256:(\w+)/.exec(gitExec(bare, ['show', 'task/1-e1:art/新 图.png']))[1];
    assert.ok(fs.existsSync(path.join(bare, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid)));

    // Another role's copy has a pointer until the files it needs are fetched.
    const other = path.join(tmp, 'other');
    gitExec(tmp, ['clone', '-q', '-b', 'task/1-e1', bare, other], { env: { GIT_LFS_SKIP_SMUDGE: '1' } });
    const pic = path.join(other, 'art', '新 图.png');
    assert.match(fs.readFileSync(pic, 'utf8'), /^version https:\/\/git-lfs/);
    gitExec(other, ['lfs', 'install', '--local', '--skip-smudge']);
    // A picture that cannot be fetched is left out, and the rest can still be looked at.
    assert.deepEqual(await pullPictures(other, ['HEAD'], { pull: async () => { throw new Error('offline'); } }), ['plain.jpg']);
    assert.deepEqual((await pullPictures(other, ['HEAD'])).sort(), ['art/新 图 [1].png', 'art/新 图.png', 'plain.jpg'].sort());
    assert.equal(fs.readFileSync(path.join(other, 'art', '新 图 [1].png'), 'utf8'), 'second');
    assert.equal(gitExec(other, ['status', '--porcelain']).trim(), '');
    fs.rmSync(path.join(other, 'art'), { recursive: true });
    gitExec(other, ['checkout', '-q', '--', 'art'], { env: { GIT_LFS_SKIP_SMUDGE: '1' } });
    await pullLargeFiles(other, ['art/**']);
    assert.equal(fs.readFileSync(pic, 'utf8'), 'picture');
    await assert.rejects(pullLargeFiles(path.join(tmp, 'nowhere'), ['art/**'], { tries: 1 }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('git-engine: a bad line is tried again, any other refusal is not', async () => {
  let n = 0;
  const offline = Object.assign(new Error('连不上 GitHub'), { cause: new Error('fatal: unable to access: Failed to connect to github.com port 443') });
  assert.equal(await retryOffline(async () => { if (++n < 3) throw offline; return 'ok'; }, [1, 1]), 'ok');
  n = 0;
  await assert.rejects(retryOffline(async () => { n += 1; throw offline; }, [1]));
  assert.equal(n, 2);
  n = 0;
  await assert.rejects(retryOffline(async () => { n += 1; throw new Error('任务 #1 不能打回'); }, [1, 1]));
  assert.equal(n, 1);
});
