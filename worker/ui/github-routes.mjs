import { readGithubQuota } from '../lib/github-quota.mjs';

export async function handleGithubRoutes(req, res, url, route, { loopback, github, ghState, broadcast, dataDir, sendJson, readJsonBody }) {
  const reply = (status, data) => { sendJson(res, status, data); return true; };
  if (route === '/api/github/status' && req.method === 'GET') {
    try {
      const force = url.searchParams.get('refresh') === '1';
      const st = await github.getStatus({ force });
      const logged = Boolean(st?.loggedIn);
      const uname = st?.username ?? null;
      if (ghState.loggedIn !== null && (logged !== ghState.loggedIn || uname !== ghState.username)) {
        broadcast({ type: 'auth_updated', target: 'github', loggedIn: logged, username: uname });
      }
      ghState.loggedIn = logged;
      ghState.username = uname;
      return reply(200, st);
    } catch (err) {
      return reply(200, { ghInstalled: false, loggedIn: false, method: null, username: null, error: err?.message });
    }
  }

  if (route === '/api/github/login/start' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const out = await github.startDeviceLogin({ billing: body?.billing === true });
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '无法启动 GitHub 授权' });
    }
  }

  if (route === '/api/github/quota' && req.method === 'GET') {
    try {
      return reply(200, await readGithubQuota({ dataDir, refresh: url.searchParams.get('refresh') === '1' }));
    } catch (err) {
      return reply(502, { error: err?.name === 'TimeoutError' ? '连 GitHub 超时，过一会再试' : err?.message ?? '没读到' });
    }
  }

  if (route === '/api/github/login/token' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const out = await github.loginWithToken(body?.token);
      ghState.loggedIn = true;
      ghState.username = out.username ?? null;
      broadcast({ type: 'auth_updated', target: 'github', loggedIn: true, username: ghState.username });
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? 'Token 登录失败' });
    }
  }

  if (route === '/api/github/logout' && req.method === 'POST') {
    try {
      await github.logout();
      ghState.loggedIn = false;
      ghState.username = null;
      broadcast({ type: 'auth_updated', target: 'github', loggedIn: false, username: null });
      return reply(200, { ok: true });
    } catch (err) {
      return reply(400, { error: err?.message ?? '退出失败' });
    }
  }

  if (route === '/api/github-repos' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '只能在这台电脑自己的网页上新建项目' });
    const body = await readJsonBody(req);
    try {
      return reply(200, { ok: true, repo: await github.createRepo(body?.name) });
    } catch (err) {
      return reply(400, { error: err?.message ?? '没建成' });
    }
  }

  if (route === '/api/github-repos' && req.method === 'GET') {
    try {
      const out = await github.listRepos();
      return reply(200, out);
    } catch {
      return reply(200, { available: false, repos: [] });
    }
  }
  return false;
}
