# AGENTS.md — Soloyard

Guidance for AI coding agents working on, operating, or extending **soloyard**.

## Architecture Invariants (Do Not Break)
- **Zero external npm dependencies**: Pure Node.js ESM (`>= 18.15.0`). Do not add `node_modules` dependencies.
- **Zero-trust relay (`relay/bell-relay.mjs`)**: Validates GitHub Webhook HMAC signatures, broadcasts `{ repo, sha, seq }`, and blind-forwards E2E-encrypted (`worker/lib/tunnel-crypto.mjs`, AES-256-GCM) `/rpc` ↔ `/rpc-reply` control tunnel frames using only in-memory `pendingRpcs`. Never store GitHub tokens, source code, plaintext payloads, or SSH keys on the relay (code of self-kept projects only passes through encrypted).
- **Sandboxed execution (`worker/lib/platform.mjs`)**: On Linux/WSL2, wrap all CLI and ACP subprocesses in `bwrap` (`--ro-bind / /`, writable task workdir and CLI state dirs only; single-socket read-only pass-through when `DBUS_SESSION_BUS_ADDRESS` points to a Unix socket under `/tmp/`; mask `~/.config` and `~/.local/share` with `--tmpfs` + explicit allowlists; permanently mask `keyrings`, `.ssh`, `.gnupg`, `.mozilla`, `.pki`, `.claude`, `.claude.json`, `.config/gh`, `.agent-fleet`, `.github-token`). Always pass `sanitizeEnv()`.
- **Fail-closed boundaries**: management writes need the hub (worker nodes refuse them), a lead (`dispatchedBy: lead:<repo>`) only reaches its own repository, and `forceRelease` over MCP needs a `reason`. There is no built-in chat backend: the general manager and leads are ordinary sessions in any MCP client.
- **One task per role**: a role owns one workspace, so `evaluateRepo` skips a role while `activeRuns` holds a run of it; the run stays there until its branch is pushed (`_executeTask` wraps `_runTask`).
- **A finished report is not an error**: `classifyError(output, code, { madeChanges })` returns `ok` for exit code 0 with file changes or a long report, whatever words it contains. Add new error wording as a phrase in `CLI_ERROR_PATTERNS`, never as a bare word such as `403`.
- **Never look healthy when blind**: a repository that cannot be read keeps its last known tasks and raises `plan_unreadable`; paused CLIs raise `cli_cooldown`; unreachable computers raise `node_offline`.
- **Plain words for users**: errors, alerts, and console text say what is wrong and what to do, without 租约/槽位/门铃/中继/节点. Raw git output goes to `audit.log` only.
- **HQ / Pure-board mode & direct executive sessions**: Projects may declare `roles: []` (observe-only / HQ board mode that does not claim tasks on the hub node) and optional `displayName`. External Codex / Antigravity / Cursor sessions acting directly as `总经理` or `<项目> | 负责人` MUST use `fleet_overview`/`fleet_tasks`/`fleet_task_add`/`fleet_intervene` directly ; the console's copy buttons give each one its opening prompt.
- **Generic resource & task scheduling (`worker/lib/scheduler.mjs`)**: Express hardware/concurrency requirements declaratively via task tags (`需:`/`needs:`, `占:`/`slots:`, `节点:`/`node:`), role `needs`/`slots`/`heavy`, `config.exclusiveResources`, and adapter `maxConcurrent`. Cross-machine pools sharing a role name in `parallelGroup` differentiate running claims by `claim.pc`.
- **Distributed leases & fencing (`worker/lib/git-engine.mjs`)**: Claim tasks via atomic CAS push to `refs/claims/<task>` with monotonically increasing `epoch`. Network errors during renewal MUST NOT kill running CLIs.
- **Open-source cleanliness**: Never commit personal tokens, private server IPs, private domains, or third-party auth bypass code. Custom/third-party CLIs belong in ignored `my-adapters/*.json` (via passive discovery in `worker/lib/doctor.mjs`).
- **Generic ACP protocol (`worker/lib/acp-client.mjs`)**: Keep `clientCapabilities: {}` so file/shell tools execute strictly inside the sandboxed ACP server subprocess.

