// Splitting a goal into tasks for the console. The console hands the tasks out one by one through /api/tasks/add.
import { resolveEffectiveNodeRole } from '../lib/config-store.mjs';
import { runGoalPlan, workRoles } from '../lib/goal-plan.mjs';
import { fleetView } from './advice-routes.mjs';

export async function handleGoalRoutes(req, res, url, route, { loopback, runner, port, sendJson, readJsonBody, planFn = runGoalPlan }) {
  if (route !== '/api/goal') return false;
  const reply = (status, obj) => { sendJson(res, status, obj); return true; };
  if (!loopback) return reply(403, { error: '请到主电脑上操作' });
  if (!runner?.startDiagnosis) return reply(400, { error: '现在用不了' });
  if (route === '/api/goal' && req.method === 'GET') {
    const job = runner.getDiagnosis(url.searchParams.get('id') ?? '');
    return job ? reply(200, job) : reply(404, { error: '没有找到这次拆分，再点一次' });
  }
  if (req.method !== 'POST') return reply(404, { error: '没有这个接口' });
  if (resolveEffectiveNodeRole(runner.config ?? {}) === 'worker') return reply(403, { error: '这台是干活的电脑，请到主电脑上操作' });
  try {
    const body = await readJsonBody(req);
    const goal = String(body?.goal ?? '').trim().slice(0, 2000);
    if (!goal) return reply(400, { error: '先写一句想做到什么' });
    const view = await fleetView(runner, port);
    const repo = String(body?.repo ?? '');
    const place = view.places.find(p => p.repo === repo);
    if (!place) return reply(404, { error: '没有接这个项目' });
    const roles = workRoles(view.rolesOf(repo));
    if (!roles.length) return reply(400, { error: '这个项目还没有干活的岗位，先到项目设置里加一个' });
    const open = view.tasks.filter(t => t.repo === repo && !['done', 'cancelled'].includes(t.status)).slice(0, 40);
    const job = runner.startDiagnosis({ error: `拆目标 ${repo}`, untested: true, tried: Array.isArray(body?.tried) ? body.tried.map(String).slice(0, 5) : [] }, {
      diagnose: (cli, _problem, config, opts) => planFn(cli, { goal, repo, url: place.url ?? null, branch: place.branch ?? 'dev', roles, open }, config, {
        ...opts, mirrorsDir: runner.mirrorsDir, workspacesDir: runner.workspacesDir, sshKeyPath: place.sshKeyPath ?? null,
      }),
    });
    if (job.none) return reply(409, { error: job.reason === '没有能用的 AI' ? '主电脑上没有能用的 AI，可以改成自己写任务' : 'AI 正在处理另一件事，过几分钟再点' });
    return reply(200, job);
  } catch (err) {
    return reply(400, { error: err?.message ?? '没有成功' });
  }
}
