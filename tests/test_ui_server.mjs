import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyProjectUpsert } from '../worker/lib/config-store.mjs';
import { buildAutoStartSpec } from '../worker/lib/platform.mjs';
import { FleetRunner } from '../worker/runner.mjs';
import { signinInstalled } from '../worker/lib/signin.mjs';
import { createUiServer } from '../worker/ui/server.mjs';
import { mergeFleetTasks, rereadOnTaskChange } from '../worker/ui/peers-routes.mjs';

function req(port, method, reqPath, body = null, extraHeaders = {}) {
  const raw = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
        ...extraHeaders,
      },
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (raw) r.write(raw);
    r.end();
  });
}

test('other websites cannot read or drive the console through the browser', async () => {
  let paused = false;
  const runner = {
    config: { pc: 'pc-test', projects: [], ui: { accessToken: 'TEST_TOKEN' } }, runtimeDir: '/tmp', mirrorsDir: '/tmp',
    setPaused(f) { paused = Boolean(f); },
    getSnapshot: () => ({ pc: 'pc-test', paused, activeRuns: [], activeClaims: [], conflicts: [], tasks: [] }),
  };
  const ui = createUiServer({ runner });
  const { port } = await ui.listen(0, '127.0.0.1');
  const pause = headers => req(port, 'POST', '/api/control/pause', {}, headers).then(r => r.status);
  const read = headers => req(port, 'GET', '/api/status', null, headers).then(r => r.status);
  try {
    // A page on another site, on another local port, or in a sandboxed frame
    for (const origin of ['https://evil.example.com', 'http://127.0.0.1:1', `https://127.0.0.1.evil.example.com:${port}`, 'null']) {
      assert.equal(await pause({ Origin: origin, 'Content-Type': 'text/plain' }), 403, origin);
    }
    assert.equal(await read({ 'Sec-Fetch-Site': 'cross-site' }), 403);
    assert.equal(await read({ 'Sec-Fetch-Site': 'same-site' }), 403);
    // A hostile domain pointed at this computer, and a proxy passing on someone else's request
    for (const headers of [{ Host: 'evil.example.com' }, { Host: `localhost.evil.example.com:${port}` }, { 'X-Forwarded-For': '203.0.113.9' }]) {
      assert.equal(await read(headers), 401);
      assert.equal(await pause(headers), 401);
      assert.equal(await read({ ...headers, Authorization: 'Bearer TEST_TOKEN' }), 200);
    }
    assert.equal(paused, false);
    // The person at this computer, programs without browser headers, and a link clicked elsewhere still work
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      assert.equal(await read({ Host: host, 'Sec-Fetch-Site': 'same-origin' }), 200);
      assert.equal(await pause({ Host: host, Origin: `http://${host}` }), 200);
    }
    assert.equal(await read({}), 200);
    const home = await req(port, 'GET', '/', null, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(home.status, 200);
    assert.match(home.headers['content-security-policy'], /frame-ancestors 'self'/);
  } finally {
    await ui.close();
  }
});

test('Control UI server serves dashboard, status, tasks, metrics, and pause/resume controls', async () => {
  let paused = false;
  const fakeRunner = {
    config: { pc: 'pc-test', projects: [{ repo: 'org/demo', roles: [{ id: 'dev-1' }] }] },
    workspacesDir: fs.mkdtempSync(path.join(os.tmpdir(), 'af-ui-ws-')),
    runtimeDir: '/tmp',
    mirrorsDir: '/tmp',
    doctorReport: { ok: true, clis: [], alerts: [], environment: { freeDiskGb: 120 } },
    setPaused(f) { paused = Boolean(f); },
    async evaluateRepo() { return { skipped: false, decisions: [] }; },
    getSnapshot() {
      return {
        pc: 'pc-test',
        paused,
        triggerMode: 'bell-sse',
        triggerState: 'RELAY_CONNECTED',
        activeRuns: [],
        activeClaims: [],
        conflicts: [],
        tasks: [{ id: 1, repo: 'org/demo', title: 'Test card', status: 'review', note: 'done' }],
        doctor: this.doctorReport,
      };
    },
  };

  const ui = createUiServer({ runner: fakeRunner });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    const home = await req(addr.port, 'GET', '/');
    assert.equal(home.status, 200);
    assert.match(home.body, /href="\/style\.css"/);
    assert.match(home.body, /src="\/app\.js"/);
    assert.match(home.body, /Soloyard 控制台/);
    assert.match(home.body, /加入项目/);
    assert.match(home.body, /登录 GitHub/);
    assert.match(home.body, /检查更新/);
    assert.match(home.body, /设置中心/);
    assert.match(home.body, /btnTopClis/);
    assert.match(home.body, /cliLoginModal/);
    assert.match(home.body, /newTaskModal/);
    assert.match(home.body, /cmdModal/);
    assert.match(home.body, /agentModal/);
    assert.match(home.body, /btnTheme/);
    assert.match(home.body, /btnOpenGuide/);
    assert.match(home.body, /\/guide/);
    // Words only programmers know stay out of the everyday console
    assert.doesNotMatch(home.body, /门铃|租约|槽位|云中继|分节点/);
    assert.match(home.body, /taskSearch/);
    // Guard against duplicate text "关闭" buttons inside modals
    assert.doesNotMatch(home.body, /id="umRecheck"[\s\S]{0,120}>关闭<\/button>/);

    const guide = await req(addr.port, 'GET', '/guide');
    assert.equal(guide.status, 200);
    assert.match(String(guide.headers['content-type']), /text\/html/);
    assert.match(guide.body, /Soloyard/);
    assert.match(guide.body, /它是怎么干活的/);
    assert.match(guide.body, /出问题怎么办/);

    const guideJs = await req(addr.port, 'GET', '/guide.js');
    assert.equal(guideJs.status, 200);
    assert.match(String(guideJs.headers['content-type']), /application\/javascript/);
    assert.match(guideJs.body, /scanEnvironment/);
    assert.match(guideJs.body, /helpTip/);
    assert.match(guideJs.body, /btnWizSkip/);

    const css = await req(addr.port, 'GET', '/style.css');
    assert.equal(css.status, 200);
    assert.match(String(css.headers['content-type']), /text\/css/);
    assert.match(css.body, /--bg:/);
    assert.match(css.body, /--card:/);
    assert.match(css.body, /\.help-tip/);

    const js = await req(addr.port, 'GET', '/app.js');
    assert.equal(js.status, 200);
    assert.match(String(js.headers['content-type']), /application\/javascript/);
    const page = (await req(addr.port, 'GET', '/')).body;
    const scripts = [];
    for (const [, src] of page.matchAll(/<script src="([^"]+)"/g)) {
      const script = await req(addr.port, 'GET', src);
      assert.equal(script.status, 200, src);
      scripts.push(script.body);
    }
    const consoleJs = scripts.join('\n');
    assert.match(consoleJs, /开启开机自启/);
    assert.match(consoleJs, /转到后台运行/);
    assert.match(consoleJs, /role-prompt/);
    assert.match(consoleJs, /releaseTaskClaim/);
    assert.match(consoleJs, /art-check/);
    assert.match(consoleJs, /btnRunIntervene/);
    assert.match(consoleJs, /btnCopyHandoff/);
    assert.match(consoleJs, /askConfirm/);
    // Guard against broken double-quoted JSON.stringify inside HTML onclick attributes
    assert.doesNotMatch(consoleJs, /onclick="[^"]*\$\{JSON\.stringify/);

    // Everything about one account sits in its own window; lists only show a tile that opens it.
    const acct = await req(addr.port, 'GET', '/account-view.js');
    assert.equal(acct.status, 200);
    assert.match(String(acct.headers['content-type']), /application\/javascript/);
    assert.match(acct.body, /测试能不能用/);
    const cliJs = await req(addr.port, 'GET', '/cli-view.js');
    assert.match(cliJs.body, /acctTiles\(/);
    assert.match((await req(addr.port, 'GET', '/bot-view.js')).body, /openGrokBotModal/);
    assert.match(page, /id="acctModal"/);
    assert.ok(page.indexOf('/account-view.js') < page.indexOf('/app.js'));
    // The check-in page comes from its extension, or from a stand-in that shows nothing
    assert.match((await req(addr.port, 'GET', '/signin-view.js')).body, /openSigninPage/);
    assert.doesNotMatch(page, /签到/);

    const traversal = await req(addr.port, 'GET', '/api/artifact?repo=org/demo&path=../../etc/passwd.png');
    assert.equal(traversal.status, 403);

    if (process.platform !== 'win32') {
      const ws = path.join(fakeRunner.workspacesDir, 'org_demo-dev-1');
      fs.mkdirSync(ws, { recursive: true });
      const outside = path.join(fakeRunner.workspacesDir, 'private.png');
      fs.writeFileSync(outside, 'x');
      fs.writeFileSync(path.join(ws, 'own.png'), 'x');
      fs.symlinkSync(outside, path.join(ws, 'link.png'));
      const pic = f => req(addr.port, 'GET', `/api/artifact?repo=org/demo&path=${f}`);
      assert.deepEqual([(await pic('own.png')).status, (await pic('link.png')).status, (await pic('none.png')).status], [200, 403, 404]);
    }

    const badExt = await req(addr.port, 'GET', '/api/artifact?repo=org/demo&path=secret.env');
    assert.equal(badExt.status, 403);

    const hz = JSON.parse((await req(addr.port, 'GET', '/healthz')).body);
    assert.equal(hz.ok, true);
    assert.equal(typeof hz.startedAt, 'number');

    const st = JSON.parse((await req(addr.port, 'GET', '/api/status')).body);
    assert.equal(st.pc, 'pc-test');
    assert.equal(st.counts.review, 1);

    const p1 = JSON.parse((await req(addr.port, 'POST', '/api/control/pause')).body);
    assert.equal(p1.paused, true);
    assert.equal(paused, true);

    const metrics = await req(addr.port, 'GET', '/metrics');
    assert.equal(metrics.status, 200);
    assert.match(metrics.body, /agent_fleet_paused 1/);
  } finally {
    await ui.close();
  }
});

