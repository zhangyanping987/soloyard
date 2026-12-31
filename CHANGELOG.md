# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased] 0.3.0-beta.1

Agent Fleet is now called **Soloyard**, and so is its command. The old command, folders (`~/.agent-fleet`, `.agent-fleet/`), settings and service names stay as they are, so nothing has to be moved.

### Added
- **Optional features with a button**: under AI tools → Plugins (and in the setup wizard), parts that are not in the main program can be installed, updated and removed. Source, exact version and risks are on screen before anything is downloaded, only the version this release names is accepted, a broken one never stops the program, and it stays switched off until you turn it on. The first one is the daily check-in.
- **Ready-made setups**: the wizard starts with "one computer", "several on the same network", "several in different places" or "the main computer is often off", each with what it costs and what you need, or mix your own: how computers hear about work, and who merges it. The steps follow from the choice and it can be changed later from the settings.
- **Free notices on the same network**: the main computer tells directly connected computers as soon as a project changes, so they start within seconds without a cloud server. Pairing on the network is one button that restarts by itself.
- **Merge on your own computer**: finished work can be tested and merged by the main computer instead of GitHub Actions, by the same rules. Free, no card needed, and the default for new projects; GitHub stays a choice in the setup wizard, when adding a project, in its settings and with `setup-repo --merge-by computer|github`. Existing projects keep GitHub until switched.
- When GitHub Actions does not start (free minutes used up), the main computer steps in after about two minutes and says so.
- **Say the goal**: the hand-out window takes one sentence; an AI on the main machine reads the project and drafts up to eight tasks with role, order and what counts as done. Nothing is sent before you have looked at it.
- **Team templates**: one-person company, one helper, small dev team, full team, and your own. Roles are staffed from the tools installed; the reviewer is a different tool than the developer where possible. New role preset: content.
- **Projects get ready by themselves**: adding a project can create its working branch, `plan.md` and the merge workflow, and a new private GitHub project can be created on the spot. A project without the merge workflow now shows a warning with a button; before, finished work silently never arrived.
- **Models and thinking levels to pick from**: read from each tool once a day; `effort` on tool, role and task. The hard-coded model list is gone.
- **See what changed**: the diff of a task in the console, with comments on lines that go back as one rework request.
- **`setupCommand`** per project, run before work starts and again only when dependencies change.
- **Browser notifications** and unread marks for what needs you.
- **English everywhere**: the console, the setup wizard, the command line and error messages now have complete English. New installs follow the system language (`ui.locale`: `zh-CN` or `en-US`; one command: `AGENT_FLEET_LANG=en`); an existing config without it stays Chinese. With English, the AIs also write their reports in English. `node scripts/i18n-scan.mjs` lists missing translations and the tests fail when there are any.
- **Opt-in Codex Quota-Wait & Automatic Resume (Experimental, default off)**: Added `quotaPolicy.resumeCodex` (default `false`) with lossless workspace preservation across staged/unstaged/untracked files, remote `quota_wait` claim parking, merge-gate fencing, fresh account/workspace/model recovery verification (`worker/lib/quota-wait.mjs`, `worker/lib/quota-dispatch.mjs`, `worker/lib/codex-probe.mjs`), exact thread UUID resume, and fail-closed manual protection on timeout, unconfirmed exit, login loss, network/env error, or config drift.
- **Opt-in Explainable Auto Smart Routing (Experimental, default off)**: Added `autoRouting.enabled` (default `false`) and deterministic zero-I/O candidate scoring (`worker/lib/auto-router.mjs`) that respects explicit `task → role → project → cli` / native locks and quota-resumed tasks; deduplicates verified cross-machine account snapshots conservatively (minimum remaining quota, never summed); exposes read-only `GET /api/routing/preview` and `GET /api/routing/snapshots` (background sync currently covers HTTP(S) direct peers only).

