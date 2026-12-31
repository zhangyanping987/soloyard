# Contributing to Soloyard

Thank you for contributing! To keep the framework reliable, secure, and easy to run anywhere, please read [docs/DESIGN.md](docs/DESIGN.md) for the design rationale and follow these guidelines:

## Core Principles

1. **Zero external npm dependencies**: Use only Node.js built-in modules (`node:*`). Target `Node >= 18.15.0` locally (`Node 24` recommended for `bell-relay` native `node:sqlite`).
2. **Cross-platform parity**: Every change should work on Linux, macOS, and Windows 10/11 (use `node:path`, avoid shell-only assumptions).
3. **Backward compatibility**: Preserve existing `worker.json` fields and CLI flags; add new options as opt-in defaults.
4. **Honest security boundaries**: Never weaken `bwrap` allowlists, secret scrubbing, mandatory merge-gate claim checks, or loopback-only peer management guards. Keep personal tokens, domains, and IPs out of tracked files.

## Module Layout

- `bin/agent-fleet.mjs`: Unified CLI entry point (`up`, `doctor`, `gc`, `mcp`, `setup-agent`, `upgrade`, etc.).
- `worker/runner.mjs`: Core task orchestration loop, lease renewal, execution, and maintenance scheduling.
- `worker/lib/scheduler.mjs`: Pure, zero-I/O generic resource & task scheduler (capabilities, mutex slots, CLI `maxConcurrent`, cross-node ranking).
- `worker/lib/roles.mjs`: Role preset catalog, shared red lines, GM/Lead charters, and prompt builder.
- `worker/lib/config-store.mjs`: Pure configuration parsing, sanitization, and mutation helpers.
- `worker/lib/maintenance.mjs`: Runtime log pruning, `audit.log` rotation, and bare mirror `git gc`.
- `worker/lib/git-engine.mjs`: Async Git operations, spare-IP failover, and CAS lease helpers.
- `worker/lib/platform.mjs`: Cross-platform paths, `bwrap` allowlist sandbox, and auto-start specs.
- `worker/ui/server.mjs` + `worker/ui/peers-routes.mjs`: Zero-dep Control UI HTTP/SSE server and multi-node hub proxy.
- `worker/ui/web/`: Zero-build frontend (`index.html`, `style.css`, `app.js`, `gm.js`).
- `templates/`: Self-contained merge gate workflow, default `policy.json`, and opt-in `policy.strict.json` copied into target repos.
- `relay/`: Zero-trust `bell-relay` server (`node:sqlite` with pure-JS JSON-WAL fallback).

## Before Opening a PR

Run both commands locally and ensure all checks and tests pass with a clean `git status`:

```bash
npm run check
npm test
```

## 加一个 AI

优先写成插件：在 `plugins/` 里加一个 JSON 文件就行，不用写代码，格式见 [docs/PLUGINS.md](docs/PLUGINS.md)。`npm test` 会检查每个自带插件能不能读。`install.by` 要写清是不是官方的；第三方做的，风险写进 `install.warn`。
