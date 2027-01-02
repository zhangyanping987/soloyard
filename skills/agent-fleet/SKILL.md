---
name: agent-fleet
description: Operate, monitor, diagnose, and dispatch coding tasks across a multi-machine Soloyard (formerly Agent Fleet) cluster (Linux/macOS/Windows) via MCP tools, CLI `--json` commands, or the local Control UI REST API. Use when the user asks to check fleet nodes/CLIs, run CLI smoke tests, dispatch tasks to `plan.md`, read run logs/envelopes, release stuck task claims, pause/resume workers, or manage multi-node peers.
---

# Soloyard Operations

## Quick Install & Connect
- Linux / macOS: `curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash` (private repo: use `gh api ...`).
- Windows PowerShell: `irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex`.
- Register this skill + stdio MCP server into detected AI clients automatically:
  ```bash
  soloyard setup-agent
  soloyard setup-agent --print   # Print MCP JSON snippet without writing files
  ```
- Local Control UI & REST API: `http://127.0.0.1:4310` (override with `AGENT_FLEET_URL` / `--url`).

## Preferred Interfaces
1. **MCP Tools** (`soloyard mcp`, when configured):
   - `fleet_overview`: Cluster nodes (or local status), counts, active runs, conflicts, alerts.
   - `fleet_tasks`: List tasks across the whole fleet (narrow with `node`, `repo`, `status`).
   - `fleet_doctor`: Inspect installed CLIs, login state, `lastSmoke` badges (`可写代码`/`仅对话`/`额度受限`/`未登录`), and hardware (`node`, `refresh`).
   - `fleet_smoke_cli`: Run L3 arithmetic + file-write smoke test sequentially (`name`, `node`). Never invoke concurrently for `doubao`.
   - `fleet_resync`: Trigger immediate repo sync & task dispatch (`node`).
   - `fleet_pause_resume`: Pause or resume claiming new tasks (`paused`, `node`).
   - `fleet_release_claim`: Release a stuck `refs/claims/<task>` lease (`repo`, `task`, `node`).
   - `fleet_task_logs`: Fetch `envelope.json` proof-of-work summary and execution log tail (`runId`, `node`).
   - `fleet_upsert_project`: Add or update a watched repository, optional friendly `displayName`, and its role-to-CLI assignments (`roles: []` enables pure board / observe-only HQ mode that does not claim tasks on this node).
   - `fleet_sync_projects`: Sync one or all projects from this Hub node to paired worker peers (`repo`, `peerId`), preserving each worker peer's existing execution roles.
   - `fleet_task_add`: Append a new structured task row to `plan.md` on the target branch (per-repo serialized + rebase retry + `idempotencyKey` deduplication; refuses unknown roles, computers, and prerequisite tasks; omit `branch` to use the project's default branch) and trigger resync.
   - `fleet_intervene`: Take over or retry a task with a chosen enabled CLI, role, model, and high-priority intervention instruction (`forceRelease: true` requires `reason` when called via MCP; audited with `operator` and `previousHolder`/`previousEpoch`).
   - `fleet_roles`: Manage identity division (`list_presets`, `upsert_preset`, `assign_project_roles` rejecting disabled CLIs, `set_node_role`).
   - `fleet_cli_toggle`: Enable or disable a CLI adapter (`name`, `disabled`, `node`, `operator`, `reason`).
   - `fleet_remove_project`: Remove a watched repository (`repo`, `node`, `operator`, `reason`).
   - `fleet_accounts`: Inspect multi-account pool/quotas/credits (`action: "list"`), run read-only quota check (`"check"`), or switch active account locally (`"switch"`). Deleting accounts and entering raw keys remain human-only in Web UI.
   - `fleet_task_edit`: drop a task, bring a dropped one back, hand it to another role, or stop it waiting for a dropped task (`action` drop/restore/reassign/unwait). Not while someone is working on it.
   - `fleet_task_review`: Accept a finished task, send it back, or answer the question a blocked task carries (`verdict` accept/redo/answer, `note`; `selected` names the chosen pictures). Leads review their own repository.
   - `fleet_memory`: What a project has settled on (`list`, `add`, `confirm`, `edit`, `archive`); every new task of that project reads the confirmed lines. Only record what the user or the lead decided, one short conclusion with its source.
   - `fleet_ops`: Cluster ops (`stats` for how each AI does, `audit`, `gc`, `sync_github`, `config`), plus `feedback` (problems users reported from the web page, with the AI's diagnosis and proposed patch; review the patch, never apply it blindly) and `feedback_reply` (tell the user what was done).

### Direct Executive Sessions (Any External MCP Client — Primary Workflow)
The Web Control UI is a pure Kanban + high-trust human operations board (no built-in chat dialog). Use **any MCP-capable client** (Codex, Gemini, Copilot, Antigravity, Cursor, etc.) as `总经理` (single active decision session) or `<项目> | 负责人` (one per repo):
- Call operational & identity tools (`fleet_overview`, `fleet_tasks`, `fleet_roles`, `fleet_task_add`, `fleet_intervene`, `fleet_cli_toggle`, `fleet_accounts`, `fleet_task_review`, `fleet_ops`, `fleet_sync_projects`, `fleet_pause_resume`) directly.
- Leave OAuth/QR logins, raw API key entry, account deletion (`wipeHome`), pairing-token rotation, and security policy edits to humans in the Web UI.
2. **CLI (`--json`)** (when MCP is not loaded):
   ```bash
   soloyard doctor --json
   soloyard tasks list --json
   soloyard tasks add --repo owner/repo --title "Task title" --assignee dev-1 --note "需:gpu,comfyui，占:heavy，节点:pc-a；验收标准..." [--depends 1,2 [--depends-accepted]] [--dry-run] --json
   soloyard tasks intervene --repo owner/repo --task <N> --cli doubao --instruction "Fix X" [--force-release] [--dry-run] --json
   soloyard tasks review --repo owner/repo --task <N> --accept | --redo --note "what to change"
   soloyard tasks logs <runId> --json
   soloyard claim release owner/repo <taskId>
   soloyard gc --dry-run --json
   ```
   - Optional scheduling tags inside task `note`: `需:<caps>` / `needs:<caps>` (required capabilities, e.g., `gpu`, `comfyui`, `os:linux`, `ram:high`, `sandbox:bwrap`), `占:<slots>` / `slots:<slots>` (mutex/resource slots, e.g., `heavy`, `gpu:1`), `节点:<pc>` / `node:<pc>` (pin to a specific node).
3. **HTTP REST API**:
   - `GET /api/fleet/overview`, `GET /api/status`, `GET /api/tasks`, `GET /api/doctor[?refresh=1]`, `GET /api/accounts`, `GET /api/logs/<runId>`, `GET /api/audit[?limit=100]` (loopback-only).
   - `POST /api/tasks/add` (structured dispatch: `parallelGroup`, `needs`, `slots`, `targetNode`, `dispatchedBy`; enforces `lead:<repo>` single-repo scope + `audit.log`), `POST /api/control/resync|pause|resume|release-claim`, `POST /api/control/gc` (loopback-only maintenance), `POST /api/config/adapter/smoke`, `POST /api/peers/sync-projects` (loopback-only Hub-to-peer project sync).
   - Target a remote paired peer via `/api/node/<peerId>/...`.

## Safety Rules
- Use `dryRun: true` (`--dry-run`) before dispatching tasks when unsure about repo, branch, or assignee.
- Do not touch `.github/`, `.agent-fleet/`, or `docs/tasks/` inside worker tasks.
- Always check `lastSmoke.kind === "ready_code"` before assigning autonomous coding tasks to a CLI (`chat_only` cannot write files).
- Soloyard excludes all Claude Code integration (no adapter, plugin, quota probe, or `setup-agent` target) and permanently masks `~/.claude*` in Linux/WSL2 `bwrap` sandboxes. For other risk-control sensitive CLIs, keep them in `disabledClis`: full-path blocked across `doctor`/`smoke`/`intervene`/`checkAccount`/`login` and default-hidden in UI.
- For `doubao`, run smoke tests one at a time (single-instance runtime lock).