### Changed
- Recent activity no longer fills up with “can't reach GitHub”: while the line is down it is an alert at the top, and the full record keeps every case.
- When a project's merge rules change while finished work is being tested, the main computer starts over with the new rules (or leaves it to the computer named now), and GitHub no longer merges it. Work whose old tests failed on GitHub is left for that computer too. Projects that merge on GitHub need `soloyard setup-repo . --force`.
- What the AI said is read by the way its tool prints: tools asked for JSON give only their answer, tools that print words give the whole report. A tool's events, log lines, run data and the task's own text never count as an answer and never end up in the repository; examples, warnings and data in a report stay, also when the answer is nothing but data, with empty or nested fields.
- Tools connected by ACP (WorkBuddy): only the AI's own messages are handed in, and a permission is given for this once, never “always”.
- **Windows runs a project's tests with the bash that comes with Git**, not with the empty one Windows finds first, which made finished work of projects with dependencies count as failed when merging on the computer. Answers printed bit by bit are put together.
- “验收通过了吗”, “验收通过？”, “验收通过（待确认）” and “验收通过标准” no longer accept a task.
- A task whose title changes from `x > 10` to `x < 10` (or 1.5 to 15) counts as another task; the earlier result is kept on a `blocked/…` branch.
- A GitHub address that accepts the connection and then stays silent is given up after 30 seconds and the next one is tried; it used to hold a task back for two minutes.
- Pairing codes for the home network come first, those for VPN and Docker addresses are folded away, and a computer that cannot be reached is explained in plain words.
- Restarting from the page brings back a program that was started by hand in a desktop terminal; it used to stop and stay away.
- Handed-in work that waits to be merged is not done again when its lease runs out.
- A task merged between reading the task list and reading the claims is no longer done a second time.
- `node:test` or `node:fs` in a task's note is no longer taken for the name of a computer.
- While the GitHub sign-in is locked in the computer's keyring, one request waits for it instead of a new one every few minutes. Those piled up until nobody could sign in to the desktop. Work goes on by itself once it is unlocked.
- A tool that prints only events and no answer counts as having done nothing, and its events no longer reach the repository.
- Only a statement of its own accepts a task: "尚未验收通过" or "如果验收通过再发版" no longer let the next task start.
- A result is not merged when the task's title was changed while it was being done; the row stays as it is and the work is kept on a `blocked/…` branch. Needs `soloyard setup-repo . --force` in projects already set up.
- `setup-repo` says so when a project has gained tests that its policy does not run yet.
- A tool that ends with "success" without a word and without a change (for example after being refused a file) no longer counts as a finished task: it is done again, and after three times shown as stuck.
- GitHub Issues can no longer be chosen as the task list: finished issues were never marked, so an AI would do them again. `plan.md` is the task list.
- The relay listens to pushes on `dev` and `main`; `TARGET_BRANCH` takes a list such as `dev,main,release`.
- **See what changed** covers the whole round, also what the AI committed by itself.
- A computer that answers but cannot take any task is shown in red as "Can't take tasks", with the reason, instead of green "Online". An update that still waits for a restart is pointed out.
- A GitHub sign-in locked in the system keyring (nobody signed in to the desktop) is named as such instead of "cannot reach GitHub".
- **Without a relay server, private projects are watched too**: the check once a minute asks Git with the sign-in the work itself uses, instead of the GitHub API without one. A failed check is repeated, and everything is looked at again every five minutes.
- The task table shows what the AI reported, not a cut-off piece of its raw output, and no folder names of the computer.
- **Fewer dead ends for first-time users**: files that are already in a project can be replaced from the page, an earlier merge workflow for the same branch is kept, "Resume dispatch" sits at the top and looks for work at once, and a problem the AI could not solve can be copied for another AI.
- **The usual model of a tool** can be picked in its own window; tools out of quota get roles last; templates of your own can be deleted.
- **Splitting a goal respects what each role may change.**
- A `|` inside a task title no longer breaks its row in `plan.md`.
- `ownMerging: true` marks a project that merges in its own way; without it, a project without the merge workflow gets no work.
- New tasks stop below 5 GB of free disk space instead of 15 GB; between the two there is only a notice.
- **`setup-repo` picks the merge branch and never overwrites your files**: it uses `dev` when the project has it, otherwise the current branch, or `--branch <name>`. If `merge-task.yml`, `merge-gate.mjs` or `merge-finish.mjs` differ from what it installed before, it stops before writing anything; `--force` replaces them and keeps copies in `.git/agent-fleet-backup/`. Repositories set up earlier need one `setup-repo --force` to get the fixes below.
- **`requireTests` in `policy.json`**: with `true` (the default in `policy.strict.json`) a task that no test ran for is marked blocked instead of merged.
- **Daily check-in is a separate extension** in `extensions/signin/`: page, menu entry, routes, MCP tools, scripts, tests and translations. Without that folder the program works the same, minus check-in. The public release leaves it out.

