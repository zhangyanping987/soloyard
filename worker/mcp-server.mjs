// Zero-dependency stdio MCP (Model Context Protocol) server for Soloyard.
// Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout so any external MCP client
// (Codex, Gemini, Copilot, Antigravity, Cursor, etc.) can handle
// executive orchestration, identity/role division, monitoring, diagnostics, and ops.
// IMPORTANT: Never write non-JSON-RPC output to stdout.
import fs from 'node:fs';
import readline from 'node:readline';
import { REVIEW_MODES } from './lib/ai-review.mjs';
import { signinInstalled } from './lib/signin.mjs';
import { dispatchPlanTask, dispatchPlanTasksBatch } from './lib/tasks-cli.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.2.0';
  } catch {
    return '0.2.0';
  }
})();

export const MCP_TOOLS = [
  {
    name: 'fleet_overview',
    description: 'Get cluster overview across all paired nodes (or local node status, CLI summary, counts, conflicts, and alerts).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fleet_tasks',
    description: 'List tasks across the whole fleet (default) or from one node, optionally filtered by repo or status.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node id ("ALL" by default, "local", or a paired peer id).' },
        repo: { type: 'string', description: 'Filter by repo slug (owner/repo).' },
        status: { type: 'string', enum: ['todo', 'running', 'review', 'blocked', 'done'], description: 'Filter by task status.' },
      },
    },
  },
  {
    name: 'fleet_doctor',
    description: 'Inspect installed CLIs, login state, lastSmoke badges (可写代码/仅对话/额度受限/未登录), hardware, and alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        refresh: { type: 'boolean', description: 'Force re-scan of local CLIs and hardware.' },
      },
    },
  },
  {
    name: 'fleet_smoke_cli',
    description: 'Run an L3 arithmetic + temp-file-write smoke test on a single enabled CLI (disabled CLIs are rejected). Never invoke concurrently for doubao.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Enabled CLI adapter name (e.g. codex, doubao, workbuddy, copilot, grok, cursor (old Grok Build command), qwen, kimi, agy).' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_resync',
    description: 'Trigger an immediate Git sync and task dispatch evaluation.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_pause_resume',
    description: 'Pause or resume claiming new tasks on a node.',
    inputSchema: {
      type: 'object',
      required: ['paused'],
      properties: {
        paused: { type: 'boolean', description: 'true to pause, false to resume.' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        operator: { type: 'string', description: 'Optional caller identity (e.g. "gm") for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
      },
    },
  },
  {
    name: 'fleet_release_claim',
    description: 'Release a stuck refs/claims/<task> lease for a repository task.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'task'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        task: { type: 'integer', description: 'Numeric task ID.' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        operator: { type: 'string', description: 'Optional caller identity for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
      },
    },
  },
  {
    name: 'fleet_task_logs',
    description: 'Fetch Proof-of-Work envelope.json and execution log tail for a runId.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string', description: 'Run ID (e.g. 20261226141333-112602).' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_upsert_project',
    description: 'Add or update a watched project (its repository is on GitHub or kept on one of the computers in use) and its full role-to-CLI mappings. Pass roles: [] to enable observe-only / pure board HQ mode (no tasks claimed on this node).',
    inputSchema: {
      type: 'object',
      required: ['repo'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        displayName: { type: 'string', description: 'Optional friendly display name (e.g. short Chinese name).' },
        branch: { type: 'string', description: 'Target branch (default: dev).' },
        prepare: { type: 'boolean', description: 'Also commit what the project still lacks to its working branch: the branch itself, plan.md, and the merge rules. Ask the user first.' },
        mergeBy: { type: 'string', enum: ['computer', 'github'], description: 'With prepare: who tests and merges finished work. computer = this main computer (free, has to stay on; default for a new project), github = GitHub Actions (uses the monthly minutes of private repositories).' },
        roles: {
          type: 'array',
          description: 'Role-to-CLI assignments on this node. Empty array [] enables observe-only / board HQ mode.',
          items: {
            type: 'object',
            required: ['id', 'cli'],
            properties: {
              id: { type: 'string' },
              cli: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string', description: 'How hard the model should think: low, medium, high, xhigh or max.' },
              onlyNamed: { type: 'boolean' },
              aliases: { type: 'array', items: { type: 'string' } },
              fallbackClis: { type: 'array', items: { type: 'string' } },
              needs: { type: 'array', items: { type: 'string' } },
              slots: { type: 'object' },
              heavy: { type: 'boolean' },
              does: { type: 'string' },
              doesNot: { type: 'string' },
              allowedScope: { type: 'string' },
              promptExtra: { type: 'string' },
              testCommand: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_task_add',
    description: 'Append a new structured task row to plan.md on the target branch (serialized per repo with rebase retry) and trigger resync. Prefer fleet_task_add_batch when dispatching 2+ tasks at once to save quota and round-trips.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'title'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        title: { type: 'string', description: 'Short task title.' },
        branch: { type: 'string', description: 'Optional target branch. Omit to use the project\'s configured branch.' },
        assignee: { type: 'string', description: 'Optional role ID (e.g. dev-1).' },
        note: { type: 'string', description: 'Detailed task instructions.' },
        dependsOn: { type: 'array', items: { type: 'integer' }, description: 'Optional prerequisite task IDs.' },
        reviewMode: { type: 'string', enum: REVIEW_MODES, description: 'Omit to use project or worker defaults. auto: lead then escalate if needed. manager: GM directly. manual: human acceptance. step: require acceptance before dependents. concentrated: wait for batch review. batch: create a separate final review task with assignee and dependsOn, after all listed tasks pass.' },
        model: { type: 'string', description: 'Optional one-off model override for this task (overrides role/project/CLI defaults).' },
        modelCli: { type: 'string', description: 'Optional CLI adapter name that the model override applies to.' },
        effort: { type: 'string', description: 'Optional thinking effort for this task: low, medium, high, xhigh or max. See the models of each tool in fleet_doctor.' },
        workPaths: { type: 'array', items: { type: 'string' }, description: 'Optional repo-relative files/directories this task edits; disjoint scopes allow safe parallelism.' },
        dependsAccepted: { type: 'boolean', description: 'If true, the prerequisites must be accepted (fleet_task_review), not just finished.' },
        parallelGroup: { type: 'string', description: 'Optional parallel group label (e.g. "A", "B", "C").' },
        needs: { type: 'array', items: { type: 'string' }, description: 'Optional required capabilities (e.g. ["gpu", "comfyui"]).' },
        slots: { type: 'array', items: { type: 'string' }, description: 'Optional mutex/resource slots (e.g. ["heavy"]).' },
        targetNode: { type: 'string', description: 'Optional node id pin (e.g. "worker-gpu").' },
        dispatchedBy: { type: 'string', description: 'Cooperative caller identity: "gm" or "lead:<owner/repo>" (checks single-repo scope when prefixed with lead:).' },
        idempotencyKey: { type: 'string', description: 'Optional deduplication key; retrying with the same key returns the original task without creating a duplicate.' },
        dryRun: { type: 'boolean', description: 'If true, preview the row without pushing.' },
      },
    },
  },
  {
    name: 'fleet_task_add_batch',
    description: 'Append 1-50 structured tasks to plan.md in ONE Git commit and ONE MCP round-trip (supports afterIndices to chain dependencies inside the same batch). Preferred over calling fleet_task_add repeatedly.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'tasks'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        branch: { type: 'string', description: 'Optional target branch. Omit to use the project\'s configured branch.' },
        dispatchedBy: { type: 'string', description: 'Cooperative caller identity: "gm" or "lead:<owner/repo>".' },
        dryRun: { type: 'boolean', description: 'If true, preview without pushing.' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string', description: 'Short task title.' },
              assignee: { type: 'string' },
              note: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'integer' } },
              afterIndices: { type: 'array', items: { type: 'integer' }, description: '0-based indices of earlier tasks in this same batch to wait for.' },
              reviewMode: { type: 'string', enum: REVIEW_MODES },
              model: { type: 'string' },
              modelCli: { type: 'string' },
              effort: { type: 'string' },
              workPaths: { type: 'array', items: { type: 'string' } },
              dependsAccepted: { type: 'boolean' },
              parallelGroup: { type: 'string' },
              needs: { type: 'array', items: { type: 'string' } },
              slots: { type: 'array', items: { type: 'string' } },
              targetNode: { type: 'string' },
              idempotencyKey: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'fleet_task_review',
    description: 'Accept a finished task (verdict=accept) or send a finished/blocked task back to todo with a reason (verdict=redo). Prefer fleet_task_review_batch when reviewing 2+ tasks at once to save quota and round-trips.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'task', 'verdict', 'reviewer'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        task: { type: 'integer', description: 'Numeric task ID.' },
        verdict: { type: 'string', enum: ['accept', 'redo', 'answer', 'escalate', 'user'], description: 'accept or redo; answer replies to the question a blocked task carries (put the answer in note) and lets the worker go on; a project lead that cannot decide uses escalate (to the general manager), and what only the user can decide uses user.' },
        note: { type: 'string', description: 'What was checked, or (required for redo) what must change.' },
        selected: { type: 'array', items: { type: 'string' }, description: 'Pictures or files chosen from the delivered artifacts.' },
        reviewer: { type: 'string', description: 'Who reviewed it: "gm" or "lead:<owner/repo>".' },
        branch: { type: 'string', description: "Optional branch. Omit to use the project's configured branch." },
      },
    },
  },
  {
    name: 'fleet_task_review_batch',
    description: 'Batch accept, send back, answer, escalate, or mark user-review for 1-50 tasks in ONE Git commit and ONE MCP round-trip. Preferred over calling fleet_task_review repeatedly.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'reviews', 'reviewer'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        reviewer: { type: 'string', description: 'Who reviewed them: "gm" or "lead:<owner/repo>".' },
        branch: { type: 'string', description: 'Optional branch. Omit to use the project\'s configured branch.' },
        reviews: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            required: ['task', 'verdict'],
            properties: {
              task: { type: 'integer', description: 'Numeric task ID.' },
              verdict: { type: 'string', enum: ['accept', 'redo', 'answer', 'escalate', 'user'] },
              note: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  {
    name: 'fleet_task_edit',
    description: 'Change a task nobody is working on: drop (it will not be done), restore (bring a dropped task back to todo), reassign (hand a todo or blocked task to another role) or unwait (stop it waiting for one task, e.g. a dropped one). Project leads only their own repository; ask the user before dropping their task.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'task', 'action', 'by'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        task: { type: 'integer', description: 'Numeric task ID.' },
        action: { type: 'string', enum: ['drop', 'restore', 'reassign', 'unwait'] },
        by: { type: 'string', description: 'Who does it: "gm" or "lead:<owner/repo>".' },
        note: { type: 'string', description: 'For drop: why.' },
        assignee: { type: 'string', description: 'For reassign: the role id to hand it to.' },
        targetPc: { type: 'string', description: 'For reassign: the computer, when the task is pinned to one.' },
        waitFor: { type: 'integer', description: 'For unwait: the task number to stop waiting for.' },
        branch: { type: 'string', description: "Optional branch. Omit to use the project's configured branch." },
      },
    },
  },
  {
    name: 'fleet_intervene',
    description: 'Take over or retry a specific task with a chosen enabled CLI, role, model, and high-priority intervention instruction. forceRelease=true requires reason.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'task'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        task: { type: 'integer', description: 'Numeric task ID.' },
        roleId: { type: 'string', description: 'Optional role ID override.' },
        cli: { type: 'string', description: 'Optional enabled CLI adapter override (disabled CLIs are rejected).' },
        model: { type: 'string', description: 'Optional model override.' },
        effort: { type: 'string', description: 'Optional thinking effort: low, medium, high, xhigh or max.' },
        instruction: { type: 'string', description: 'High-priority intervention / retry / review guidance injected into the worker prompt.' },
        forceRelease: { type: 'boolean', description: 'If true, release any existing claim lease before dispatching (requires reason).' },
        operator: { type: 'string', description: 'Caller identity (e.g. "gm" or "lead:<owner/repo>") recorded in audit.log.' },
        reason: { type: 'string', description: 'Reason for intervention (REQUIRED when forceRelease is true).' },
        dryRun: { type: 'boolean', description: 'If true, preview without executing.' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_sync_projects',
    description: 'Sync one or all projects from this Hub node to paired worker peers (preserving each worker peer\'s existing execution roles).',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional repository slug (owner/repo) to sync. Omit to sync all Hub projects.' },
        peerId: { type: 'string', description: 'Optional target peer id. Omit to sync to all paired worker peers.' },
      },
    },
  },
  {
    name: 'fleet_accounts',
    description: 'Inspect multi-account pool, quotas, credits, and rate-limit status, trigger read-only quota check, or switch active account locally (deleting accounts and entering raw secrets stay human-only in Web UI).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'check', 'switch'], description: 'Operation (default: list).' },
        cli: { type: 'string', description: 'CLI name (required for check/switch).' },
        accountId: { type: 'string', description: 'Target account id (default: "default" for check, required for switch).' },
        operator: { type: 'string', description: 'Optional caller identity for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_signin_status',
    description: 'Inspect per-node daily automatic sign-in status, credits summary, CLI auth reuse tags, and alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
      },
    },
  },
  {
    name: 'fleet_roles',
    description: 'Manage identity division across the fleet: list/upsert/delete custom role presets, assign full role definitions to a project (rejects disabled CLIs), or update nodeRole (standalone/hub/worker).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list_presets', 'upsert_preset', 'assign_project_roles', 'set_node_role'] },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        repo: { type: 'string', description: 'Target repo for assign_project_roles.' },
        roles: { type: 'array', description: 'Full role definitions array for assign_project_roles.', items: { type: 'object' } },
        preset: { type: 'object', description: 'Preset payload for upsert_preset (key, label, id, aliases, needs, slots, heavy, does, doesNot, allowedScope, promptExtra, delete).' },
        nodeRole: { type: 'string', enum: ['auto', 'standalone', 'hub', 'worker'], description: 'Target nodeRole for set_node_role.' },
        operator: { type: 'string', description: 'Optional caller identity for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
      },
    },
  },
  {
    name: 'fleet_cli_toggle',
    description: 'Enable or disable a CLI adapter on the local or a paired node (audited).',
    inputSchema: {
      type: 'object',
      required: ['name', 'disabled'],
      properties: {
        name: { type: 'string', description: 'CLI adapter name.' },
        disabled: { type: 'boolean', description: 'true to disable (full-path block + hide from UI), false to enable.' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        operator: { type: 'string', description: 'Optional caller identity for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
      },
    },
  },
  {
    name: 'fleet_remove_project',
    description: 'Remove a watched repository from the local or a paired node (audited).',
    inputSchema: {
      type: 'object',
      required: ['repo'],
      properties: {
        repo: { type: 'string', description: 'Repository slug (owner/repo).' },
        node: { type: 'string', description: 'Node id ("local" or paired peer id).' },
        operator: { type: 'string', description: 'Optional caller identity for audit logs.' },
        reason: { type: 'string', description: 'Optional reason for audit logs.' },
      },
    },
  },
  {
    name: 'fleet_signin_run',
    description: 'Trigger local daily automatic check-in and safe read-only credit sync (WorkBuddy desktop main-account protection remains enforced).',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', description: 'Optional specific provider id.' },
        force: { type: 'boolean', description: 'Re-run even if already checked in today.' },
      },
    },
  },
  {
    name: 'fleet_memory',
    description: 'What a project has settled on, shared with every new task of that project. action=list reads it; add writes a confirmed line; confirm / edit / archive / restore change one by id; enable / disable switch the feature for the project. Lines are short conclusions with a source: never conversations, credentials or logs. Only add or confirm what the user or the project lead decided.',
    inputSchema: {
      type: 'object',
      required: ['action', 'repo'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'confirm', 'edit', 'archive', 'restore', 'enable', 'disable'] },
        repo: { type: 'string', description: 'owner/repo' },
        id: { type: 'string', description: 'Record id for confirm, edit, archive and restore.' },
        text: { type: 'string', description: 'The conclusion, up to 200 characters.' },
        scope: { type: 'string', description: 'Which kind of task it is about; empty means all.' },
        source: { type: 'string', description: 'Where it was decided: a task number, a commit, or the user and the date.' },
        by: { type: 'string', description: 'Who confirms it, e.g. "gm" or "lead:<owner/repo>".' },
      },
    },
  },
  {
    name: 'fleet_ops',
    description: 'Cluster maintenance & observability operations: how each AI does (stats: tasks, passed at first review, sent back, time, real cost), list problems users reported from the web page with the AI diagnosis and proposed patch (feedback), answer one (feedback_reply), read audit logs, run cache/log GC (prefer dryRun first), sync Hub GitHub login to paired peers, or read sanitized config.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['stats', 'audit', 'gc', 'sync_github', 'config', 'feedback', 'feedback_reply'] },
        days: { type: 'integer', description: 'stats: only the last N days (default: all).' },
        by: { type: 'string', enum: ['cli', 'role', 'repo', 'pc', 'model'], description: 'stats: what to group by (default cli).' },
        repo: { type: 'string', description: 'stats: only this project.' },
        feedbackId: { type: 'string', description: 'With action feedback: also return its proposed patch. Required for feedback_reply.' },
        note: { type: 'string', description: 'feedback_reply: what was done, in plain words for the user. Marks the problem solved.' },
        limit: { type: 'integer', description: 'Max audit entries (default 100).' },
        node: { type: 'string', description: 'Target node id for audit (default "local"; paired peers return sanitized summary).' },
        dryRun: { type: 'boolean', description: 'Dry-run mode for gc.' },
        maxAgeDays: { type: 'integer', description: 'Retention days for gc.' },
        maxRuns: { type: 'integer', description: 'Max runtime runs kept for gc.' },
        peerId: { type: 'string', description: 'Target peer id or "ALL" for sync_github.' },
      },
    },
  },
];

