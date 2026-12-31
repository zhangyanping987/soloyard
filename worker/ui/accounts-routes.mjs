// Account changes are local. Authenticated peers may read and refresh quotas.
export async function handleAccountRoutes(req, res, url, route, { runner, loopback, sendJson, readJsonBody }) {
  if (route !== '/api/accounts' && !route.startsWith('/api/accounts/')) return false;
  const reply = (status, data) => { sendJson(res, status, data); return true; };
  if (route === '/api/accounts' && req.method === 'GET') {
    const data = runner?.getAccountsStatus?.() ?? {
      clis: [],
      summary: { totalAccounts: 0, multiCliCount: 0, healthyCount: 0, rateLimitedCount: 0, authRequiredCount: 0 },
    };
    return reply(200, data);
  }

  if (route === '/api/accounts' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '仅允许在本机浏览器或本机 MCP 管理账号' });
    if (!runner?.upsertAccount) return reply(400, { error: '当前模式不支持多账号管理' });
    const body = await readJsonBody(req);
    try {
      // Strip quotaCommand strictly — non-shell probe commands may only come from local worker.json.
      const { quotaCommand: _ignored, ...safeInput } = body ?? {};
      const out = runner.upsertAccount(safeInput);
      let accounts = out.accounts;
      if (safeInput.env && typeof safeInput.env === 'object' && runner.saveCliEnv) {
        const envRes = await runner.saveCliEnv(safeInput.cli, safeInput.env, { accountId: safeInput.id });
        if (envRes?.accounts) accounts = envRes.accounts;
      }
      return reply(200, { ok: true, account: out.account, accounts });
    } catch (err) {
      return reply(400, { error: err?.message ?? '保存账号失败' });
    }
  }

  if (route === '/api/accounts' && req.method === 'DELETE') {
    if (!loopback) return reply(403, { error: '仅允许在本机浏览器或本机 MCP 删除账号' });
    if (!runner?.removeAccount) return reply(400, { error: '当前模式不支持多账号管理' });
    const body = await readJsonBody(req).catch(() => ({}));
    const cli = url.searchParams.get('cli') ?? body?.cli ?? '';
    const id = url.searchParams.get('id') ?? body?.id ?? '';
    const wipeHome = url.searchParams.get('wipeHome') === '1' || Boolean(body?.wipeHome);
    try {
      return reply(200, runner.removeAccount(cli, id, { wipeHome }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '删除账号失败' });
    }
  }

  if (route === '/api/accounts/switch' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '仅允许在本机浏览器或本机 MCP 切换账号' });
    if (!runner?.switchAccount) return reply(400, { error: '当前模式不支持切换账号' });
    const body = await readJsonBody(req);
    try {
      const source = String(req.headers['x-af-source'] || 'ui');
      const operator = String(body?.operator ?? body?.dispatchedBy ?? '').trim();
      const reason = String(body?.reason ?? '').trim();
      const out = runner.switchAccount(body?.cli, body?.accountId, { source });
      runner?._writeAudit?.({
        event: 'account_switch_api',
        cli: body?.cli,
        accountId: body?.accountId,
        ...(operator ? { operator } : {}),
        ...(reason ? { reason } : {}),
        source,
      });
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '切换账号失败' });
    }
  }

  if (route === '/api/accounts/failover' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '仅允许在本机浏览器或本机 MCP 修改自动切换设置' });
    if (!runner?.setAccountAutoFailover) return reply(400, { error: '当前模式不支持自动切换设置' });
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.setAccountAutoFailover(body?.cli, Boolean(body?.autoFailover)));
    } catch (err) {
      return reply(400, { error: err?.message ?? '更新自动切换设置失败' });
    }
  }

  if (route === '/api/accounts/multi' && req.method === 'POST') {
    if (!loopback) return reply(403, { error: '这个开关要在那台电脑自己的控制台里改' });
    if (!runner?.setMultiAccount) return reply(400, { error: '现在不能修改' });
    const body = await readJsonBody(req);
    return reply(200, runner.setMultiAccount(body?.enabled === true));
  }

  if (route === '/api/accounts/check' && req.method === 'POST') {
    if (!runner?.checkAccount) return reply(400, { error: '当前模式不支持检测账号额度' });
    const body = await readJsonBody(req);
    try {
      const out = await runner.checkAccount(body?.cli, body?.accountId ?? 'default', { mode: String(body?.mode ?? '') });
      return reply(200, out);
    } catch (err) {
      return reply(400, { error: err?.message ?? '检测账号失败' });
    }
  }

  if (route === '/api/accounts/refresh' && req.method === 'POST') {
    await runner?.refreshQuotas?.();
    return reply(200, { ok: true, accounts: runner?.getAccountsStatus?.() ?? null });
  }

  if (route === '/api/accounts/quota' && req.method === 'POST') {
    if (!runner?.setManualQuota) return reply(400, { error: '现在不能修改' });
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.setManualQuota(body?.cli, body?.accountId ?? 'default', body?.value));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没保存成功' });
    }
  }

  return false;
}