## Repository Map
- `bin/agent-fleet.mjs`: Unified CLI (`init`, `up`, `run`, `ui`, `doctor`, `tasks`, `mcp`, `setup-agent`, `setup-relay`, `join`, `setup-repo`, `migrate`, `status`, `claim`, `logs`, `clone`, `gc`, `upgrade`, `install`, `uninstall`).
- `worker/runner.mjs`: Core event-driven orchestrator (`FleetRunner`).
- `worker/mcp-server.mjs`: Zero-dependency stdio MCP server exposing the `fleet_*` tools (incl. `fleet_memory`, `fleet_roles`, `fleet_cli_toggle`, `fleet_remove_project`, `fleet_ops`, `fleet_accounts`, `fleet_sync_projects`, `fleet_task_review` which also records chosen pictures).
- `worker/lib/scheduler.mjs`: Pure, zero-I/O generic resource & task scheduler (`mergeResourceDemands`, `canFitResources`, `selectAvailableCli`, `evaluateTaskEligibility`, `rankNodesForTask`).
- `worker/lib/roles.mjs`: Role presets (`lead`, `dev`, `frontend`, `art`, `research`, `qa`), `SHARED_RED_LINES`, `GM_ROLE_CHARTER`, `LEAD_ROLE_CHARTER`, and `buildRolePrompt`.
- `worker/lib/config-store.mjs`: Pure config parsing, validation, sanitization, and mutation helpers.
- `worker/lib/maintenance.mjs`: Runtime log pruning, `audit.log` rotation, and bare mirror `git gc`.
- `worker/lib/acp-client.mjs`: Zero-dependency ACP JSON-RPC 2.0 stdio client.
- `worker/lib/agent-setup.mjs`: Auto-installs/refreshes `SKILL.md` and merges `mcpServers["agent-fleet"]` into detected AI clients.
- `worker/lib/tasks-cli.mjs`: Parses/appends `plan.md` task rows and dispatches via Git.
- `worker/lib/platform.mjs`: Cross-platform paths, `bwrap` allowlist sandbox, `recommendSlotsForHardware`, process management, auto-start (`systemd --user`, `launchd`, Windows Startup VBScript).
- `worker/lib/git-engine.mjs`: Async Git operations, mirrors, worktrees, spare-IP cache & fast failover, `refs/claims/*` CAS leases, push queue.
- `worker/lib/code-store.mjs`, `code-link.mjs` & `worker/ui/store-routes.mjs`: projects kept on one of the user's own computers. Their address is `fleet://<store>/<owner>/<name>.git`; every Git command gets it mapped to this console's `/git/<store>/` with a key in the environment (`storeGitEnv`), and the console serves it (`git http-backend`, Git LFS) or hands it on, directly or in encrypted pieces through the relay. The key never appears in a GET answer, a workspace or a prompt. Always ask `runner.codeUrl(repo)` for a project's address; `null` means GitHub.
- `worker/lib/github-auth.mjs`: `gh` device login, saved `.github-token`, `git credential fill` auto-detection, active token resolution for hub-to-peer sync.
- `worker/adapters/`: 7 built-in CLI adapters (`codex`, `gemini`, `copilot`, `opencode`, `aider`, `doubao`, `agy`; all Claude Code integration, quota probing, and `setup-agent` writes have been removed and `~/.claude` / `~/.claude.json` are permanently masked in `bwrap` `secretRels`) + declarative JSON loader.
- `worker/lib/cli-auth.mjs`: Model CLI web/device/QR login, `0600` `.cli-env.json` API key store, and read-only `detectLocalCliAuth()` (returns `mtimeMs` & safe `accountLabel`; covers `agy`, `doubao`, `copilot`, `workbuddy`, etc.).
- `worker/lib/doctor.mjs`: L1/L2 discovery (incl. `os:*`, `ram:high`, `sandbox:*`, auto-invalidating stale `need_login` smoke cache when `localAuth.mtimeMs > testedAt`) & L3 smoke testing persisted to `<dataDir>/cli-smoke.json`.
- `worker/lib/accounts.mjs`: Multi-account pool and quota/credits telemetry.
- `worker/lib/extensions.mjs`: Loads optional parts from `extensions/<name>/`; `worker/lib/signin.mjs` and `web/signin-none.js` stand in when the check-in extension is absent. The program and its tests must pass without the folder; one that fails to load counts as absent.
- `worker/lib/extension-store.mjs`: Optional parts installed from the console (`AI 工具 → 插件 → 可选功能`). `CATALOG` names the repository and the exact commit; nothing else can be installed. After changing `extensions/signin`, publish it to its repository first, then put that commit here.
- `worker/lib/lang.mjs` & `web/i18n-en*.js`: Language choice (`ui.locale`) and the English dictionaries shared by the web pages and the command line. New Chinese text needs an English entry; `node scripts/i18n-scan.mjs` lists what is missing.
- `worker/lib/upgrade.mjs`: Safe upgrade via temporary worktree `.mjs` syntax + `doctor` validation (refreshes installed skills).
- `worker/triggers/`: `bell-sse.mjs` (with 5-min `safetySyncMs` patrol) and `direct.mjs` (ETag polling).
- `worker/ui/`: `server.mjs`, `peers-routes.mjs` (loopback/Bearer HTTP REST API + SSE + multi-node proxy `/api/node/<id>/*`), and split frontend `web/{index.html,style.css,app.js,guide.html,guide.js}` (kanban + setup wizard, no built-in Web chat dialog; `/guide` syncs live via SSE and treats backend `effectiveNodeRole` as authoritative; always escape dynamic strings with `esc()` and avoid inline JSON inside double-quoted `onclick`).
- `relay/`: `bell-relay.mjs` (incl. blind E2E-encrypted `/rpc` ↔ `/rpc-reply` tunnel), `store.mjs` (SQLite WAL with JSON-WAL fallback), `install-relay.sh`, `nginx.conf.example`.
- `worker/lib/tunnel-crypto.mjs`: Zero-dependency AES-256-GCM end-to-end encryption for `relay://` peer control tunnels.
- `templates/`: `merge-task.yml`, `merge-gate.mjs` (with `resolveRolePolicy`), `merge-finish.mjs`, `policy.json`, `policy.strict.json`.
- `schemas/`: `worker.schema.json`, `policy.schema.json`.
- `scripts/`: `install.sh` (Linux/macOS), `install.ps1` (Windows zero-Admin), and `check.mjs` (syntax, JSON, shell, API route coverage, leak scan).
- `docs/DESIGN.md`: Requirements background, 4-tier executive console rationale, generic resource scheduling design, and architecture trade-offs.
- `docs/MULTI_NODE_GUIDE.md`: Step-by-step Hub (GM/Leads) + Workers deployment, pairing, and project-sync tutorial.
- `skills/agent-fleet/SKILL.md`: Portable skill for external AI agents operating a fleet.

