import { finishCliLogin, submitCliLoginInput } from '../lib/cli-auth.mjs';

export async function handleToolRoutes(req, res, url, route, { runner, sendJson, readJsonBody, loopback = false }) {
  const reply = (status, data) => { sendJson(res, status, data); return true; };
  if (route === '/api/config/adapter/webhook' && req.method === 'POST') {
    if (!runner?.saveWebhookAdapter) return reply(400, { error: '当前模式不支持接入 Bot' });
    const body = await readJsonBody(req);
    try {
      return reply(200, { ok: true, ...await runner.saveWebhookAdapter(body) });
    } catch (err) {
      return reply(400, { error: err?.message ?? '保存 Bot 失败' });
    }
  }

  if (route === '/api/config/adapter/info' && req.method === 'POST') {
    if (!runner?.refreshCliInfo) return reply(400, { error: '当前模式不支持读取模型' });
    const body = await readJsonBody(req);
    return reply(200, { ok: true, doctor: await runner.refreshCliInfo({ cli: String(body?.name ?? '').trim() || null, force: true }) });
  }

  if (route === '/api/config/adapter' && req.method === 'POST') {
    if (!runner?.saveCustomAdapter) return reply(400, { error: '当前模式不支持添加自定义 CLI' });
    const body = await readJsonBody(req);
    try {
      const out = await runner.saveCustomAdapter(body);
      return reply(200, { ok: true, ...out });
    } catch (err) {
      return reply(400, { error: err?.message ?? '保存自定义 CLI 失败' });
    }
  }

  if (route === '/api/config/adapter' && req.method === 'DELETE') {
    if (!runner?.removeCustomAdapter) return reply(400, { error: '当前模式不支持删除自定义 CLI' });
    let name = url.searchParams.get('name') ?? '';
    if (!name) {
      const body = await readJsonBody(req);
      name = body?.name ?? '';
    }
    try {
      const out = await runner.removeCustomAdapter(name);
      return reply(200, { ok: true, ...out });
    } catch (err) {
      return reply(400, { error: err?.message ?? '删除自定义 CLI 失败' });
    }
  }

  if (route === '/api/config/adapter/login/start' && req.method === 'POST') {
    if (!runner?.startCliLogin) return reply(400, { error: '当前模式不支持 CLI 网页登录' });
    const body = await readJsonBody(req);
    try {
      return reply(200, await runner.startCliLogin(body?.name, { accountId: body?.accountId ?? null }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '无法启动 CLI 登录' });
    }
  }

  if (route === '/api/config/adapter/login/status' && req.method === 'GET') {
    if (!runner?.getCliLoginStatus) return reply(200, { state: 'idle' });
    return reply(200, runner.getCliLoginStatus());
  }

  if (route === '/api/config/adapter/login/callback' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      return reply(200, await finishCliLogin(body?.url));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没交过去' });
    }
  }

  if (route === '/api/config/adapter/login/input' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      return reply(200, submitCliLoginInput(body?.input ?? body?.code ?? body?.url));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没交过去' });
    }
  }

  if (route === '/api/config/adapter/login/cancel' && req.method === 'POST') {
    if (!runner?.cancelCliLogin) return reply(200, { ok: true, state: 'idle' });
    return reply(200, runner.cancelCliLogin());
  }

  if (route === '/api/config/adapter/env' && req.method === 'POST') {
    if (!runner?.saveCliEnv) return reply(400, { error: '当前模式不支持配置 API Key' });
    const body = await readJsonBody(req);
    try {
      const out = await runner.saveCliEnv(body?.name, body?.env, { accountId: body?.accountId ?? null });
      return reply(200, { ok: true, ...out });
    } catch (err) {
      return reply(400, { error: err?.message ?? '保存 API Key 失败' });
    }
  }

  if (route === '/api/environment' && req.method === 'GET') {
    if (!runner?.getEnvironmentStatus) return reply(400, { error: '现在看不了' });
    return reply(200, runner.getEnvironmentStatus());
  }

  if (route === '/api/plugins' && req.method === 'GET') {
    if (!runner?.getPlugins) return reply(400, { error: '现在看不了' });
    return reply(200, runner.getPlugins());
  }

  if (route === '/api/plugins/options' && req.method === 'POST') {
    if (!runner?.setPluginOptions) return reply(400, { error: '现在不能改' });
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.setPluginOptions({ autoSelfCheck: body?.autoSelfCheck }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没成功' });
    }
  }

  if (route === '/api/plugins/apply' && req.method === 'POST') {
    if (!runner?.applyPlugin) return reply(400, { error: '现在不能改' });
    const body = await readJsonBody(req);
    const flag = k => (typeof body?.[k] === 'boolean' ? body[k] : undefined);
    try {
      return reply(200, await runner.applyPlugin({
        id: String(body?.id ?? ''), seen: String(body?.seen ?? ''), off: flag('off'), quota: flag('quota'), signin: flag('signin'), install: body?.install === true,
      }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没成功' });
    }
  }

  if (route === '/api/plugins/import' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '为了安全，导入插件只能在这台电脑自己的浏览器里操作' });
    if (!runner?.importPlugin) return reply(400, { error: '现在不能导入' });
    const body = await readJsonBody(req);
    try {
      return reply(200, await runner.importPlugin({ json: body?.json, url: body?.url }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '导入失败' });
    }
  }

  if (route === '/api/plugins/remove' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '为了安全，卸载插件只能在这台电脑自己的浏览器里操作' });
    if (!runner?.removePlugin) return reply(400, { error: '现在不能卸载' });
    const body = await readJsonBody(req);
    try {
      return reply(200, await runner.removePlugin({ id: String(body?.id ?? '') }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '卸载失败' });
    }
  }

  // Installs only what this version of the program names, so the main computer may ask for it like for an update.
  if ((route === '/api/extensions/install' || route === '/api/extensions/remove') && req.method === 'POST') {
    if (!runner?.setExtension) return reply(400, { error: '现在不能改' });
    const body = await readJsonBody(req);
    try {
      return reply(200, await runner.setExtension({
        id: String(body?.id ?? ''), seen: String(body?.seen ?? ''), install: route === '/api/extensions/install',
      }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没成功' });
    }
  }

  if (route === '/api/environment/install' && req.method === 'POST') {
    if (!runner?.startEnvInstall) return reply(400, { error: '现在不能安装' });
    const body = await readJsonBody(req).catch(() => ({}));
    const ids = Array.isArray(body?.ids) ? body.ids.map(String).filter(Boolean) : null;
    return reply(200, runner.startEnvInstall({ ids, source: String(req.headers['x-af-source'] || 'ui') }));
  }

  if (route === '/api/environment/install-cli' && req.method === 'POST') {
    if (!runner?.startCliInstall) return reply(400, { error: '现在不能安装' });
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.startCliInstall(String(body?.id ?? ''), { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没开始安装' });
    }
  }

  if (route === '/api/environment/self-check' && req.method === 'POST') {
    if (!runner?.startSelfCheck) return reply(400, { error: '现在不能自查' });
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.startSelfCheck({
        names: Array.isArray(body?.names) ? body.names.map(String) : null,
        onlyNew: body?.onlyNew === true,
        source: String(req.headers['x-af-source'] || 'ui'),
      }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没开始' });
    }
  }

  if (route === '/api/config/adapter/smoke' && req.method === 'POST') {
    if (!runner?.smokeTestCli) return reply(400, { error: '当前模式不支持 CLI 可用性测试' });
    const body = await readJsonBody(req);
    try {
      const out = await runner.smokeTestCli(body?.name, { accountId: body?.accountId ?? null });
      const result = out?.result ?? out;
      const doctor = out?.doctor ?? runner.doctor ?? null;
      return reply(200, { ok: true, result, doctor, accounts: out?.accounts ?? null });
    } catch (err) {
      return reply(400, { error: err?.message ?? 'CLI 测试失败' });
    }
  }

  if (route === '/api/config/adapter/toggle' && req.method === 'POST') {
    if (!runner?.setCliDisabled) return reply(400, { error: '当前模式不支持停用/启用 CLI' });
    const body = await readJsonBody(req);
    try {
      const out = await runner.setCliDisabled(body?.name, Boolean(body?.disabled), {
        operator: body?.operator ?? body?.dispatchedBy ?? '',
        reason: body?.reason ?? '',
        source: String(req.headers['x-af-source'] || 'ui'),
      });
      return reply(200, { ok: true, ...out });
    } catch (err) {
      return reply(400, { error: err?.message ?? '切换 CLI 状态失败' });
    }
  }
  return false;
}