test('Control UI config, auto-start, restart, and GitHub auth APIs work cleanly without leaking secrets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ui-cfg-'));
  const cfgPath = path.join(tmpDir, 'worker.json');
  const initialConfig = {
    schemaVersion: 1,
    pc: 'init-pc',
    dataDir: path.join(tmpDir, 'data'),
    useBwrap: false,
    trigger: { mode: 'direct', pollIntervalMs: 60_000 },
    projects: [],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(initialConfig, null, 2));

  const runner = new FleetRunner(initialConfig, { baseDir: tmpDir, configPath: cfgPath });
  runner.doctorReport = { ok: true, clis: [], alerts: [], environment: { freeDiskGb: 100 } };
  runner.evaluateRepo = async () => ({ skipped: false, decisions: [] });
  let reloadCount = 0;
  runner.reloadTrigger = () => { reloadCount += 1; };
  runner._started = true;

  let autoEnabled = false;
  let lastInstallOpts = null;
  let restarted = false;
  const mockAutoStart = {
    getStatus: () => ({ supported: true, platform: 'linux', kind: 'systemd-user', enabled: autoEnabled, active: autoEnabled }),
    install: (_entry, _cfg, opts) => { autoEnabled = true; lastInstallOpts = opts; return { ok: true }; },
    uninstall: () => { autoEnabled = false; return { ok: true }; },
  };

  let ghState = { ghInstalled: true, loggedIn: false, method: null, username: null, activeLogin: { state: 'idle' } };
  const mockGithub = {
    getStatus: () => ghState,
    startDeviceLogin: async () => {
      ghState = { ...ghState, activeLogin: { state: 'pending', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' } };
      return { ok: true, state: 'pending', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' };
    },
    loginWithToken: async tok => {
      if (!tok) throw new Error('missing token');
      ghState = { ghInstalled: true, loggedIn: true, method: 'token', username: 'octocat', activeLogin: { state: 'success' } };
      return { ok: true, loggedIn: true, method: 'token', username: 'octocat' };
    },
    logout: async () => {
      ghState = { ghInstalled: true, loggedIn: false, method: null, username: null, activeLogin: { state: 'idle' } };
      return { ok: true };
    },
    listRepos: async () => ({
      available: ghState.loggedIn,
      repos: ghState.loggedIn ? [{ nameWithOwner: 'octocat/hello-world', isPrivate: true, defaultBranch: 'main' }] : [],
    }),
  };

  const ui = createUiServer({
    runner,
    configPath: cfgPath,
    entryScript: '/opt/agent-fleet/bin/agent-fleet.mjs',
    onRestart: () => { restarted = true; },
    autoStartApi: mockAutoStart,
    githubApi: mockGithub,
  });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    // 1. Add project via full GitHub URL -> normalized to owner/repo and persisted
    const addRes = await req(addr.port, 'POST', '/api/config/project', {
      repo: 'https://github.com/octocat/hello-world.git',
      branch: 'dev',
      roles: [{ id: 'dev-1', cli: 'claude', onlyNamed: true, model: 'sonnet' }],
    });
    assert.equal(addRes.status, 200);
    const addData = JSON.parse(addRes.body);
    assert.equal(addData.project.repo, 'octocat/hello-world');
    assert.equal(addData.project.roles[0].model, 'sonnet');
    assert.equal(reloadCount, 1); // direct mode hot-reloads repo list

    let saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.projects.length, 1);
    assert.equal(saved.projects[0].roles[0].onlyNamed, true);

    // 2. Reject invalid repo format
    const badRes = await req(addr.port, 'POST', '/api/config/project', {
      repo: 'not-a-valid-repo',
      roles: [{ id: 'dev-1', cli: 'claude' }],
    });
    assert.equal(badRes.status, 400);

    // 3. Configure relay via pasted join command + slotsTotal
    const relayRes = await req(addr.port, 'POST', '/api/config/relay', {
      joinCommand: 'soloyard join https://bell.example.com/bell SUPER_SECRET_TOKEN --pc pc-a-box',
      slotsTotal: 4,
    });
    assert.equal(relayRes.status, 200);
    assert.equal(reloadCount, 2);
    assert.doesNotMatch(relayRes.body, /SUPER_SECRET_TOKEN/);

    // 4. GET /api/config must NEVER expose token and includes autoStart + slots
    const cfgRes = await req(addr.port, 'GET', '/api/config');
    assert.equal(cfgRes.status, 200);
    assert.doesNotMatch(cfgRes.body, /SUPER_SECRET_TOKEN/);
    const cfgJson = JSON.parse(cfgRes.body);
    assert.equal(cfgJson.pc, 'pc-a-box');
    assert.equal(cfgJson.slots.total, 4);
    assert.equal(cfgJson.trigger.mode, 'bell-sse');
    assert.equal(cfgJson.trigger.baseUrl, 'https://bell.example.com/bell');
    assert.equal(cfgJson.trigger.hasToken, true);
    assert.equal(cfgJson.autoStart.enabled, false);
    assert.equal(cfgJson.canRestart, true);

    // 5. Re-saving relay without token preserves existing token
    const relayRes2 = await req(addr.port, 'POST', '/api/config/relay', {
      mode: 'bell-sse',
      url: 'https://bell.example.com/bell/',
      token: '',
      pc: 'pc-a-renamed',
    });
    assert.equal(relayRes2.status, 200);
    assert.equal(reloadCount, 3);
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.pc, 'pc-a-renamed');
    assert.equal(saved.trigger.token, 'SUPER_SECRET_TOKEN');
    assert.equal(saved.trigger.url, 'https://bell.example.com/bell/events');

    // 6. Auto-start enable (startNow: false) & disable
    const enRes = JSON.parse((await req(addr.port, 'POST', '/api/control/autostart', { action: 'enable' })).body);
    assert.equal(enRes.ok, true);
    assert.equal(enRes.autoStart.enabled, true);
    assert.deepEqual(lastInstallOpts, { startNow: false });

    const disRes = JSON.parse((await req(addr.port, 'POST', '/api/control/autostart', { action: 'disable' })).body);
    assert.equal(disRes.ok, true);
    assert.equal(disRes.autoStart.enabled, false);

    // 7. Restart endpoint invokes onRestart callback
    const rsRes = await req(addr.port, 'POST', '/api/control/restart');
    assert.equal(rsRes.status, 200);
    await new Promise(r => setTimeout(r, 350));
    assert.equal(restarted, true);

    // 8. GitHub login flow (device start -> token login -> repos -> logout)
    const gs0 = JSON.parse((await req(addr.port, 'GET', '/api/github/status')).body);
    assert.equal(gs0.loggedIn, false);

    const gStart = JSON.parse((await req(addr.port, 'POST', '/api/github/login/start')).body);
    assert.equal(gStart.userCode, 'ABCD-1234');

    const gTok = await req(addr.port, 'POST', '/api/github/login/token', { token: 'ghp_SECRET_TEST_123' });
    assert.equal(gTok.status, 200);
    assert.doesNotMatch(gTok.body, /ghp_SECRET_TEST_123/);

    const repos = JSON.parse((await req(addr.port, 'GET', '/api/github-repos')).body);
    assert.equal(repos.available, true);
    assert.equal(repos.repos[0].nameWithOwner, 'octocat/hello-world');

    await req(addr.port, 'POST', '/api/github/logout');
    const gs1 = JSON.parse((await req(addr.port, 'GET', '/api/github/status')).body);
    assert.equal(gs1.loggedIn, false);

    // 9. Delete project persists removal
    const delRes = await req(addr.port, 'DELETE', '/api/config/project?repo=octocat%2Fhello-world');
    assert.equal(delRes.status, 200);
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.projects.length, 0);

    // 10. Custom CLI adapter save & delete
    const adAdd = await req(addr.port, 'POST', '/api/config/adapter', {
      name: 'mycli',
      displayName: 'My CLI',
      binary: 'mycli-bin',
      args: '-p {prompt}',
    });
    assert.equal(adAdd.status, 200);
    const adFile = path.join(tmpDir, 'my-adapters', 'mycli.json');
    assert.equal(fs.existsSync(adFile), true);
    const adSpec = JSON.parse(fs.readFileSync(adFile, 'utf8'));
    assert.deepEqual(adSpec.binaries, ['mycli-bin']);
    assert.deepEqual(adSpec.args, ['-p', '{prompt}']);

    const adDel = await req(addr.port, 'DELETE', '/api/config/adapter?name=mycli');
    assert.equal(adDel.status, 200);
    assert.equal(fs.existsSync(adFile), false);

    // 10b. Toggle disabledClis persists and updates doctor report
    const togOff = JSON.parse((await req(addr.port, 'POST', '/api/config/adapter/toggle', { name: 'aider', disabled: true })).body);
    assert.equal(togOff.ok, true);
    assert.ok(togOff.disabledClis.includes('aider'));
    assert.equal(togOff.doctor.clis.find(c => c.name === 'aider').disabled, true);
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(saved.disabledClis, ['aider']);

    const togOn = JSON.parse((await req(addr.port, 'POST', '/api/config/adapter/toggle', { name: 'aider', disabled: false })).body);
    assert.equal(togOn.ok, true);
    assert.equal(togOn.doctor.clis.find(c => c.name === 'aider').disabled, false);

    // 10c. Smoke test API invokes mock custom CLI cleanly
    const mockJs = path.join(tmpDir, 'smoke-mock.mjs');
    fs.writeFileSync(mockJs, 'console.log("587");\n');
    const addSmoke = await req(addr.port, 'POST', '/api/config/adapter', {
      name: 'smokemock',
      displayName: 'Smoke Mock',
      binary: process.execPath,
      args: [mockJs, '{prompt}'],
    });
    assert.equal(addSmoke.status, 200);
    const smokeRes = JSON.parse((await req(addr.port, 'POST', '/api/config/adapter/smoke', { name: 'smokemock' })).body);
    assert.equal(smokeRes.ok, true);
    assert.equal(smokeRes.result.ok, true);
    assert.equal(smokeRes.result.replyOk, true);
    await req(addr.port, 'DELETE', '/api/config/adapter?name=smokemock');

    // 10d. CLI login start/status (with QR PNG data URL) + secure API key storage (never leaked)
    const qrFile = path.join(tmpDir, 'mock-qr.png');
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    fs.writeFileSync(qrFile, tinyPng);
    const loginBin = path.join(tmpDir, 'login-mock');
    if (process.platform === 'win32') {
      await req(addr.port, 'POST', '/api/config/adapter', {
        name: 'loginmock',
        displayName: 'Login Mock',
        binary: process.execPath,
        args: ['-e', 'console.log("ok")'],
      });
    } else {
      fs.writeFileSync(loginBin, `#!/bin/sh\necho "Open https://example.com/auth code WXYZ-1234 qr ${qrFile}"\n`, { mode: 0o755 });
      await req(addr.port, 'POST', '/api/config/adapter', {
        name: 'loginmock',
        displayName: 'Login Mock',
        binary: loginBin,
        args: '-p {prompt}',
      });
      const lsStart = JSON.parse((await req(addr.port, 'POST', '/api/config/adapter/login/start', { name: 'loginmock' })).body);
      assert.equal(lsStart.ok, true);
      assert.ok(lsStart.urls.includes('https://example.com/auth'));
      assert.equal(lsStart.userCode, 'WXYZ-1234');
      assert.match(lsStart.qrDataUrl, /^data:image\/png;base64,/);
      await new Promise(r => setTimeout(r, 120));
      const lsStatus = JSON.parse((await req(addr.port, 'GET', '/api/config/adapter/login/status')).body);
      assert.equal(lsStatus.state, 'success');
    }

    const envSave = await req(addr.port, 'POST', '/api/config/adapter/env', {
      name: 'loginmock',
      env: { OPENAI_API_KEY: 'sk-SUPER_SECRET_KEY_999' },
    });
    assert.equal(envSave.status, 200);
    assert.doesNotMatch(envSave.body, /sk-SUPER_SECRET_KEY_999/);
    const envData = JSON.parse(envSave.body);
    assert.deepEqual(envData.configuredKeys, ['OPENAI_API_KEY']);
    assert.deepEqual(envData.doctor.clis.find(c => c.name === 'loginmock').loginMeta.configuredKeys, ['OPENAI_API_KEY']);

    const envClear = JSON.parse((await req(addr.port, 'POST', '/api/config/adapter/env', {
      name: 'loginmock',
      env: { OPENAI_API_KEY: '' },
    })).body);
    assert.deepEqual(envClear.configuredKeys, []);
    await req(addr.port, 'DELETE', '/api/config/adapter?name=loginmock');

    // 11. buildAutoStartSpec returns expected structure
    const spec = buildAutoStartSpec('/opt/agent-fleet/bin/agent-fleet.mjs', cfgPath);
    assert.ok(spec.platform && spec.kind && spec.command);
  } finally {
    await ui.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-node hub pairs peer with pairing code, enforces Bearer auth, aggregates fleet overview, and proxies actions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-hub-peer-'));
  const hubCfgPath = path.join(tmpDir, 'hub.json');
  const peerCfgPath = path.join(tmpDir, 'peer.json');

  const hubCfg = {
    schemaVersion: 1,
    pc: 'pc-a',
    dataDir: path.join(tmpDir, 'hub-data'),
    minFreeDiskGb: 0, // the machine running this may really be low on space
    ui: { enabled: true, host: '127.0.0.1', port: 4310, peers: [] },
    projects: [],
  };
  const peerCfg = {
    schemaVersion: 1,
    pc: 'pc-b',
    dataDir: path.join(tmpDir, 'peer-data'),
    minFreeDiskGb: 0, // the machine running this may really be low on space
    ui: { enabled: true, host: '0.0.0.0', port: 4310, accessToken: 'PEER_SECRET_TOKEN_XYZ' },
    projects: [],
  };
  fs.writeFileSync(hubCfgPath, JSON.stringify(hubCfg, null, 2));
  fs.writeFileSync(peerCfgPath, JSON.stringify(peerCfg, null, 2));

  const hubRunner = new FleetRunner(hubCfg, { baseDir: tmpDir, configPath: hubCfgPath });
  hubRunner.doctorReport = { ok: true, clis: [], alerts: [], environment: { freeDiskGb: 80 } };
  hubRunner.tasksCache = [
    { id: 1, repo: 'org/shared', title: 'Task 1 (hub todo)', status: 'todo' },
    { id: 2, repo: 'org/shared', title: 'Task 2 (hub only)', status: 'review' },
  ];

  const peerRunner = new FleetRunner(peerCfg, { baseDir: tmpDir, configPath: peerCfgPath });
  peerRunner.doctorReport = { ok: true, clis: [], alerts: [{ level: 'warn', conclusion: 'peer alert', action: 'check' }], environment: { freeDiskGb: 60 } };
  peerRunner.tasksCache = [
    { id: 1, repo: 'org/shared', title: 'Task 1 (peer running)', status: 'running' },
    { id: 3, repo: 'org/shared', title: 'Task 3 (peer only)', status: 'blocked' },
  ];

  const hubUi = createUiServer({ runner: hubRunner, configPath: hubCfgPath });
  const peerUi = createUiServer({ runner: peerRunner, configPath: peerCfgPath, requireAuthForAll: true });
  const hubAddr = await hubUi.listen(0, '127.0.0.1');
  const peerAddr = await peerUi.listen(0, '127.0.0.1');

  try {
    // 1. Peer enforces Bearer auth on non-loopback requests
    const unauth = await req(peerAddr.port, 'GET', '/api/status');
    assert.equal(unauth.status, 401);
    const peerHz = await req(peerAddr.port, 'GET', '/healthz');
    assert.equal(peerHz.status, 200);

    // 2. Hub enables remote access and generates pairing codes
    const ra = JSON.parse((await req(hubAddr.port, 'POST', '/api/remote-access', { enabled: true })).body);
    assert.equal(ra.ok, true);
    assert.equal(ra.enabled, true);
    assert.equal(ra.needsRestart, true);
    assert.equal(hubCfg.ui.host, '0.0.0.0');
    assert.ok(hubCfg.ui.accessToken);

    // 3. Hub pairs peer via pairing code
    const pairingCode = `fleet-peer://http://127.0.0.1:${peerAddr.port}#PEER_SECRET_TOKEN_XYZ#pc-b`;
    const addPeer = await req(hubAddr.port, 'POST', '/api/peers', { pairingCode });
    assert.equal(addPeer.status, 200);
    assert.doesNotMatch(addPeer.body, /PEER_SECRET_TOKEN_XYZ/);
    const peerMeta = JSON.parse(addPeer.body).peer;
    assert.equal(peerMeta.id, 'pc-b');

    // Hub GET /api/config must NEVER leak peer token or local accessToken
    const hubConfigRes = await req(hubAddr.port, 'GET', '/api/config');
    assert.doesNotMatch(hubConfigRes.body, /PEER_SECRET_TOKEN_XYZ/);
    assert.doesNotMatch(hubConfigRes.body, new RegExp(hubCfg.ui.accessToken));

    // 4. Hub aggregates fleet overview (deduplicates Task #1 preferring running over todo)
    const ov = JSON.parse((await req(hubAddr.port, 'GET', '/api/fleet/overview')).body);
    assert.equal(ov.counts.nodesTotal, 2);
    assert.equal(ov.counts.nodesOnline, 2);
    assert.equal(ov.tasks.length, 3);
    const t1 = ov.tasks.find(t => t.id === 1);
    assert.equal(t1.status, 'running');
    assert.equal(t1.sourceNode, 'pc-b');
    assert.equal(ov.alerts.length, 1);
    assert.equal(ov.alerts[0].nodeName, 'pc-b');

    // 5. Transparent proxy pauses ONLY the peer, not the hub
    const pausePeer = await req(hubAddr.port, 'POST', '/api/node/pc-b/api/control/pause');
    assert.equal(pausePeer.status, 200);
    assert.equal(peerRunner.paused, true);
    assert.equal(hubRunner.paused, false);

    // Proxy blocks recursive /api/node/ chaining
    const chainBlock = await req(hubAddr.port, 'GET', '/api/node/pc-b/api/node/other/api/status');
    assert.equal(chainBlock.status, 403);

    // 6. Remove peer cleanly
    const delPeer = await req(hubAddr.port, 'DELETE', '/api/peers?id=pc-b');
    assert.equal(delPeer.status, 200);
    const savedHub = JSON.parse(fs.readFileSync(hubCfgPath, 'utf8'));
    assert.equal(savedHub.ui.peers.length, 0);
  } finally {
    await hubUi.close();
    await peerUi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/peers/sync-github transfers token over Bearer auth without leaking it, and buildSavedTokenGitEnv works', async () => {
  const { buildSavedTokenGitEnv, tokenFilePath } = await import('../worker/lib/github-auth.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-gh-sync-'));
  const hubData = path.join(tmpDir, 'hub-data');
  const peerData = path.join(tmpDir, 'peer-data');
  fs.mkdirSync(hubData, { recursive: true });
  fs.mkdirSync(peerData, { recursive: true });

  // No token saved yet
  assert.deepEqual(buildSavedTokenGitEnv(hubData), {});

  // Saved token produces valid extraheader git config
  fs.writeFileSync(tokenFilePath(hubData), JSON.stringify({ username: 'alice', token: 'ghp_FAKE_TOKEN_123456' }));
  const gitEnv = buildSavedTokenGitEnv(hubData);
  assert.equal(gitEnv.GIT_CONFIG_COUNT, '1');
  assert.equal(gitEnv.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
  assert.match(gitEnv.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /);

  let peerReceivedToken = null;
  const hubRunner = new FleetRunner({
    pc: 'hub',
    dataDir: hubData,
    ui: { host: '127.0.0.1', port: 0, accessToken: 'HUB_TOK', peers: [] },
    projects: [],
  }, { baseDir: tmpDir });
  const peerRunner = new FleetRunner({
    pc: 'peer1',
    dataDir: peerData,
    ui: { host: '0.0.0.0', port: 0, accessToken: 'PEER_TOK' },
    projects: [],
  }, { baseDir: tmpDir });

  const hubUi = createUiServer({
    runner: hubRunner,
    githubApi: {
      getStatus: async () => ({ ghInstalled: false, loggedIn: true, method: 'token', username: 'alice' }),
      resolveToken: async () => ({ token: 'ghp_FAKE_TOKEN_123456', source: 'token' }),
    },
  });
  const peerUi = createUiServer({
    runner: peerRunner,
    requireAuthForAll: true,
    githubApi: {
      getStatus: async () => ({ ghInstalled: false, loggedIn: Boolean(peerReceivedToken), method: 'token', username: 'alice' }),
      loginWithToken: async tok => {
        peerReceivedToken = tok;
        return { ok: true, loggedIn: true, method: 'token', username: 'alice' };
      },
    },
  });

  const hubAddr = await hubUi.listen(0, '127.0.0.1');
  const peerAddr = await peerUi.listen(0, '127.0.0.1');
  hubRunner.config.ui.peers = [{ id: 'peer1', name: 'peer1', url: `http://127.0.0.1:${peerAddr.port}`, token: 'PEER_TOK' }];

  const nonLoopUi = createUiServer({
    runner: hubRunner,
    requireAuthForAll: true,
    githubApi: { resolveToken: async () => ({ token: 'ghp_FAKE_TOKEN_123456', source: 'token' }) },
  });
  const nonLoopAddr = await nonLoopUi.listen(0, '127.0.0.1');

  try {
    // Non-loopback caller must be rejected with 403
    const denied = await req(nonLoopAddr.port, 'POST', '/api/peers/sync-github', { peerId: 'peer1' }, { Authorization: 'Bearer HUB_TOK' });
    assert.equal(denied.status, 403);

    // Loopback hub sync succeeds without leaking token
    const syncRes = await req(hubAddr.port, 'POST', '/api/peers/sync-github', { peerId: 'peer1' });
    assert.equal(syncRes.status, 200);
    assert.doesNotMatch(syncRes.body, /ghp_FAKE_TOKEN_123456/);
    assert.equal(peerReceivedToken, 'ghp_FAKE_TOKEN_123456');
    const parsed = JSON.parse(syncRes.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.username, 'alice');
  } finally {
    await hubUi.close();
    await peerUi.close();
    await nonLoopUi.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/tasks/add and GET/POST /api/agent-setup work cleanly with loopback guard', async () => {
  let dispatched = null;
  let setupCalls = [];
  const audits = [];
  const fakeRunner = {
    config: { pc: 'ui-test', ui: { accessToken: 'TOK' }, projects: [{ repo: 'org/demo', branch: 'dev', roles: [{ id: 'dev-1', cli: 'doubao' }] }] },
    runtimeDir: '/tmp',
    _writeAudit(entry) { audits.push(entry); },
    async evaluateRepo() { return { skipped: false }; },
    getSnapshot() {
      return { pc: 'ui-test', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], doctor: null };
    },
  };
  const ui = createUiServer({
    runner: fakeRunner,
    dispatchTaskFn: async opts => {
      dispatched = opts;
      return { ok: true, dryRun: opts.dryRun, repo: opts.repo, branch: opts.branch, id: 9, row: '| 9 | ... |', pushed: !opts.dryRun };
    },
    setupAgentFn: opts => {
      setupCalls.push(opts);
      return { ok: true, dryRun: opts.dryRun, skillsInstalled: [], mcpConfigured: [], mcpSnippet: { mcpServers: { 'agent-fleet': { args: ['mcp'] } } } };
    },
  });
  const nonLoop = createUiServer({ runner: fakeRunner, requireAuthForAll: true });
  const addr = await ui.listen(0, '127.0.0.1');
  const nlAddr = await nonLoop.listen(0, '127.0.0.1');
  try {
    const bad = await req(addr.port, 'POST', '/api/tasks/add', { repo: 'org/demo' });
    assert.equal(bad.status, 400);

    // Lead cross-repo dispatch must be rejected (403) and audited
    const crossRepo = await req(addr.port, 'POST', '/api/tasks/add', {
      repo: 'org/demo',
      title: 'Unauthorized',
      dispatchedBy: 'lead:other/repo',
    });
    assert.equal(crossRepo.status, 403);
    assert.ok(audits.some(a => a.event === 'task_dispatch_denied' && a.dispatchedBy === 'lead:other/repo'));

    // Structured dry-run dispatch forwards scheduling tags
    const add = await req(addr.port, 'POST', '/api/tasks/add', {
      repo: 'org/demo',
      title: 'Add CSV',
      assignee: 'dev-1',
      parallelGroup: 'A',
      needs: ['gpu'],
      slots: ['heavy'],
      targetNode: 'ui-test',
      dispatchedBy: 'lead:org/demo',
      dryRun: true,
    });
    assert.equal(add.status, 200);
    const addData = JSON.parse(add.body);
    assert.equal(addData.id, 9);
    assert.equal(dispatched.branch, 'dev');
    assert.equal(dispatched.dryRun, true);
    assert.equal(dispatched.parallelGroup, 'A');
    assert.deepEqual(dispatched.needs, ['gpu']);
    assert.deepEqual(dispatched.slots, ['heavy']);
    assert.equal(dispatched.targetNode, 'ui-test');

    // Names nobody has are refused with the list of real ones, instead of leaving a task no computer will take
    for (const wrong of [{ assignee: 'dev-9' }, { targetNode: 'nowhere' }]) {
      const r = await req(addr.port, 'POST', '/api/tasks/add', { repo: 'org/demo', title: 'Typo', dryRun: true, ...wrong });
      assert.equal(r.status, 400, r.body);
    }

    // Non-dryRun dispatch records audit entry
    const addReal = await req(addr.port, 'POST', '/api/tasks/add', {
      repo: 'org/demo',
      title: 'Real dispatch',
      assignee: 'dev-1',
      dispatchedBy: 'gm',
      dryRun: false,
    }, { 'X-AF-Source': 'mcp' });
    assert.equal(addReal.status, 200);
    assert.ok(audits.some(a => a.event === 'task_dispatch' && a.dispatchedBy === 'gm' && a.source === 'mcp' && a.task === 9));

    const getSetup = await req(addr.port, 'GET', '/api/agent-setup');
    assert.equal(getSetup.status, 200);
    assert.equal(setupCalls[0].dryRun, true);

    const postSetup = await req(addr.port, 'POST', '/api/agent-setup', { targets: 'auto', dryRun: false });
    assert.equal(postSetup.status, 200);
    assert.equal(setupCalls[1].dryRun, false);

    const denied = await req(nlAddr.port, 'GET', '/api/agent-setup', null, { Authorization: 'Bearer TOK' });
    assert.equal(denied.status, 403);
  } finally {
    await ui.close();
    await nonLoop.close();
  }
});