## Control UI HTTP API (Default `http://127.0.0.1:4310`)
- Non-loopback requests require `Authorization: Bearer <ui.accessToken>` (except `/healthz`).
- Loopback-only management: `/api/remote-access`, `/api/peers`, `/api/peers/sync-github`, `/api/peers/sync-projects`, `/api/agent-setup`, `GET /api/audit[?limit=100]`, `POST /api/control/gc`.
- Core read routes: `GET /healthz`, `GET /api/status`, `GET /api/tasks`, `GET /api/doctor[?refresh=1]`, `GET /api/config`, `GET /api/fleet/overview`, `GET /api/logs/:runId`, `GET /api/github/status[?refresh=1]`, `GET /api/github-repos`.
- Control & task routes: `POST /api/tasks/add`, `POST /api/control/pause|resume|resync|release-claim|intervene|autostart|restart|upgrade`, `POST /api/tasks/review` (accept / send back).
- Config routes: `POST/DELETE /api/config/project`, `POST /api/config/relay`, `POST/DELETE /api/config/adapter`, `POST /api/config/adapter/toggle|smoke|env|login/start|login/cancel`, `GET /api/config/adapter/login/status`.
- Multi-node proxy: `/api/node/<peerId>/*` (single hop only; chaining blocked with 403).

## Verification Commands
Run both before pushing changes:
```bash
npm run check && npm test
```
`npm run check` verifies JS/MJS & browser JS syntax (`worker/ui/web/*.js`), JSON schemas/templates, shell syntax, frontend `/api/*` route coverage, and secret/personal-host leak scanning. Keep `git status` free of untracked artifacts (e.g., `smoke.txt`) or real secrets.

## Common Pitfalls
- **Do not run `doubao` smoke tests concurrently** (single-instance runtime lock).
- **Do not emit non-JSON-RPC output to `stdout`** in `worker/mcp-server.mjs`.
- **Keep `XDG_RUNTIME_DIR` readable under `--ro-bind / /`** in `wrapSandbox()` so Electron/desktop CLIs (e.g. `doubao`) can connect to `$XDG_RUNTIME_DIR/bus`.
- **Never write secrets into responses** of GET endpoints or `POST /api/peers/sync-github`.
- **Use `data-*` attributes + `addEventListener`** in `worker/ui/web/*.js` instead of inline `onclick="...JSON.stringify..."`.
- **Full-path `disabledClis` enforcement**: Always check via shared `isCliDisabled` / `assertCliEnabled` (`worker/lib/config-store.mjs`). Never spawn `detect()`, `checkAuth()`, `smokeTestCli`, `interveneTask`, `checkAccount`, or `startCliLogin` on disabled CLIs. Default-hide disabled CLIs in Web UI / `/guide` behind a collapsed troubleshooting toggle. Disabling an execution CLI MUST NOT remove external MCP client integration.
- **Worker-node write guard & account loopback guard**: Nodes with `effectiveNodeRole === 'worker'` reject management writes (`POST /api/tasks/add`, `/api/peers/sync-projects`, `/api/peers/sync-github`, and loopback `/api/control/intervene`). Account mutations (`POST/DELETE /api/accounts`, `/api/accounts/switch`, `/api/accounts/failover`) are loopback-only.
- **De-Claude-ify management layer**: All Claude Code integrations (adapter, plugin, quota probe, and `setup-agent` target) are removed to avoid subscription ban risks. The executive layer is any external MCP client (Codex, Gemini, Copilot, Antigravity, Cursor, etc.). `dispatchedBy` is a cooperative scope label, not cryptographic isolation.
