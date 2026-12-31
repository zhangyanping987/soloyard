// The daily check-in is an extension (extensions/signin). This is all the main program knows about it;
// without it, nothing signs in anywhere and the console does not mention it.
import { loadExtension } from './extensions.mjs';

const service = await loadExtension('signin', 'service.mjs');
const routes = await loadExtension('signin', 'routes.mjs');

export const signinInstalled = Boolean(service && routes);

const EMPTY = { enabled: false, providers: [], summary: { total: 0, eligible: 0, done: 0, needLogin: 0, failed: 0, pending: 0 }, alerts: [] };
const missing = () => { throw new Error('这台电脑没装“每日签到”扩展'); };
const none = {
  createSigninService: () => ({ getStatus: () => EMPTY, getSummary: () => null, start() {}, stop() {}, run: missing, startLogin: missing, cancelLogin: missing, markManual: missing }),
  applySigninUpdate: missing,
  sanitizeSigninConfig: () => ({ enabled: false }),
  pruneSigninState: () => ({ removed: 0, kept: 0 }),
};

export const { createSigninService, applySigninUpdate, sanitizeSigninConfig, pruneSigninState } = signinInstalled ? service : none;

export async function handleSigninRoutes(req, res, url, route, ctx) {
  if (!route.startsWith('/api/signin/')) return false;
  if (routes) return routes.handleSigninRoutes(req, res, url, route, ctx);
  if (route === '/api/signin/status' && req.method === 'GET') { ctx.sendJson(res, 200, { installed: false, ...EMPTY }); return true; }
  return false;
}