test('GET /api/audit returns newest-first JSONL entries and is loopback-only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-audit-ui-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'audit.log'), [
      JSON.stringify({ ts: '2026-12-27T01:00:00Z', event: 'intervene', source: 'ui' }),
      JSON.stringify({ ts: '2026-12-27T02:00:00Z', event: 'gm_action_denied', source: 'mcp' }),
    ].join('\n') + '\n');
    const fakeRunner = {
      config: { pc: 'audit-test', ui: { accessToken: 'TOK' }, projects: [] },
      dataDir: tmpDir,
      runtimeDir: tmpDir,
      upsertProject(input) { return applyProjectUpsert(this.config, input); },
      getSnapshot() { return { pc: 'audit-test', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
    };
    const ui = createUiServer({ runner: fakeRunner });
    const nonLoop = createUiServer({ runner: fakeRunner, requireAuthForAll: true });
    const addr = await ui.listen(0, '127.0.0.1');
    const nlAddr = await nonLoop.listen(0, '127.0.0.1');
    try {
      const ok = await req(addr.port, 'GET', '/api/audit?limit=10');
      assert.equal(ok.status, 200);
      const data = JSON.parse(ok.body);
      assert.equal(data.count, 2);
      assert.equal(data.entries[0].event, 'gm_action_denied');
      assert.equal(data.entries[1].event, 'intervene');

      const denied = await req(nlAddr.port, 'GET', '/api/audit?limit=10', null, { Authorization: 'Bearer TOK' });
      assert.equal(denied.status, 403);

      // POST /api/control/gc works in dryRun mode and is loopback-only
      const gcOk = await req(addr.port, 'POST', '/api/control/gc', { dryRun: true, maxAgeDays: 14, maxRuns: 50, pruneGitMirrors: false });
      assert.equal(gcOk.status, 200);
      const gcData = JSON.parse(gcOk.body);
      assert.equal(gcData.ok, true);
      assert.equal(gcData.dryRun, true);
      const gcDenied = await req(nlAddr.port, 'POST', '/api/control/gc', { dryRun: true }, { Authorization: 'Bearer TOK' });
      assert.equal(gcDenied.status, 403);

      // Upgraded UI markup includes project board, resource strip, done toggle, audit table, and Agent interface hub
      const html = await req(addr.port, 'GET', '/');
      assert.equal(html.status, 200);
      for (const marker of ['id="kpiStrip"', 'id="btnMoreMenu"', 'id="raRelayEnableBtn"', 'id="projectBoard"', 'id="pmDisplayName"', 'id="pmObserveOnly"', 'id="pmSyncPeers"', 'id="peersSyncAllProjectsBtn"', 'id="btnNewTask"', 'id="agCopyGmPromptBtn"', 'id="resourceStrip"', 'id="btnShowDone"', 'id="auditTableWrap"', 'id="ntSlotHeavy"']) {
        assert.ok(html.body.includes(marker), `missing UI marker: ${marker}`);
      }

      // Pure-board project (roles: []) + displayName is accepted
      const projRes = await req(addr.port, 'POST', '/api/config/project', {
        repo: 'org/hq-only',
        displayName: '总控项目',
        branch: 'dev',
        taskSource: 'markdown-plan',
        roles: [],
      });
      assert.equal(projRes.status, 200);
      const projData = JSON.parse(projRes.body);
      assert.equal(projData.ok, true);
      assert.equal(projData.project.displayName, '总控项目');
      assert.deepEqual(projData.project.roles, []);
    } finally {
      await ui.close();
      await nonLoop.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/peers/sync-projects syncs Hub projects to peers while preserving worker roles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-sync-proj-'));
  try {
    const audits = [];
    const peerRunner = {
      config: {
        pc: 'worker-a',
        ui: { accessToken: 'PEER_TOK' },
        projects: [
          {
            repo: 'org/existing',
            displayName: '旧名',
            branch: 'dev',
            taskSource: 'markdown-plan',
            roles: [{ id: 'art-1', cli: 'doubao', needs: ['gpu'] }],
          },
        ],
      },
      dataDir: tmpDir,
      runtimeDir: tmpDir,
      getSanitizedConfig() { return { pc: 'worker-a', projects: this.config.projects }; },
      upsertProject(input) { return applyProjectUpsert(this.config, input); },
      getSnapshot() { return { pc: 'worker-a', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
    };
    const peerUi = createUiServer({ runner: peerRunner, requireAuthForAll: true });
    const peerAddr = await peerUi.listen(0, '127.0.0.1');

    const hubRunner = {
      config: {
        pc: 'hub',
        ui: {
          accessToken: 'HUB_TOK',
          peers: [{ id: 'worker-a', name: 'worker-a', url: `http://127.0.0.1:${peerAddr.port}`, token: 'PEER_TOK' }],
        },
        projects: [
          { repo: 'org/existing', displayName: '我的游戏', branch: 'main', taskSource: 'markdown-plan', roles: [] },
          { repo: 'org/brand-new', displayName: '调研', branch: 'dev', taskSource: 'markdown-plan', roles: [] },
        ],
      },
      dataDir: tmpDir,
      runtimeDir: tmpDir,
      _writeAudit(e) { audits.push(e); },
      getSnapshot() { return { pc: 'hub', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
    };
    const hubUi = createUiServer({ runner: hubRunner });
    const nonLoopUi = createUiServer({ runner: hubRunner, requireAuthForAll: true });
    const hubAddr = await hubUi.listen(0, '127.0.0.1');
    const nonLoopAddr = await nonLoopUi.listen(0, '127.0.0.1');

    try {
      const denied = await req(nonLoopAddr.port, 'POST', '/api/peers/sync-projects', {}, { Authorization: 'Bearer HUB_TOK' });
      assert.equal(denied.status, 403);

      const res = await req(hubAddr.port, 'POST', '/api/peers/sync-projects', {});
      assert.equal(res.status, 200);
      const data = JSON.parse(res.body);
      assert.equal(data.ok, true);
      assert.equal(data.projectsCount, 2);
      assert.equal(data.peersTotal, 1);
      assert.equal(data.peersOk, 1);
      assert.equal(data.results[0].projects[0].action, 'updated');
      assert.equal(data.results[0].projects[0].preservedRoles, 1);
      assert.equal(data.results[0].projects[1].action, 'created');
      assert.equal(data.results[0].projects[1].preservedRoles, 0);

      // Existing worker roles MUST remain intact while metadata updates
      const updated = peerRunner.config.projects.find(p => p.repo === 'org/existing');
      assert.equal(updated.displayName, '我的游戏');
      assert.equal(updated.branch, 'main');
      assert.equal(updated.roles.length, 1);
      assert.equal(updated.roles[0].id, 'art-1');

      // New project arrives cleanly with roles: []
      const created = peerRunner.config.projects.find(p => p.repo === 'org/brand-new');
      assert.ok(created);
      assert.equal(created.displayName, '调研');
      assert.deepEqual(created.roles, []);
      assert.ok(audits.some(a => a.event === 'peers_sync_projects'));

      // Single-repo filter returns 404 when not on Hub
      const missing = await req(hubAddr.port, 'POST', '/api/peers/sync-projects', { repo: 'org/not-there' });
      assert.equal(missing.status, 404);
    } finally {
      await hubUi.close();
      await nonLoopUi.close();
      await peerUi.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('relay:// E2E encrypted tunnel pairs loopback-only worker, syncs projects, and blocks loopback-only routes', async () => {
  const { createRelayServer } = await import('../relay/bell-relay.mjs');
  const { BellSseTrigger } = await import('../worker/triggers/bell-sse.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-relay-pair-'));
  const relay = await createRelayServer({
    dbPath: ':memory:',
    webhookSecret: 'sec',
    statusToken: 'st',
    nodeTokens: { hub: 'HUB_BELL', w1: 'W1_BELL' },
    forceFallback: true,
  });
  const relayAddr = await relay.listen(0, '127.0.0.1');
  const relayBase = `http://127.0.0.1:${relayAddr.port}`;

  const workerRunner = {
    config: {
      pc: 'w1',
      ui: { host: '127.0.0.1', port: 0, accessToken: 'W1_PAIR_SECRET' },
      trigger: { mode: 'bell-sse', url: `${relayBase}/events`, token: 'W1_BELL' },
      projects: [],
    },
    dataDir: tmpDir,
    runtimeDir: tmpDir,
    getSanitizedConfig() { return { pc: 'w1', projects: this.config.projects }; },
    upsertProject(input) { return applyProjectUpsert(this.config, input); },
    getSnapshot() { return { pc: 'w1', paused: false, triggerMode: 'bell-sse', triggerState: 'RELAY_CONNECTED', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
  };
  const workerUi = createUiServer({ runner: workerRunner });
  await workerUi.listen(0, '127.0.0.1');

  const workerTrigger = new BellSseTrigger({
    pc: 'w1',
    url: `${relayBase}/events`,
    ackUrl: `${relayBase}/ack`,
    token: 'W1_BELL',
    cursorFile: path.join(tmpDir, 'cursor.json'),
    safetySyncMs: 0,
    onRpc: payload => workerRunner.onTunnelRpc?.(payload),
  });

  const hubRunner = {
    config: {
      pc: 'hub',
      ui: { host: '127.0.0.1', port: 0, peers: [] },
      trigger: { mode: 'bell-sse', url: `${relayBase}/events`, token: 'HUB_BELL' },
      projects: [{ repo: 'org/cloud-proj', displayName: '云端项目', branch: 'dev', taskSource: 'markdown-plan', roles: [] }],
    },
    dataDir: tmpDir,
    runtimeDir: tmpDir,
    getPeerWithSecret(id) { return this.config.ui.peers.find(p => p.id === id) ?? null; },
    upsertPeer(input) {
      const rec = { id: input.id || 'w1', name: input.name || 'w1', url: input.url, token: input.token };
      this.config.ui.peers.push(rec);
      return { ...rec, hasToken: true };
    },
    getSanitizedConfig() { return { pc: 'hub', projects: this.config.projects }; },
    getSnapshot() { return { pc: 'hub', paused: false, triggerMode: 'bell-sse', triggerState: 'RELAY_CONNECTED', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: this.config.projects, doctor: null }; },
  };
  const hubUi = createUiServer({ runner: hubRunner });
  const hubAddr = await hubUi.listen(0, '127.0.0.1');

  try {
    workerTrigger.start();
    await new Promise(r => setTimeout(r, 80));

    // Pair loopback-only worker using fleet-peer://relay://w1#...
    const pair = await req(hubAddr.port, 'POST', '/api/peers', {
      pairingCode: 'fleet-peer://relay://w1#W1_PAIR_SECRET#w1',
    });
    assert.equal(pair.status, 200, pair.body);
    assert.equal(JSON.parse(pair.body).peer.url, 'relay://w1');

    // Overview aggregates worker over encrypted tunnel
    const ov = await req(hubAddr.port, 'GET', '/api/fleet/overview');
    assert.equal(ov.status, 200);
    const ovData = JSON.parse(ov.body);
    assert.equal(ovData.counts.nodesOnline, 2);
    assert.equal(ovData.nodes.find(n => n.id === 'w1')?.online, true);

    // Project sync works over encrypted tunnel
    const syncRes = await req(hubAddr.port, 'POST', '/api/peers/sync-projects', {});
    assert.equal(syncRes.status, 200);
    assert.equal(workerRunner.config.projects[0]?.displayName, '云端项目');

    // Proxy status works, while loopback-only /api/audit MUST return 403 over tunnel!
    const proxiedStatus = await req(hubAddr.port, 'GET', '/api/node/w1/api/status');
    assert.equal(proxiedStatus.status, 200);
    assert.equal(JSON.parse(proxiedStatus.body).pc, 'w1');

    const blockedAudit = await req(hubAddr.port, 'GET', '/api/node/w1/api/audit');
    assert.equal(blockedAudit.status, 403);
  } finally {
    workerTrigger.stop();
    await hubUi.close();
    await workerUi.close();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/node-snapshot batches 4 endpoints, SWR caches fleet overview, and enforces loopback on POST /api/signin/run', async () => {
  let snapshotHits = 0;
  let runCalls = 0;
  const mockSigninStatus = {
    configured: true,
    enabled: true,
    platform: 'linux',
    today: '2026-12-27',
    summary: { total: 1, eligible: 1, done: 1, needLogin: 0, failed: 0, pending: 0 },
    alerts: [],
    providers: [{ id: 'demo', label: 'Demo', enabled: true, platformMatched: true, validCommand: true, status: 'success', message: 'ok' }],
    templates: [],
  };

  const signinCalls = [];
  const peerRunner = {
    config: { pc: 'peer-fast', projects: [], ui: { accessToken: 'PEER_TOK_123' } },
    doctorReport: { ok: true, clis: [], alerts: [] },
    getSigninStatus: () => mockSigninStatus,
    getSigninSummary: () => mockSigninStatus.summary,
    updateSignin: input => { signinCalls.push(input); return mockSigninStatus; },
    startSigninLogin: id => { signinCalls.push(id); return mockSigninStatus; },
    runSignin: async () => { runCalls += 1; return { ok: true, results: [{ id: 'demo', status: 'success' }], status: mockSigninStatus }; },
    getSanitizedConfig: () => ({ pc: 'peer-fast', projects: [] }),
    getSnapshot() {
      snapshotHits += 1;
      return { pc: 'peer-fast', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: [], doctor: this.doctorReport, signin: mockSigninStatus.summary };
    },
  };
  const peerUi = createUiServer({ runner: peerRunner });
  const peerAddr = await peerUi.listen(0, '127.0.0.1');

  const hubRunner = {
    config: {
      pc: 'hub-fast',
      projects: [],
      ui: {
        accessToken: 'HUB_TOK_123',
        peers: [{ id: 'p1', name: 'peer-fast', url: `http://127.0.0.1:${peerAddr.port}`, token: 'PEER_TOK_123' }],
      },
    },
    doctorReport: { ok: true, clis: [], alerts: [] },
    getSigninStatus: () => mockSigninStatus,
    getSigninSummary: () => mockSigninStatus.summary,
    runSignin: async () => { runCalls += 1; return { ok: true, results: [{ id: 'demo', status: 'success' }], status: mockSigninStatus }; },
    getSanitizedConfig: () => ({ pc: 'hub-fast', projects: [], peers: [{ id: 'p1', name: 'peer-fast', url: `http://127.0.0.1:${peerAddr.port}` }] }),
    getSnapshot: () => ({ pc: 'hub-fast', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: [], doctor: null, signin: mockSigninStatus.summary }),
  };
  hubRunner.getPeerWithSecret = id => hubRunner.config.ui.peers.find(p => p.id === id);
  const hubUi = createUiServer({ runner: hubRunner });
  const hubAddr = await hubUi.listen(0, '127.0.0.1');

  try {
    // 1. Single round-trip /api/node-snapshot
    const snapRes = await req(peerAddr.port, 'GET', '/api/node-snapshot', null, { Authorization: 'Bearer PEER_TOK_123', 'X-AF-Tunnel': '1' });
    assert.equal(snapRes.status, 200);
    const snap = JSON.parse(snapRes.body);
    assert.equal(snap.status.pc, 'peer-fast');
    assert.equal(snap.signin.summary.done, 1);

    // 2. First overview hits peer once via /api/node-snapshot; second warm overview serves SWR cache with 0 extra hits
    const beforeCold = snapshotHits;
    const ov1 = await req(hubAddr.port, 'GET', '/api/fleet/overview');
    assert.equal(ov1.status, 200);
    const ov1Data = JSON.parse(ov1.body);
    assert.equal(ov1Data.counts.nodesOnline, 2);
    assert.equal(ov1Data.nodes.find(n => n.id === 'p1')?.signin?.summary?.done, 1);
    const afterCold = snapshotHits;
    assert.ok(afterCold > beforeCold);

    const ov2 = await req(hubAddr.port, 'GET', '/api/fleet/overview');
    assert.equal(ov2.status, 200);
    assert.equal(snapshotHits, afterCold);

    // 3. ?fresh=1 forces immediate refresh
    const ov3 = await req(hubAddr.port, 'GET', '/api/fleet/overview?fresh=1');
    assert.equal(ov3.status, 200);
    assert.ok(snapshotHits > afterCold);

    if (!signinInstalled) return;
    // 4. GET /api/signin/status allowed remotely with Bearer; POST /api/signin/run MUST return 403 over tunnel
    const remoteSiGet = await req(peerAddr.port, 'GET', '/api/signin/status', null, { Authorization: 'Bearer PEER_TOK_123', 'X-AF-Tunnel': '1' });
    assert.equal(remoteSiGet.status, 200);
    const remoteSiPost = await req(peerAddr.port, 'POST', '/api/signin/run', { command: ['evil'] }, { Authorization: 'Bearer PEER_TOK_123', 'X-AF-Tunnel': '1' });
    assert.equal(remoteSiPost.status, 403);
    assert.equal(runCalls, 0);

    // The switch and the login button work from the hub, but only pass ids and flags on.
    const viaHub = (p, body) => req(hubAddr.port, 'POST', `/api/node/p1${p}`, body);
    assert.equal((await viaHub('/api/signin/config', { enabled: false, command: ['evil'], providers: [{ id: 'x', command: ['evil'] }] })).status, 200);
    assert.equal((await viaHub('/api/signin/login', { providerId: 'demo', loginCommand: 'evil' })).status, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(signinCalls)), [{ enabled: false }, 'demo']);
    assert.equal((await req(peerAddr.port, 'POST', '/api/signin/login', { providerId: 'demo' }, { 'X-AF-Tunnel': '1' })).status, 401);

    // 5. Loopback POST /api/signin/run succeeds
    const localSiPost = await req(hubAddr.port, 'POST', '/api/signin/run', { providerId: 'demo' });
    assert.equal(localSiPost.status, 200);
    assert.equal(runCalls, 1);
  } finally {
    await hubUi.close();
    await peerUi.close();
  }
});

test('Multi-account API routes support CRUD, switching, failover toggle, and Bearer auth without leaking secrets', async () => {
  const { createAccountManager } = await import('../worker/lib/accounts.mjs');
  const { loadCliEnv, saveCliEnv } = await import('../worker/lib/cli-auth.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-ui-acct-'));
  const cfg = { pc: 'acct-node', projects: [], ui: { accessToken: 'ACCT_TOK' }, cliAccounts: {} };
  const mgr = createAccountManager({ config: cfg, dataDir: tmpDir, baseDir: tmpDir });
  const runner = {
    config: cfg,
    doctorReport: { ok: true, clis: [{ name: 'claude', displayName: 'Claude Code', installed: true }], alerts: [] },
    accountManager: mgr,
    getAccountsStatus: () => mgr.listAccounts({ clis: runner.doctorReport.clis }),
    getAccountsSummary: () => mgr.getSummary({ clis: runner.doctorReport.clis }),
    upsertAccount: input => mgr.upsertAccount(input, { allowQuotaCommand: false }),
    removeAccount: (cli, id, opts) => mgr.removeAccount(cli, id, opts),
    switchAccount: (cli, id, opts) => mgr.switchAccount(cli, id, opts),
    setAccountAutoFailover: (cli, en) => mgr.setAutoFailover(cli, en),
    setMultiAccount: en => mgr.setMultiAccount(en),
    saveCliEnv: async (cli, env, { accountId = null } = {}) => ({
      ...saveCliEnv(tmpDir, cli, env, accountId),
      accounts: mgr.listAccounts({ clis: runner.doctorReport.clis }),
    }),
    getSanitizedConfig: () => ({ pc: 'acct-node', projects: [] }),
    getSnapshot: () => ({ pc: 'acct-node', paused: false, triggerMode: 'direct', triggerState: 'IDLE', activeRuns: [], activeClaims: [], conflicts: [], tasks: [], projects: [], doctor: runner.doctorReport }),
  };
  const ui = createUiServer({ runner });
  const addr = await ui.listen(0, '127.0.0.1');
  try {
    assert.equal((await req(addr.port, 'POST', '/api/accounts', { cli: 'claude', id: 'early' })).status, 400);
    assert.equal((await req(addr.port, 'POST', '/api/accounts/multi', { enabled: true }, { Authorization: 'Bearer ACCT_TOK', 'X-AF-Tunnel': '1' })).status, 403);
    assert.equal(JSON.parse((await req(addr.port, 'POST', '/api/accounts/multi', { enabled: true })).body).multiAccount, true);
    const postRes = await req(addr.port, 'POST', '/api/accounts', {
      cli: 'claude',
      id: 'backup1',
      label: '备用号',
      mode: 'apikey',
      priority: 5,
      quotaCommand: ['evil-cmd'],
      env: { ANTHROPIC_API_KEY: 'sk-never-leak-999' },
    });
    assert.equal(postRes.status, 200, postRes.body);
    assert.doesNotMatch(postRes.body, /sk-never-leak-999/);
    assert.equal(loadCliEnv(tmpDir, 'claude', 'backup1').ANTHROPIC_API_KEY, 'sk-never-leak-999');
    assert.equal(cfg.cliAccounts.claude.accounts[0].quotaCommand, undefined);

    // Remote GET /api/accounts works with Bearer auth and never leaks secret values
    const getRes = await req(addr.port, 'GET', '/api/accounts', null, { Authorization: 'Bearer ACCT_TOK', 'X-AF-Tunnel': '1' });
    assert.equal(getRes.status, 200);
    assert.doesNotMatch(getRes.body, /sk-never-leak-999/);
    const getJson = JSON.parse(getRes.body);
    assert.equal(getJson.summary.multiCliCount, 1);
    assert.equal(getJson.clis.find(g => g.cli === 'claude').autoFailover, false);

    // Switch & failover toggle (default false -> true -> false)
    const sw = await req(addr.port, 'POST', '/api/accounts/switch', { cli: 'claude', accountId: 'backup1' });
    assert.equal(sw.status, 200);
    assert.equal(JSON.parse(sw.body).activeAccountId, 'backup1');

    const foOn = await req(addr.port, 'POST', '/api/accounts/failover', { cli: 'claude', autoFailover: true });
    assert.equal(foOn.status, 200);
    assert.equal(JSON.parse(foOn.body).autoFailover, true);

    const foOff = await req(addr.port, 'POST', '/api/accounts/failover', { cli: 'claude', autoFailover: false });
    assert.equal(foOff.status, 200);
    assert.equal(JSON.parse(foOff.body).autoFailover, false);

    // Delete removes backup1 & clears key
    const del = await req(addr.port, 'DELETE', '/api/accounts?cli=claude&id=backup1');
    assert.equal(del.status, 200);
    assert.equal(loadCliEnv(tmpDir, 'claude', 'backup1').ANTHROPIC_API_KEY, undefined);
    assert.equal(cfg.cliAccounts.claude.activeAccountId, 'default');
  } finally {
    await ui.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local login reuse helpers and resolveEffectiveNodeRole work without leaking secrets', async () => {
  const {
    GITHUB_METHOD_LABELS,
    buildGitAuthEnv,
    parseGhHostsToken,
    readGitCredentialsFile,
  } = await import('../worker/lib/github-auth.mjs');
  const { detectLocalCliAuth } = await import('../worker/lib/cli-auth.mjs');
  const { applyRelayUpdate, resolveEffectiveNodeRole, sanitizeWorkerConfig } = await import('../worker/lib/config-store.mjs');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'af-local-reuse-'));
  const tmpData = path.join(tmpHome, 'data');
  fs.mkdirSync(tmpData, { recursive: true });
  try {
    // 1. gh hosts.yml parsing
    const parsedHosts = parseGhHostsToken('github.com:\n    user: octocat\n    oauth_token: fake_tok_hosts_123\n    git_protocol: https\n');
    assert.deepEqual(parsedHosts, { token: 'fake_tok_hosts_123', username: 'octocat' });
    assert.ok(GITHUB_METHOD_LABELS['gh-hosts']);
    assert.ok(GITHUB_METHOD_LABELS.env);

    // 2. .git-credentials parsing
    fs.writeFileSync(path.join(tmpHome, '.git-credentials'), 'https://octocat:fake_tok_cred_456@github.com\n');
    const parsedCred = readGitCredentialsFile(tmpHome);
    assert.deepEqual(parsedCred, { username: 'octocat', password: 'fake_tok_cred_456' });

    // 3. buildGitAuthEnv priority: env > gh hosts.yml > .git-credentials
    const fromCred = buildGitAuthEnv(tmpData, { env: {}, homeDir: tmpHome });
    assert.equal(fromCred.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(Buffer.from(fromCred.GIT_CONFIG_VALUE_0.replace(/^AUTHORIZATION: basic /, ''), 'base64').toString('utf8'), 'x-access-token:fake_tok_cred_456');

    const ghDir = path.join(tmpHome, '.config', 'gh');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(path.join(ghDir, 'hosts.yml'), 'github.com:\n    oauth_token: fake_tok_hosts_789\n');
    const fromHosts = buildGitAuthEnv(tmpData, { env: {}, homeDir: tmpHome });
    assert.equal(Buffer.from(fromHosts.GIT_CONFIG_VALUE_0.replace(/^AUTHORIZATION: basic /, ''), 'base64').toString('utf8'), 'x-access-token:fake_tok_hosts_789');

    const fromEnv = buildGitAuthEnv(tmpData, { env: { GH_TOKEN: 'fake_tok_env_999' }, homeDir: tmpHome });
    assert.equal(Buffer.from(fromEnv.GIT_CONFIG_VALUE_0.replace(/^AUTHORIZATION: basic /, ''), 'base64').toString('utf8'), 'x-access-token:fake_tok_env_999');

    // 4. detectLocalCliAuth detects local session files & env keys without leaking raw tokens
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.claude', '.credentials.json'), '{"secret":"do-not-expose"}');
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.codex', 'auth.json'), '{"token":"secret-codex"}');

    const claudeAuth = detectLocalCliAuth('claude', { homeDir: tmpHome, env: {} });
    assert.equal(claudeAuth.detected, true);
    assert.equal(claudeAuth.source, 'local-session');
    assert.doesNotMatch(JSON.stringify(claudeAuth), /do-not-expose/);

    const codexAuth = detectLocalCliAuth('codex', { homeDir: tmpHome, env: {} });
    assert.equal(codexAuth.detected, true);
    assert.equal(codexAuth.source, 'local-session');
    assert.doesNotMatch(JSON.stringify(codexAuth), /secret-codex/);

    const openaiEnvAuth = detectLocalCliAuth('aider', { homeDir: tmpHome, env: { OPENAI_API_KEY: 'sk-never-show' } });
    assert.equal(openaiEnvAuth.detected, true);
    assert.equal(openaiEnvAuth.source, 'env-key');
    assert.doesNotMatch(JSON.stringify(openaiEnvAuth), /sk-never-show/);

    const missingAuth = detectLocalCliAuth('qwen', { homeDir: tmpHome, env: {} });
    assert.equal(missingAuth.detected, false);

    // 5. resolveEffectiveNodeRole + applyRelayUpdate persistence
    assert.equal(resolveEffectiveNodeRole({ trigger: { mode: 'direct' }, projects: [] }), 'standalone');
    assert.equal(resolveEffectiveNodeRole({ ui: { peers: [{ id: 'w1' }] } }), 'hub');
    assert.equal(resolveEffectiveNodeRole({ trigger: { mode: 'bell-sse' }, ui: { accessToken: 'T' }, projects: [] }), 'worker');
    assert.equal(resolveEffectiveNodeRole({ nodeRole: 'hub', trigger: { mode: 'bell-sse' }, ui: { accessToken: 'T' } }), 'hub');

    const cfg = { pc: 'n1', trigger: { mode: 'direct' }, projects: [] };
    applyRelayUpdate(cfg, { nodeRole: 'worker' });
    assert.equal(cfg.nodeRole, 'worker');
    const san = sanitizeWorkerConfig(cfg);
    assert.equal(san.nodeRole, 'worker');
    assert.equal(san.effectiveNodeRole, 'worker');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('the board follows the newest reading of the task list and what each computer is doing now', () => {
  const node = (id, tasks, activeRuns = [], online = true) => ({ id, name: id, online, status: online ? { pc: id, activeRuns } : null, tasks });
  const t = (status, planAt, readAt, more = {}) => ({ repo: 'o/r', id: 10, status, planAt, readAt, ...more });
  const status = (...nodes) => mergeFleetTasks(nodes)[0];
  const run = { repo: 'o/r', task: 10 };
  assert.equal(status(node('hub', [t('blocked', 200, 210)]), node('b', [t('running', 100, 190, { claim: { pc: 'laptop' } })])).status, 'blocked', 'an old “working on it” does not hide the end');
  assert.equal(status(node('hub', [t('done', 200, 210)]), node('b', [t('review', 100, 220)])).status, 'done', 'the list counts, not who looked last');
  assert.equal(status(node('hub', [t('todo', 200, 210)]), node('b', [t('running', 100, 190)], [run])).sourceNode, 'b', 'a run shows at once');
  assert.equal(status(node('hub', [t('todo', 200, 210)]), node('b', [t('running', 100, 190)], [run], false)).status, 'todo', 'not from a computer that is gone');
  const handedIn = t('running', 100, 190, { phase: 'merging', claim: { pc: 'b' } });
  assert.equal(status(node('hub', [t('running', 100, 195, { claim: { pc: 'b' } })]), node('b', [handedIn])).phase, 'merging');
  assert.equal(status(node('hub', [t('todo', 200, 210)]), node('b', [handedIn])).status, 'todo', 'the claim is gone: it was sent back');
  assert.equal(status(node('hub', [t('todo')]), node('b', [t('running')])).status, 'running', 'computers with an older version');
});

test('an accepted or returned task changes on the board together with recent activity', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-decided-'));
  try {
    const runner = new FleetRunner({ pc: 'hub', dataDir: tmp, projects: [{ repo: 'o/r', roles: [] }] }, { baseDir: tmp });
    runner.tasksCache = [{ repo: 'o/r', id: 1, status: 'review', planAt: 1, readAt: 1 }];
    runner._writeAudit({ event: 'task_review', repo: 'o/r', task: 1, verdict: 'accept' });
    assert.equal(runner.getSnapshot().tasks[0].status, 'done');
    runner.tasksCache = [{ repo: 'o/r', id: 1, status: 'todo', planAt: 2, readAt: Date.now() + 1000 }];
    assert.equal(runner.getSnapshot().tasks[0].status, 'todo', 'a later reading has the last word');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the day a task was handed out is read from the history once, for unfinished ones without a note of it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-sent-'));
  try {
    const repo = path.join(tmp, 'repo');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@local', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z' } });
    execFileSync('git', ['init', '-q', '-b', 'dev', repo]);
    fs.writeFileSync(path.join(repo, 'plan.md'), '| 1 | a | b | 未做 | x |\n');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    const runner = new FleetRunner({ pc: 'hub', dataDir: path.join(tmp, 'data'), projects: [] }, { baseDir: tmp });
    fs.mkdirSync(runner.dataDir, { recursive: true });
    const tasks = [{ id: 1, status: 'todo', note: '' }, { id: 2, status: 'todo', note: '' }, { id: 3, status: 'done', note: '' }, { id: 4, status: 'todo', note: '派出 2026-12-31 10:00' }];
    await runner._addDispatched('o/r', repo, 'HEAD', tasks, process.env);
    assert.equal(tasks[0].dispatchedAt, '2026-12-01T10:00:00.000Z');
    assert.deepEqual(tasks.slice(1).map(t => t.dispatchedAt), [undefined, undefined, undefined]);
    const saved = JSON.parse(fs.readFileSync(path.join(runner.dataDir, 'dispatched.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved), ['o/r:1', 'o/r:2']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a real change to the task list reads the other computers again, once', async () => {
  let asked = 0;
  const server = http.createServer((req, res) => { asked += 1; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const runner = { config: { ui: { peers: [{ id: 'a', name: 'a', url: `http://127.0.0.1:${server.address().port}`, token: 't' }] } }, tasksCache: [{ repo: 'o/r', id: 1, status: 'todo' }], activeClaims: [] };
    const seen = [];
    const settle = () => new Promise(resolve => setTimeout(resolve, 300));
    rereadOnTaskChange(runner, evt => seen.push(evt), { minMs: 0 });
    await settle();
    const first = asked;
    assert.ok(first > 0);
    rereadOnTaskChange(runner, evt => seen.push(evt), { minMs: 0 });
    await settle();
    assert.equal(asked, first, 'nothing changed');
    runner.tasksCache = [{ repo: 'o/r', id: 1, status: 'running' }];
    rereadOnTaskChange(runner, evt => seen.push(evt), { minMs: 0 });
    await settle();
    assert.ok(asked > first);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