### Security
- A picture shown in the console must really lie in the AI's own folder; a link that points out of it is refused.
- The relay's `/metrics` needs `STATUS_TOKEN`, as `/status` already did.
- **Commands in an imported project file are shown and left out unless you tick them**: `setupCommand` was not shown in the preview, yet ran before the next task.
- **A blocked result no longer removes the branch of the run that has the task now.** Projects already set up get this with `soloyard setup-repo . --force`.
- Preparing a project on GitHub and saving a team template can only be asked for on the computer itself; the main computer prepares projects for the others.
- **Changed workflow files never leave the computer**: GitHub runs them from the pushed commit, before any gate. They are put back before the push and the task is marked blocked.
- **Isolation you chose is never dropped silently**: with `sandboxBackend: "bwrap"` or `"container"` and no working backend, no task starts and the board says why. `auto` still falls back, with a notice. A role's `testCommand` and the CLI tests now run in the same isolation as the AI.
- **Raw AI output stays on the machine**: `.worker-envelope.json` no longer carries `logTail`, and keys are removed from its summary, because deleting the file later does not remove it from Git history.
- **Installers check the portable Node.js** against the official SHA-256 (also when it comes from the mirror), try it, and only then switch; the previous folder is kept.
- **Console no longer trusts every request from this computer**: any website open in the browser could drive `http://127.0.0.1:4310` (cross-site requests, DNS rebinding), and visitors of a local reverse proxy were treated as the owner. Cross-site API calls now get `403`; requests with a foreign `Host` or proxy headers need the access token.
- **Uniform Probe Env Filtering & Sandboxing**: Enforced `sanitizeEnv()` and `wrapSandbox()` across built-in and declarative plugin identity/quota probes (`codex`, `agy`, `copilot`, and plugin probes) and isolated `role.cliHome` identity/quota/cooldown state using `resolveAccountScopeId` (`home:<hash>`), keeping config `accountId` separate from state `stateAccountId`.

### Fixed
- `install.sh` stopped half-way on a computer without Node.js; `install.ps1` said it was done when the download had failed.
- No task starts in a project without a merge workflow, instead of being done again and again. Projects that merge in another way set `ownMerging: true`.
- Work of a task that was given back is no longer refused because a branch of an earlier round is still there.
- What a `setupCommand` installs stays out of the commits, and is installed again when it is missing. npm can use its cache inside the Linux isolation.
- **Finished work waiting for the network is no longer lost** when more is added while an item is being pushed. The exact finished commit is pushed, and work of a task that went to another run meanwhile is kept locally instead of pushed.
- **Late results of an earlier run are refused**: the merge gate compares the run id, not only the round number (which starts again at 1), and asks again right before the push. Merge and claim release are one atomic push. The claim is also renewed while local tests and the upload run.
- A task that was dropped, accepted or removed from `plan.md` while an AI worked on it keeps its state and is not merged.
- The Codex quota check waits until its helper process has really ended, so Windows no longer reports the task folder as busy.
- A reviewer that has no quota, login or network now waits and tries again (until the time the tool names, e.g. "try again at 2:52 PM") instead of reporting twice that it could not decide.
- The no-progress guard no longer stops healthy work: heavy tasks and tools that stay silent until they finish get at least 60 minutes, and Doubao now reports while it works.
- **Cross-OS CI Fixture Stabilization**: Adjusted Codex/sandbox test fixtures, peer listener cleanup on failure, and busy Windows temp cleanup retries so the full suite passes cleanly across Linux, macOS, and Windows (Node 20/22/24).

## [0.2.0] - 2026-12-29

