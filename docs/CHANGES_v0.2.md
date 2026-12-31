# Soloyard v0.2.0 — Change & Audit Handoff (`aaa3aed..de59a6e`)

This document summarizes every change shipped between `aaa3aed` and `de59a6e` on `main`, structured for independent code review and security auditing (GPT / Claude).

> All examples in this document intentionally omit personal hostnames, IPs, domains, credentials, and private repository slugs.

---

## 1. Commit Map

| Commit | Summary |
|---|---|
| `da268a0` | Open-source governance (`SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, GitHub Issue/PR templates, `package.json` `0.2.0` metadata, `macos-latest` CI matrix), bilingual `README.md` (EN) + `README.zh-CN.md` (ZH), initial `worker/ui/web/i18n.js`, personal-string cleanup, and expanded `scripts/check.mjs` leak scanner. |
| `5e57cee` | Split full English dictionary into `worker/ui/web/i18n-en.js` (covering Control UI, modals, Setup Wizard, and full Manual/Glossary/Troubleshooting), upgraded `i18n.js` with dynamic `<title>` & attribute observers, added 100% static HTML EN/ZH coverage gate in `tests/test_i18n_and_oss.mjs`. |
| `894e48d` | Added remaining live multi-node dynamic UI translations (machine counts, quota/check-in badges, pairing hints, role labels) and removed one duplicate dictionary key. |
| `3bbb2cf` | Lean base install (`scripts/install.sh`, `scripts/install.ps1` opt-in `--with-tools` / `--with-self-check` / `--full` / `-WithTools` / `-WithSelfCheck` / `-Full`), per-tool `installBaseEnv({ ids })`, user plugin CRUD (`saveUserPlugin`, `removeUserPlugin`), loopback-only `POST /api/plugins/import` & `/api/plugins/remove`, click-to-install UI in `/guide` & Settings Center, and optional `optionalModules.signin` menu toggle. |
| `1fd7b25` | Merged & completed `feat/coordinated-review`: `model-policy.mjs` (`task → role → project → cli → native`), `task-options.mjs` (`[options:...]`), `conflict-guard.mjs` (`workPaths` + `planParallelWaits`), `ai-review.mjs` (`auto` / `manager` / `manual` / `batch`), `scheduler.mjs` (`quotaPolicy.preferExpiring` + `reservedClis`), `stats-timing.mjs` (`annotateTimings`, `deviceUsage`), `git-engine.mjs` (`preserveBrokenWorkspace` atomic recovery, `--force-with-lease` claim release), Settings/Project/New Task UI, and `tests/test_model_policy_and_scheduling.mjs`. |
| `de59a6e` | Built-in `KNOWN_CLI_MODELS` catalog & safe runtime fallback model (`task-executor.mjs`, zero modified files guard), full review policy suite (`auto`, `auto+batch`, `manager`, `manual`, `step`, `concentrated`, `batch` + 8 independent policy settings), `step` mode enforcing `waitsAccepted`, automatic batch completion reports (`batch-report.mjs`, `GET/POST /api/reports/batch`), and 7-section open-source Settings Center (`devices`, `models`, `roles`, `schedule`, `review`, `notify`, `security`) with EN label (`Default model`) & modal footer spacing fixes. |

---

## 2. File & API Change Matrix

### New Modules
- `worker/lib/model-policy.mjs` — `KNOWN_CLI_MODELS`, `getModelCatalog`, `normalizeModelId`, `normalizeModelProfile`, `supportsModelSelection`, `resolveModelPolicy`, `isModelFallbackError`, `pickFallbackModel`
- `worker/lib/task-options.mjs` — `normalizeTaskOptions`, `optionTag`, `parseOptions`
- `worker/lib/stats-timing.mjs` — `annotateTimings`, `deviceUsage`
- `worker/lib/batch-report.mjs` — `buildBatchReport`, `saveBatchReport`, `listBatchReports`
- `worker/ui/web/i18n-en.js` — Complete English dictionary (`exact` + anchored `patterns`)
- `worker/ui/web/i18n.js` — Zero-dependency bilingual engine (`WeakMap` lossless restore, `MutationObserver` on text/attrs/`<title>`, `?lang=en|zh` + `localStorage['af_lang']`)

### New Tests
- `tests/test_i18n_and_oss.mjs` — Translation correctness, user-content non-mutation, 100% static HTML EN/ZH coverage gate for `index.html` and `guide.html`, `/i18n-en.js` & `/i18n.js` load order, OSS files & `package.json` & CI matrix checks
- `tests/test_review_modes.mjs` — Review mode header parsing, `manual` / `manager` / `batch` workflows, MCP + Hub role validation
- `tests/test_model_policy_and_scheduling.mjs` — Model precedence & pre-launch fallback, `[options:...]` round-trip & corruption handling, `normalizeWorkPaths` & `planParallelWaits`, `quotaPolicy`, `stats-timing`, `config-store` persistence, configurable `maxRework`
- `tests/test_full_product_spec.mjs` — `KNOWN_CLI_MODELS` / `getModelCatalog` / runtime fallback helpers, all review modes incl. `step` & `concentrated`, `autoRework: false`, 8-field `reviewPolicy`, `schedulePolicy`, `reportPolicy`, `batch-report` JSON/Markdown & `/api/reports/batch`

### New / Updated HTTP & MCP Interfaces
- `GET /i18n-en.js`, `GET /i18n.js` — Served by `worker/ui/server.mjs`
- `POST /api/environment/install` — Accepts optional `{ ids: string[] }` to download only selected helper tools
- `POST /api/plugins/import` — **Loopback-only (`403` otherwise)**; imports pure-data plugin JSON from inline `json` or `https://` `url` (no non-HTTPS redirects, 64 KB cap, remains unagreed until explicit consent)
- `POST /api/plugins/remove` — **Loopback-only (`403` otherwise)**; removes user plugins in `my-plugins/` only (never touches shipped `plugins/`)
- `GET /api/reports/batch` & `POST /api/reports/batch` — List saved batch reports / generate & save a report on demand
- `POST /api/tasks/add` & MCP `fleet_task_add` — Accepts `reviewMode`, `model`, `modelCli`, `workPaths`
- `POST /api/config/relay` — Accepts `modelProfiles`, `quotaPolicy`, `reviewPolicy` (all 8 settings), `schedulePolicy`, `reportPolicy`, `optionalModules`
- `POST /api/config/project` — Accepts `modelDefaults` and project-level `reviewPolicy`
- `worker/mcp-server.mjs` — Reads `serverInfo.version` dynamically from `package.json` (`0.2.0`)

### Schema & Configuration (`schemas/worker.schema.json`)
- Root keys: `modelProfiles`, `quotaPolicy`, `reviewPolicy`, `schedulePolicy`, `reportPolicy`, `optionalModules`
- Project keys: `modelDefaults`, `reviewPolicy`
- Backward compatibility: all new keys are optional; existing `worker.json` files continue working unchanged. Old Settings Center tab aliases (`general → devices`, `network → notify`, `guard → schedule`, `auto → review`, `maint → security`) are preserved in `peers-view.js`.

---

## 3. Security & Correctness Invariants

1. **Zero external npm dependencies** — `package.json` contains no `dependencies` or `devDependencies`.
2. **Plugin import safety** — `/api/plugins/import` and `/api/plugins/remove` reject non-loopback requests with `403`. URL fetches require `https://`, use `redirect: 'manual'`, 15s timeout, and a 64 KB cap. All files pass pure-data `normalizePlugin` and stay disabled/unagreed until user ticks permissions and saves.
3. **Model selection & fallback safety** — `normalizeModelId` blocks commands, URLs, and path traversal. `resolveModelPolicy` never emits literal `--model default`. Runtime model fallback in `task-executor.mjs` runs **at most once** and **only when `touchedFiles.length === 0`** (prevents replaying partially executed work).
4. **Workspace & lease safety** — `preserveBrokenWorkspace` performs atomic same-filesystem rename (never traverses or deletes symlinks/junctions/uncommitted work). `releaseClaim` uses `--force-with-lease` when `expectedSha` is provided. `recheckWorkPaths` re-verifies remote claims before starting execution to prevent cross-machine race collisions.
5. **Static verification & leak protection** — `scripts/check.mjs` validates all JS/MJS syntax, JSON schemas/templates, 3 shell scripts (`install.sh`, `Soloyard.command`, `relay/install-relay.sh`), 78 frontend-to-backend API routes, and scans for tokens, private keys, personal domains/IPs, local home paths, personal hostnames, and private repo slugs.
6. **Platform ToS & honest sandbox boundaries** — Multi-account (`multiAccount`), auto-failover, and daily check-in stay **off by default**. `SECURITY.md` documents actual OS isolation levels honestly (`bwrap`, `container`, and `env-only`).

---

## 4. Verification Summary

- `npm run check` → `CHECK OK: 152 JS/MJS, 8 JSON, 3 shell scripts, 78 API routes, leak scan clean`
- `npm test` → **273 pass / 0 fail / 3 Windows-only skipped** (on Linux)
- `npm pack --dry-run` → `agent-fleet-0.2.0.tgz` (158 files / ~962.6 kB, clean tarball)
- Live browser checks on `http://127.0.0.1:4310/` (`de59a6e`):
  - **0 console errors** across `/`, `/guide`, `/guide#manual`, all 7 Settings Center tabs (`ZH` & `EN`), New Task Modal (6 modes), AI Plugins import drawer, and AI Scorecard (`整批汇报`).
  - EN `Default model` label verified (`8` translated, `0` untranslated); modal footer spacing verified (`overlapsCancel: false`).

---

## 5. Focused Audit Checklist for GPT

1. **`worker/review-executor.mjs` (`onFailure: 'fallback_ai'`)**: Verify account/home isolation when switching to `altAdapter` and confirm `review_fallback` behaves cleanly if `altAdapter` also fails or enters cooldown.
2. **`worker/sources/markdown-plan.mjs` & `worker/lib/ai-review.mjs` (`step` & `concentrated`)**: Verify `batch_wait` tasks are skipped cleanly by `pickReviewTask` without blocking unrelated tasks, and check whether `step` enforcement should also display a badge on dependent cards.
3. **`worker/ui/web/i18n.js` cross-page persistence**: Confirm why one browser navigation from `/` to `/guide` initially rendered `zh-CN` before reload (check `localStorage` timing vs cached navigation).
4. **`worker/lib/batch-report.mjs` & `worker/runner.mjs` trigger**: Confirm `_repoHadActive` transition logic does not emit duplicate reports or miss a batch when a repo starts with only `done` tasks or reloads mid-batch.
5. **Windows installer & self-upgrade**: Re-check `scripts/install.ps1` parameter parsing (`-WithTools` / `-WithSelfCheck` / `-Full`) when piped via `irm ... | iex` vs file execution, and confirm auto-restart behavior on Windows nodes after `POST /api/control/upgrade`.
6. **`worker/lib/config-store.mjs` & UI round-trip**: Verify saving Settings Center on a node with existing `worker.json` preserves unrelated keys (e.g. `disabledClis`, `hooks`, `containerSandbox`, `signin`) and does not unexpectedly strip `modelProfiles` or `reviewPolicy` when untouched.