function toolResult(data, isError = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: 'text', text }], isError };
}

export function createMcpHandler({
  baseUrl = process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310',
  token = process.env.AGENT_FLEET_TOKEN || '',
  dispatchTask = dispatchPlanTask,
  dispatchTasksBatch = dispatchPlanTasksBatch,
} = {}) {
  const root = String(baseUrl).replace(/\/+$/, '');

  async function apiCall(nodeId, route, { method = 'GET', body = null, timeoutMs = 15_000 } = {}) {
    const cleanNode = String(nodeId ?? '').trim();
    const prefix = cleanNode && cleanNode !== 'local' && cleanNode !== 'ALL'
      ? `/api/node/${encodeURIComponent(cleanNode)}`
      : '';
    const headers = { 'X-AF-Source': 'mcp' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${root}${prefix}${route}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) {
      throw new Error(json?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return json;
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case 'fleet_overview': {
        const cfg = await apiCall('local', '/api/config').catch(() => null);
        if ((cfg?.peers?.length ?? 0) > 0) {
          return await apiCall('local', '/api/fleet/overview');
        }
        const [status, doctor] = await Promise.all([
          apiCall('local', '/api/status'),
          apiCall('local', '/api/doctor').catch(() => null),
        ]);
        const clis = (doctor?.clis ?? [])
          .filter(c => c.installed)
          .map(c => ({
            name: c.name,
            displayName: c.displayName,
            protocol: c.protocol ?? 'cli',
            disabled: Boolean(c.disabled),
            status: c.status,
            lastSmoke: c.lastSmoke ? { kind: c.lastSmoke.kind, label: c.lastSmoke.label, durationMs: c.lastSmoke.durationMs } : null,
          }));
        return { mode: 'single-node', status, clis };
      }
      case 'fleet_tasks': {
        const node = args.node ?? 'ALL';
        let tasks;
        if (node === 'ALL') {
          const ov = await apiCall('local', '/api/fleet/overview');
          tasks = ov.tasks ?? [];
        } else {
          const res = await apiCall(node, '/api/tasks');
          tasks = res.tasks ?? [];
        }
        if (args.repo) tasks = tasks.filter(t => t.repo === args.repo);
        if (args.status) tasks = tasks.filter(t => t.status === args.status);
        return { count: tasks.length, tasks };
      }
      case 'fleet_doctor': {
        const q = args.refresh ? '?refresh=1' : '';
        return await apiCall(args.node, `/api/doctor${q}`);
      }
      case 'fleet_smoke_cli': {
        if (!args.name) throw new Error('Missing required argument: name');
        return await apiCall(args.node, '/api/config/adapter/smoke', {
          method: 'POST',
          body: { name: args.name },
          timeoutMs: 110_000,
        });
      }
      case 'fleet_resync':
        return await apiCall(args.node, '/api/control/resync', { method: 'POST', timeoutMs: 45_000 });
      case 'fleet_pause_resume':
        return await apiCall(args.node, args.paused ? '/api/control/pause' : '/api/control/resume', {
          method: 'POST',
          body: {
            ...(args.operator ? { operator: String(args.operator) } : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
          },
        });
      case 'fleet_release_claim':
        return await apiCall(args.node, '/api/control/release-claim', {
          method: 'POST',
          body: {
            repo: args.repo,
            task: Number(args.task),
            ...(args.operator ? { operator: String(args.operator) } : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
          },
        });
      case 'fleet_task_logs':
        if (!args.runId) throw new Error('Missing required argument: runId');
        return await apiCall(args.node, `/api/logs/${encodeURIComponent(args.runId)}`);
      case 'fleet_upsert_project':
        // This computer prepares the project, whichever one is going to work on it.
        if (args.prepare === true) {
          await apiCall(undefined, '/api/config/project/prepare', { method: 'POST', body: { repo: args.repo, branch: args.branch ?? 'dev', taskSource: args.taskSource ?? 'markdown-plan', ...(args.mergeBy ? { mergeBy: args.mergeBy } : {}) }, timeoutMs: 90_000 });
        }
        return await apiCall(args.node, '/api/config/project', {
          method: 'POST',
          body: {
            repo: args.repo,
            ...(args.displayName !== undefined ? { displayName: args.displayName } : {}),
            branch: args.branch ?? 'dev',
            taskSource: args.taskSource ?? 'markdown-plan',
            roles: Array.isArray(args.roles) ? args.roles : [],
          },
          timeoutMs: 90_000,
        });
      case 'fleet_task_add': {
        const payload = {
          repo: args.repo,
          ...(args.branch ? { branch: String(args.branch) } : {}),
          title: args.title,
          assignee: args.assignee ?? '',
          note: args.note ?? '',
          dependsOn: args.dependsOn ?? [],
          ...(args.reviewMode != null ? { reviewMode: args.reviewMode } : {}),
          ...(args.model ? { model: String(args.model) } : {}),
          ...(args.effort ? { effort: String(args.effort) } : {}),
          ...(args.modelCli ? { modelCli: String(args.modelCli) } : {}),
          ...(Array.isArray(args.workPaths) && args.workPaths.length ? { workPaths: args.workPaths } : {}),
          dependsAccepted: args.dependsAccepted === true,
          parallelGroup: args.parallelGroup ?? '',
          needs: args.needs ?? [],
          slots: args.slots ?? [],
          targetNode: args.targetNode ?? '',
          dispatchedBy: args.dispatchedBy ?? '',
          ...(args.idempotencyKey ? { idempotencyKey: String(args.idempotencyKey) } : {}),
          dryRun: Boolean(args.dryRun),
        };
        if (dispatchTask === dispatchPlanTask) {
          return await apiCall('local', '/api/tasks/add', {
            method: 'POST',
            body: payload,
            timeoutMs: 45_000,
          });
        }
        const out = await dispatchTask(payload);
        if (!args.dryRun) {
          await apiCall('local', '/api/control/resync', { method: 'POST', timeoutMs: 30_000 }).catch(() => {});
        }
        return out;
      }
      case 'fleet_task_add_batch': {
        if (!args.repo || !Array.isArray(args.tasks) || args.tasks.length === 0) {
          throw new Error('Missing required arguments: repo, tasks');
        }
        const payload = {
          repo: String(args.repo),
          ...(args.branch ? { branch: String(args.branch) } : {}),
          ...(args.dispatchedBy ? { dispatchedBy: String(args.dispatchedBy) } : {}),
          dryRun: Boolean(args.dryRun),
          tasks: args.tasks,
        };
        if (dispatchTasksBatch === dispatchPlanTasksBatch) {
          return await apiCall('local', '/api/tasks/add-batch', {
            method: 'POST',
            body: payload,
            timeoutMs: 60_000,
          });
        }
        const out = await dispatchTasksBatch(payload);
        if (!args.dryRun) {
          await apiCall('local', '/api/control/resync', { method: 'POST', timeoutMs: 30_000 }).catch(() => {});
        }
        return out;
      }
      case 'fleet_task_review':
        return await apiCall('local', '/api/tasks/review', {
          method: 'POST',
          body: { repo: args.repo, task: args.task, verdict: args.verdict, note: args.note ?? '', selected: args.selected ?? [], reviewer: args.reviewer, ...(args.branch ? { branch: args.branch } : {}) },
          timeoutMs: 45_000,
        });
      case 'fleet_task_review_batch':
        if (!args.repo || !Array.isArray(args.reviews) || args.reviews.length === 0 || !args.reviewer) {
          throw new Error('Missing required arguments: repo, reviews, reviewer');
        }
        return await apiCall('local', '/api/tasks/review-batch', {
          method: 'POST',
          body: {
            repo: String(args.repo),
            reviewer: String(args.reviewer),
            reviews: args.reviews,
            ...(args.branch ? { branch: String(args.branch) } : {}),
          },
          timeoutMs: 60_000,
        });
      case 'fleet_task_edit':
        return await apiCall('local', '/api/tasks/edit', {
          method: 'POST',
          body: { repo: args.repo, task: args.task, action: args.action, by: args.by, note: args.note ?? '', assignee: args.assignee ?? '', targetPc: args.targetPc ?? '', ...(args.waitFor ? { waitFor: args.waitFor } : {}), ...(args.branch ? { branch: args.branch } : {}) },
          timeoutMs: 45_000,
        });
      case 'fleet_intervene':
        return await apiCall(args.node, '/api/control/intervene', {
          method: 'POST',
          body: {
            repo: args.repo,
            task: Number(args.task),
            roleId: args.roleId ?? '',
            cli: args.cli ?? '',
            model: args.model ?? '',
            effort: args.effort ?? '',
            instruction: args.instruction ?? '',
            forceRelease: Boolean(args.forceRelease),
            ...(args.operator ? { operator: String(args.operator) } : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
            dryRun: Boolean(args.dryRun),
          },
          timeoutMs: 45_000,
        });
      case 'fleet_sync_projects':
        return await apiCall('local', '/api/peers/sync-projects', {
          method: 'POST',
          body: {
            ...(args.repo ? { repo: String(args.repo) } : {}),
            ...(args.peerId ? { peerId: String(args.peerId) } : {}),
          },
          timeoutMs: 45_000,
        });
      case 'fleet_accounts': {
        const act = String(args.action ?? 'list').trim().toLowerCase();
        if (act === 'check') {
          if (!args.cli) throw new Error('Missing required argument: cli');
          return await apiCall(args.node, '/api/accounts/check', {
            method: 'POST',
            body: { cli: String(args.cli), accountId: String(args.accountId ?? 'default') },
            timeoutMs: 100_000,
          });
        }
        if (act === 'switch') {
          if (!args.cli || !args.accountId) throw new Error('Missing required arguments: cli, accountId');
          return await apiCall('local', '/api/accounts/switch', {
            method: 'POST',
            body: {
              cli: String(args.cli),
              accountId: String(args.accountId),
              ...(args.operator ? { operator: String(args.operator) } : {}),
              ...(args.reason ? { reason: String(args.reason) } : {}),
            },
          });
        }
        return await apiCall(args.node, '/api/accounts');
      }
      case 'fleet_signin_status':
        return await apiCall(args.node, '/api/signin/status');
      case 'fleet_roles': {
        const act = String(args.action ?? 'list_presets').trim().toLowerCase();
        if (act === 'list_presets') {
          return await apiCall(args.node, '/api/roles');
        }
        if (act === 'upsert_preset') {
          if (!args.preset || typeof args.preset !== 'object') throw new Error('Missing required argument: preset');
          return await apiCall('local', '/api/roles/presets', {
            method: 'POST',
            body: {
              ...args.preset,
              ...(args.operator ? { operator: String(args.operator) } : {}),
              ...(args.reason ? { reason: String(args.reason) } : {}),
            },
          });
        }
        if (act === 'set_node_role') {
          if (!args.nodeRole) throw new Error('Missing required argument: nodeRole');
          return await apiCall('local', '/api/roles/node-role', {
            method: 'POST',
            body: {
              nodeRole: String(args.nodeRole),
              ...(args.operator ? { operator: String(args.operator) } : {}),
              ...(args.reason ? { reason: String(args.reason) } : {}),
            },
          });
        }
        if (act === 'assign_project_roles') {
          if (!args.repo || !Array.isArray(args.roles)) throw new Error('Missing required arguments: repo, roles');
          const roleState = await apiCall(args.node, '/api/roles');
          const disabledSet = new Set((roleState?.disabledClis ?? []).map(s => String(s).toLowerCase()));
          for (const r of args.roles) {
            const cName = String(r?.cli ?? '').trim().toLowerCase();
            if (cName && disabledSet.has(cName)) {
              throw new Error(`${cName} 已在目标节点 disabledClis 中禁用，禁止分配给角色 ${r?.id || ''}`);
            }
          }
          const existingProj = (roleState?.projects ?? []).find(p => p.repo === args.repo);
          return await apiCall(args.node, '/api/config/project', {
            method: 'POST',
            body: {
              repo: args.repo,
              displayName: existingProj?.displayName ?? '',
              branch: existingProj?.branch ?? 'dev',
              roles: args.roles,
            },
            timeoutMs: 45_000,
          });
        }
        throw new Error(`Unsupported fleet_roles action: ${act}`);
      }
      case 'fleet_cli_toggle':
        if (!args.name) throw new Error('Missing required argument: name');
        return await apiCall(args.node, '/api/config/adapter/toggle', {
          method: 'POST',
          body: {
            name: String(args.name),
            disabled: Boolean(args.disabled),
            ...(args.operator ? { operator: String(args.operator) } : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
          },
        });
      case 'fleet_remove_project':
        if (!args.repo) throw new Error('Missing required argument: repo');
        return await apiCall(args.node, '/api/config/project', {
          method: 'DELETE',
          body: {
            repo: String(args.repo),
            ...(args.operator ? { operator: String(args.operator) } : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
          },
        });
      case 'fleet_signin_run':
        return await apiCall('local', '/api/signin/run', {
          method: 'POST',
          body: {
            ...(args.providerId ? { providerId: String(args.providerId) } : {}),
            force: Boolean(args.force),
          },
          timeoutMs: 120_000,
        });
      case 'fleet_memory': {
        const repo = String(args.repo ?? '').trim();
        if (args.action === 'list') return await apiCall('local', `/api/memory?repo=${encodeURIComponent(repo)}`, { timeoutMs: 90_000 });
        const { action, id, text, scope, source, by } = args;
        return await apiCall('local', '/api/memory/change', { method: 'POST', body: { repo, action, id, text, scope, source, by }, timeoutMs: 120_000 });
      }
      case 'fleet_ops': {
        const act = String(args.action ?? '').trim().toLowerCase();
        if (act === 'stats') {
          const q = new URLSearchParams({ days: String(Number(args.days) || 0), by: String(args.by || 'cli'), repo: String(args.repo || '') });
          const { records, ...out } = await apiCall('local', `/api/stats?${q}`, { timeoutMs: 60_000 });
          return out;
        }
        if (act === 'audit') {
          const lim = Number.isFinite(Number(args.limit)) ? `?limit=${Math.max(1, Math.min(500, Math.floor(Number(args.limit))))}` : '';
          const target = String(args.node ?? 'local').trim() || 'local';
          if (target === 'local') return await apiCall('local', `/api/audit${lim}`);
          return await apiCall(target, `/api/audit/summary${lim}`);
        }
        if (act === 'gc') {
          return await apiCall('local', '/api/control/gc', {
            method: 'POST',
            body: {
              dryRun: Boolean(args.dryRun),
              ...(args.maxAgeDays !== undefined ? { maxAgeDays: Number(args.maxAgeDays) } : {}),
              ...(args.maxRuns !== undefined ? { maxRuns: Number(args.maxRuns) } : {}),
            },
          });
        }
        if (act === 'sync_github') {
          return await apiCall('local', '/api/peers/sync-github', {
            method: 'POST',
            body: { peerId: args.peerId ? String(args.peerId) : 'ALL' },
            timeoutMs: 45_000,
          });
        }
        if (act === 'config') {
          return await apiCall('local', '/api/config');
        }
        if (act === 'feedback') {
          const list = await apiCall('local', '/api/feedback');
          return args.feedbackId ? { ...list, ...await apiCall('local', `/api/feedback/patch?id=${encodeURIComponent(args.feedbackId)}`) } : list;
        }
        if (act === 'feedback_reply') {
          return await apiCall('local', '/api/feedback/update', { method: 'POST', body: { id: String(args.feedbackId ?? ''), action: 'done', note: String(args.note ?? '') } });
        }
        throw new Error(`Unsupported fleet_ops action: ${act}`);
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // Notifications require no response.
    if (id === undefined || id === null) return null;

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-fleet', version: PKG_VERSION },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: signinInstalled ? MCP_TOOLS : MCP_TOOLS.filter(t => !t.name.startsWith('fleet_signin_')) } };
      }
      if (method === 'tools/call') {
        try {
          const data = await callTool(params?.name, params?.arguments ?? {});
          return { jsonrpc: '2.0', id, result: toolResult(data, false) };
        } catch (err) {
          return { jsonrpc: '2.0', id, result: toolResult({ error: err?.message ?? String(err) }, true) };
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message ?? 'Internal error' },
      };
    }
  };
}

export function startMcpStdioServer(opts = {}) {
  const handle = createMcpHandler(opts);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = obj => {
    if (obj) process.stdout.write(JSON.stringify(obj) + '\n');
  };
  let chain = Promise.resolve();
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const resp = await handle(msg);
      if (resp) send(resp);
    }).catch(err => {
      process.stderr.write(`[soloyard mcp] ${err?.message ?? err}\n`);
    });
  });
  return new Promise(resolve => {
    rl.on('close', () => {
      chain.finally(() => resolve());
    });
  });
}