### Added
- **Bilingual UI & Docs**: Zero-dependency `EN` / `中文` toggle across Control UI (`/`) and Setup Wizard/Manual (`/guide`) via `worker/ui/web/i18n-en.js` + `worker/ui/web/i18n.js` (`?lang=en|zh`, `localStorage` persistence, dynamic `<title>`/attribute sync, and 100% static HTML EN/ZH test gate), plus English `README.md`, Chinese `README.zh-CN.md`, and audit handoff `docs/CHANGES_v0.2.md`.
- **Lean Base Install & Click-to-Install Optional Modules**: `scripts/install.sh` and `scripts/install.ps1` default to a minimal core install (opt in with `--with-tools` / `--with-self-check` / `--full` or `-WithTools` / `-WithSelfCheck` / `-Full`); per-tool `installBaseEnv({ ids })`, loopback-only `POST /api/plugins/import` & `/api/plugins/remove`, click-to-install UI in `/guide` & Settings Center, and optional `optionalModules.signin` menu visibility.
- **Model Catalog, Policy & Safe Runtime Fallback**: Built-in `KNOWN_CLI_MODELS` catalog merged with custom `modelProfiles`, strict precedence `task → role → project → cli → native`, safe pre-launch fallback and single clean-workspace-only (`touchedFiles.length === 0`) runtime fallback on quota/model errors (`worker/lib/model-policy.mjs`, `worker/task-executor.mjs`), plus `quotaPolicy` (`preferExpiring`, `reservedClis`, `expiresAt`).
- **Full Review Modes & Independent Policy**: Supports `auto`, `auto+batch`, `manager`, `manual`, `step` (auto-enforces `waitsAccepted`), `concentrated` (deferred batch review), and `batch` review tasks, plus 8 independent `reviewPolicy` settings (`reviewer`, `reviewerCli`, `reviewerModel`, `timing`, `autoRework`, `maxRework`, `secondaryReview`, `onFailure`).
- **Conflict-Safe Parallelism, Timing Stats & Auto Batch Reports**: Repo-relative `workPaths` parallel planning with pre-start `recheckWorkPaths` (`worker/lib/conflict-guard.mjs`, `worker/lib/task-options.mjs`), task timelines/gaps/device utilization (`worker/lib/stats-timing.mjs`), and automatic JSON + Markdown batch completion reports (`worker/lib/batch-report.mjs`, `GET/POST /api/reports/batch`).
- **7-Section Open-Source Settings Center**: Reorganized into `Devices`, `AI & Models`, `Roles & Projects`, `Scheduling`, `Review & Automation`, `Notifications & Reports`, and `Security & Permissions` with legacy tab-key aliases, EN label (`Default model`), and footer spacing fixes.
- **Unified Settings Center & Zero-Prerequisite Launchers**: Collapsible readiness strip, `Ctrl+K` quick jumps, browser auto-open on install, Windows Desktop shortcut, and double-clickable `scripts/Soloyard.bat` / `scripts/Soloyard.command` launchers.
- **Run Guard & Daily Budgets (#16)**: Loop/stuck/mass-deletion circuit breaker (`worker/lib/run-guard.mjs`) and global/project/role daily run/minute budgets.
- **Live Phase Progress & Evidence Bundle (#17, #19)**: Real-time task phase tracking and diff summary over SSE (`worker/lib/run-progress.mjs`), plus standardized delivery Evidence Bundles (`envelope.mjs`, `ai-review.mjs`, `review-executor.mjs`).
- **Orphan Workspace GC & Pluggable Sandbox (#18)**: Safe orphan workspace cleanup (`worker/lib/maintenance.mjs`) preserving active, dirty, and `-advice` worktrees; allowlisted `sharedCaches` and pluggable `auto | bwrap | container | env-only` sandbox backend.
- **CLI Quality Scoring & Reusable Skills (#19)**: Stats-backed CLI scoring in `scheduler.mjs` and pure-data reusable Skills (`worker/lib/skills.mjs`).
- **Open-Source Governance**: Added `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, GitHub Issue/PR templates, npm metadata in `package.json`, `macos-latest` CI matrix, and expanded leak scanning in `scripts/check.mjs`.

### Fixed
- **Relay Tunnel Mid-Body Timeout & Compression**: Fixed false `key_mismatch` alerts caused by mid-body snapshot timeouts and added backward-compatible gzip compression (`z: 1`) for tunnel payloads, cutting typical 3-node poll traffic by ~81%.
- **Broken Worktree Self-Healing**: `prepareRoleWorkspace` now detects and safely cleans corrupted/non-git leftover directories (unlinking top-level symlinks and Windows junctions before removal without deleting targets).
- **Headline & Alert Quality**: Filtered preamble chatter from envelope headlines and deduplicated node-wide GitHub outage alerts.
- **Simple vs Detailed UI Contrast**: Sharpened visual hierarchy between Simple and Detailed density modes, including cluster-wide resource strip in `ALL` view.
- **Leak & Stale Label Cleanup**: Removed remaining example personal paths/slugs from UI placeholders and tests; updated outdated settings labels to Settings Center; MCP server now reads version dynamically from `package.json`.

## [0.1.0] - 2026-12-27

### Added
- Initial zero-dependency Node.js ESM multi-CLI autonomous agent orchestrator with `bell-relay`, Git CAS lease claiming, Actions serial merge gate, `bwrap` allowlist sandbox, Control UI, 4-step Setup Wizard, 21-tool stdio MCP Server, declarative plugins, multi-account/quota management, and optional daily check-in framework.
