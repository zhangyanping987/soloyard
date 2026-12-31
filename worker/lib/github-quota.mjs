// How much of GitHub's monthly allowance is used. GitHub counts it in dollars: every minute an automatic check runs for
// a private project costs a little and comes off the included amount; public projects are free and do not count.
// Also the hourly calls to its API. Reading either costs nothing.
import { resolveActiveGithubToken } from './github-auth.mjs';

const TTL_MS = 10 * 60_000;
// https://docs.github.com/en/billing/reference/product-usage-included
const INCLUDED_USD = { free: 12, pro: 18 };
let cache = null; // { at, token, data }

const cents = n => Math.round(n * 100) / 100;

export function parseActionsUsage(report, { plan = 'free', publicRepos = [] } = {}) {
  const open = new Set(publicRepos.map(r => r.toLowerCase()));
  const byRepo = new Map();
  let used = 0;
  let minutes = 0;
  let paid = 0;
  for (const u of report?.usageItems ?? []) {
    if (!/^actions$/i.test(u.product ?? '') || !/^minutes?$/i.test(u.unitType ?? '')) continue;
    const repo = String(u.repositoryName ?? '').split('/').pop();
    if (open.has(repo.toLowerCase())) continue;
    const cost = Number(u.grossAmount) || 0;
    used += cost;
    minutes += Number(u.quantity) || 0;
    paid += Number(u.netAmount) || 0;
    if (repo) byRepo.set(repo, (byRepo.get(repo) ?? 0) + cost);
  }
  const limit = INCLUDED_USD[plan] ?? null;
  return {
    used: cents(used), limit, remaining: limit === null ? null : Math.max(0, cents(limit - used)), minutes: Math.round(minutes), paid: cents(paid),
    byRepo: [...byRepo].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([repo, usd]) => ({ repo, usd: cents(usd) })),
  };
}

export async function readGithubQuota({ dataDir, refresh = false, now = new Date(), fetchFn = fetch, findToken = resolveActiveGithubToken } = {}) {
  const login = await findToken({ dataDir });
  if (!login?.token) return { loggedIn: false };
  if (!refresh && cache?.token === login.token && now - cache.at < TTL_MS) return cache.data;
  const get = async path => {
    const res = await fetchFn(`https://api.github.com${path}`, {
      headers: { Authorization: `Bearer ${login.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'agent-fleet' },
      signal: AbortSignal.timeout(12_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const [user, rate] = await Promise.all([get('/user'), get('/rate_limit')]);
  if (!user.body?.login) throw new Error('GitHub 没有回应，过一会再试');
  const core = rate.body?.resources?.core;
  const data = {
    loggedIn: true,
    source: login.source,
    updatedAt: now.toISOString(),
    calls: core ? { remaining: core.remaining, limit: core.limit, resetAt: new Date(core.reset * 1000).toISOString() } : null,
    actions: null,
    needPermission: false,
  };
  const owner = encodeURIComponent(user.body.login);
  const [usage, open] = await Promise.all([
    get(`/users/${owner}/settings/billing/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`),
    get('/user/repos?visibility=public&affiliation=owner&per_page=100'),
  ]);
  if (usage.status === 200) {
    data.actions = parseActionsUsage(usage.body, { plan: user.body.plan?.name, publicRepos: Array.isArray(open.body) ? open.body.map(r => r.name) : [] });
  } else if ([401, 403, 404].includes(usage.status)) data.needPermission = true;
  cache = { at: now, token: login.token, data };
  return data;
}
