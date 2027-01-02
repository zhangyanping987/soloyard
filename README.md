# Soloyard

**English** · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.15-339933.svg)](package.json)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-success.svg)](package.json)
[![CI](https://github.com/zhangyanping987/soloyard/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

**Turn the AI tools you already have (Codex, Copilot, Gemini, Doubao, WorkBuddy, ...) into a team.** Say what you want done; an AI splits it into tasks, the right roles do them, another AI checks the result, and only what they cannot decide comes to you. One computer is enough, several work together.

Made for one-person companies, side projects and independent makers, no coding needed, with every detail open to professionals.

### First time, four steps

1. **Install** with [one command](#30-second-quick-start). The setup wizard opens by itself.
2. **Sign in** to GitHub (a free account will do, your project lives there; or skip it and keep projects on your own computer) and to at least one AI tool you have.
3. **Pick a team** for a project, or create a new project right there. "One-person company" gives you a lead, a developer, content, art and research; roles, AIs and the project itself are set up for you.
4. **Say the goal**: click "New Task", write one sentence, let the AI split it, look it over, send it. From then on, watch "Needs you" at the top of the board.

> The AIs run on your own accounts and quota. More roles use it up faster; pick "One helper" to save.

> Soloyard was called Agent Fleet before. Folders (`~/.agent-fleet`, `.agent-fleet/`), settings and the background service keep that name.

---

## For professionals

A **zero-dependency, zero-trust multi-CLI autonomous agent orchestrator** with a built-in bilingual Control UI (`EN` / `中文`), declarative multi-machine scheduling, OS-level sandboxing, and Git-backed serial merge gates across Linux, macOS, and Windows 10/11.

![Soloyard Architecture](docs/diagrams/overview.en.png)

> Explore the **[three-diagram visual walkthrough](docs/diagrams/README.en.md)** (dispatch, claiming, and delivery) with an interactive offline simulator (`docs/diagrams/index.en.html`).

---

## Why Soloyard?

Running multiple AI coding CLIs across heterogeneous machines (desktops, laptops, GPU rigs, headless servers) breaks down quickly due to fragmented sessions, conflicting edits, runaway loops burning quotas, unclear security boundaries, and leftover workspace clutter. Soloyard addresses these with minimal moving parts:

- **Zero External npm Dependencies**: Pure Node.js ESM (`Node >= 18.15` for workers, `Node 24` recommended for relay using built-in `node:sqlite` WAL).
- **Zero-Trust Public Relay (`bell-relay`)**: Broadcasts only `{repo, sha, seq}` change signals — zero GitHub tokens, zero source code, zero inbound SSH. Peer snapshots use end-to-end **AES-256-GCM + gzip** envelopes, backed by a 5-minute fallback poll.
- **Heterogeneous Multi-Machine Scheduling**: Zero hardcoded hostnames. Nodes auto-detect capabilities (`os:*`, `gpu`, `ram:high`, `sandbox:bwrap`, `comfyui`, `unity`, `lfs`), enforce mutually exclusive slots (`heavy` / `gpu`), and claim tasks atomically via Git CAS leases (`refs/claims/*` + Fencing `epoch`).
- **Multi-CLI, ACP & Webhook Adapters**: Built-in adapters for `codex`, `gemini`, `copilot`, `opencode`, `aider`, `doubao`, and `agy` (with opt-out/blocklist support via `disabledClis`), auto-discovery for local CLIs, standard **JSON-RPC 2.0 ACP** client (`protocol: "acp"`), and **Grok Bot** HTTP webhook handoff.
- **Guardrails & Daily Run Budgets**: Built-in circuit breaker halts repeated identical errors, stalled runs, or mass deletions while preserving the workspace; configurable daily run/minute budgets prevent overnight quota burn.
- **Live Phase Progress & Evidence Bundles**: Track live task phases (`reading` → `editing` → `testing` → `finishing`) and diff stats in the UI; every completed run emits a standardized Evidence Bundle (changed files, test exit code, applicable checklist).
- **Stats-Backed CLI Scoring & Reusable Skills**: Automatically tracks CLI completion rates and quality metrics to inform scheduling, and ships pure-data reusable Skills.
- **Goals, Teams & Ready Projects**: `POST /api/goal` splits a goal into reviewed task drafts; team templates staff roles from the tools installed (`teamTemplates` keeps your own); one click adds the working branch, `plan.md` and the merge workflow.
- **Pick a Setup**: one computer (free), several on the same network (free, the main computer notifies them directly), several in different places (needs a small cloud server), or a main computer that is often off (cloud server plus GitHub Actions). Or mix your own.
- **GitHub Is Optional**: keep a new project on your own computer without any account, or move an existing one there and back with one button. Other computers fetch it over the local network or through an encrypted tunnel the cloud server cannot read. That computer must stay on; projects that came from GitHub are backed up there every hour. AI that runs in the cloud (Grok Bot) cannot read such projects. `soloyard clone <project>` gives you a working copy.
- **Merge Where You Like**: the main computer tests and merges finished work (free, the default for new projects), or GitHub Actions does, which works while your computers are off but uses up free minutes on private projects.
- **Models & Thinking Levels**: Models, versions and plans are read from each tool daily at no quota cost and picked per tool, role or task.
- **Review by Line**: See a task's diff in the console, comment on lines, send it back in one go. A project can name a `setupCommand` that runs before work starts.
- **Automatic Maintenance & Workspace GC**: Cleans expired run logs, rotates `audit.log`, maintains bare Git mirrors, and prunes orphan worktrees safely (skipping active, dirty, and advice worktrees).
- **Bilingual Control UI & Zero-Prerequisite Setup**: Open `http://127.0.0.1:4310` for the **4-step Setup Wizard**, **7-section Settings Center**, **Simple / Detailed** density toggle, one-click `EN` / `中文` switch, and double-click desktop launchers (`scripts/Soloyard.bat`, `scripts/Soloyard.command`).
- **Optional Codex Quota-Resume & Explainable Auto Routing (Experimental, Off by Default)**:
  - `quotaPolicy.resumeCodex` (default `false`): preserves staged/unstaged/untracked changes on confirmed Codex quota exhaustion, parks the remote Git lease as `quota_wait`, verifies fresh recovery for the same account/workspace/model, resumes the exact thread UUID, and fails closed to manual protection on timeout, identity mismatch, workspace change, or config change.
  - `autoRouting.enabled` (default `false`): deterministic zero-I/O candidate scoring (`worker/lib/auto-router.mjs`) that never overrides explicit `task → role → project → cli` / native locks or quota-resumed tasks; deduplicates verified cross-machine account snapshots conservatively (minimum remaining quota, never summed); isolates dedicated `role.cliHome` scopes; exposes read-only `GET /api/routing/preview` and `GET /api/routing/snapshots`.
- **External Agent Integration (MCP + Skill)**: Ships a zero-dependency stdio **MCP Server** and portable `SKILL.md` so any MCP-capable client can act as General Manager or Project Lead.

---

## 30-Second Quick Start

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash
```

### Windows PowerShell (no admin required)

```powershell
irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex
```

### Double-Click Launchers (from a cloned repo)

- **Windows**: `scripts/Soloyard.bat`
- **macOS**: `scripts/Soloyard.command`

Installers perform a **lean base install** (Node.js LTS `>= 18.15`, Git, auto-start, and external AI MCP/Skill setup) and open the Setup Wizard in your browser (`http://127.0.0.1:4310/guide`). Optional helper tools (`git-lfs`, `gh`, `ripgrep`), AI CLI plugins, and custom plugin JSONs (via paste or `https://` URL) can all be **clicked to install/enable** step-by-step in the Setup Wizard or Settings Center.

To opt in to everything during CLI install:

```bash
# Linux / macOS:
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- --full

# Windows PowerShell:
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1))) -Full
```

### Optional: Cloud Relay & Multi-Node Join

```bash
# On a public cloud host (zero-trust relay, 128 MB RAM cap):
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- relay

# On each additional worker machine:
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- join https://relay.example.com/bell <NODE_TOKEN> --pc worker-1
```

Step-by-step multi-machine pairing guide: [docs/MULTI_NODE_GUIDE.md](docs/MULTI_NODE_GUIDE.md).

---

## Progressive Adoption

| Tier | Time | Setup | What You Get |
|---|---|---|---|
| **L0 Solo** | ~3 min | Run installer → open `http://127.0.0.1:4310` | Auto-detected CLIs, a look at GitHub once a minute, Web Control UI |
| **L1 Same Network** | +2 min | Pick the setup in the wizard → paste one pairing code | Other computers start within seconds, free, no server |
| **L1 Anywhere** | +10 min | Deploy `bell-relay` → `join` → pair in UI | Second-level E2EE SSE push + fallback poll + unified Hub dashboard |
| **L2 Team-Safe** | +10 min | `soloyard setup-repo <dir>` + Webhook | Server-side Actions `merge-gate`, policy enforcement, protected `dev`/`main` |

---

## Honest Security & Isolation Boundaries

Soloyard documents its actual enforcement level honestly per platform:

| Platform / Mode | Isolation Level | Notes |
|---|---|---|
| **Linux + `bubblewrap`** | `bwrap` (OS-level filesystem sandbox) | Read-only rootfs; allowlisted `~/.config` & `~/.local/share`; hides `.ssh`, `.gnupg`, `.mozilla`, `.pki`, `.config/gh`, `keyrings`, `.agent-fleet`, `.github-token`. GPU devices passed only when task requires `gpu`/`comfyui`. |
| **Windows WSL2 + `bubblewrap`** | `bwrap` (OS-level filesystem sandbox) | Same filesystem isolation as native Linux (`os:wsl2` tag). |
| **Docker / Podman** | `container` (pluggable backend) | Configurable in **Settings → Security & Permissions** (`sandboxBackend: "container"`). |
| **Native Windows / macOS** | `env-only` | Restricts `cwd` and strips secrets via `sanitizeEnv`, **no OS filesystem sandbox**. Use WSL2, container backend, or a dedicated low-privilege OS user for sensitive repos. |

- **Server-side Merge Gate**: `templates/merge-task.yml` and `templates/merge-gate.mjs` enforce active Git lease ownership (`refs/claims/<task>`), matching `epoch`/`role`, allowed path policies, and optional fail-closed HMAC envelope verification (`ENVELOPE_HMAC_SECRET`).
- **Local Credentials & Privacy**: API keys stay local with `0600` permissions and are never returned to the frontend. `npm run check` includes a static leak scanner for tokens, private keys, and personal paths.

### Disclaimer: No Claude Code Integration & Provider Terms

- **All Claude Code integrations are intentionally removed**: Soloyard does **not** ship a Claude Code execution adapter or built-in plugin, does **not** read `~/.claude/.credentials.json` or probe `/api/oauth/usage`, and `soloyard setup-agent` does **not** read or write `~/.claude` or `~/.claude.json`.
- **Why**: Anthropic's consumer subscription terms (Pro / Max) prohibit using subscription OAuth credentials inside third-party automated orchestrators or unofficial usage polling, which carries a real risk of permanent account suspension.
- **Unconditional sandbox isolation**: On Linux / WSL2 with `bubblewrap`, `~/.claude`, `~/.claude.json`, `~/.config/claude`, and `~/.local/share/claude` are permanently masked so worker subprocesses cannot access host Claude credentials.
- **User responsibility & non-liability**: Optional **multi-account** (`multiAccount: false`), **auto-failover** (`autoFailover: false`), **Codex quota-resume** (`quotaPolicy.resumeCodex: false`), and **Auto smart routing** (`autoRouting.enabled: false`) features are **off by default**. Always comply with each AI provider's Terms of Service. Do not add custom plugins to automate consumer subscription accounts or bypass quotas/limits; Soloyard and its authors assume no liability for account restrictions, bans, or losses resulting from third-party service use.

See [SECURITY.md](SECURITY.md) for the full threat model and private vulnerability reporting process.

---

## Status & Known Limits

Soloyard is an early version. It runs daily on one person's fleet of four machines (Linux and Windows); expect rough edges elsewhere.

- **Experimental, off by default**: Codex quota-resume and Auto routing. Neither has been through a real paid quota exhaustion and recovery yet. Auto routing reads other machines' quota only over direct HTTP(S) connections, not through the relay.
- **macOS** passes the automated tests, but has not been tried on a real Mac by the maintainers.
- **Native Windows and macOS have no file isolation**: an AI there can reach files outside its project. See [SECURITY.md](SECURITY.md).
- **Task status words in `plan.md` are Chinese** (`待做` to do, `进行中` running, `已做` done, `阻塞` blocked, `放弃` dropped), because they are the stored format. The console and the command line show them in English.
- **Only the English and Chinese READMEs, the diagrams, `SECURITY.md` and this overview are translated**; the longer manuals in `docs/` are Chinese.

---

## External Agent Integration (MCP + Skill + CLI)

```bash
soloyard setup-agent            # Install SKILL.md & register MCP in detected AI clients
soloyard setup-agent --dry-run  # Preview paths without modifying files
soloyard setup-agent --print    # Print MCP JSON snippet only
```

All core commands support `--json` and `--dry-run`:

```bash
soloyard up                                     # Start Worker + Control UI (127.0.0.1:4310)
soloyard doctor [--smoke] [--json]              # L1/L2 environment diagnostics & L3 CLI smoke test
soloyard tasks list|add|review|intervene|logs   # Full task lifecycle from CLI
soloyard mcp [--url URL]                        # Start zero-dependency stdio MCP Server
soloyard gc [--days 14] [--keep 200] [--dry-run]# Clean logs, rotate audit.log, prune orphan worktrees
soloyard setup-relay [--url URL]                # Generate relay secrets, systemd/Nginx templates
soloyard setup-repo <dir> [--branch <name>]     # Install GitHub Actions merge gate & policy templates (merges into dev, or the branch you name)
soloyard upgrade [--dry-run]                    # Safe worktree-verified self-upgrade
```

---

## Development & Verification

```bash
npm run check       # Syntax check (JS/MJS/shell), JSON validation, API route coverage, leak scan
npm test            # Full unit & integration test suite (node:test)
npm pack --dry-run  # Inspect published package contents
```

CI runs `npm run check` and `npm test` on `ubuntu-latest` (Node 20, 22, 24), `windows-latest` (Node 22), and `macos-latest` (Node 22).

---

## Documentation Index

- **[README.zh-CN.md](README.zh-CN.md)** — Full Chinese documentation (完整中文说明)
- **[docs/diagrams/README.en.md](docs/diagrams/README.en.md)** — Visual walkthrough & interactive simulator
- **[docs/DESIGN.md](docs/DESIGN.md)** — Design principles, role hierarchy & scheduling tradeoffs
- **[docs/MULTI_NODE_GUIDE.md](docs/MULTI_NODE_GUIDE.md)** — Multi-machine deployment & pairing guide
- **[docs/USER_AND_TEST_MANUAL.md](docs/USER_AND_TEST_MANUAL.md)** — Full user & L0–L5 test acceptance manual
- **[docs/PLUGINS.md](docs/PLUGINS.md)** — Declarative JSON plugin guide
- **[SECURITY.md](SECURITY.md)** — Security model & vulnerability reporting
- **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[CHANGELOG.md](CHANGELOG.md)**
- **[AGENTS.md](AGENTS.md)** · **[llms.txt](llms.txt)** — Repository guide & index for AI agents

---

## Acknowledgments & Third-Party Notices

Soloyard is written from scratch with **zero external npm dependencies**, and builds on or interoperates with the following open standards, community conventions, and open-source tools:

- **Open Standards & Conventions**: [Model Context Protocol (MCP)](https://modelcontextprotocol.io/), [Agent Client Protocol (ACP)](https://agentclientprotocol.com/), [`AGENTS.md`](https://agents.md/), [`llms.txt`](https://llmstxt.org/), and [Contributor Covenant v2.1](https://www.contributor-covenant.org/) (adapted in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)). Its guardrails, allowlist sandboxing, declarative adapters, and reusable skills also draw inspiration from common practices across the open-source AI coding agent ecosystem.
- **Open-Source Foundation Tools** *(not bundled or redistributed in this repository; installed locally or fetched on demand from their official releases)*: [Node.js](https://nodejs.org/), [Git](https://git-scm.com/), [Git LFS](https://git-lfs.com/), [GitHub CLI (`gh`)](https://cli.github.com/), [ripgrep](https://github.com/BurntSushi/ripgrep), [bubblewrap](https://github.com/containers/bubblewrap), and optional deployment/container tools ([Nginx](https://nginx.org/), Docker / Podman).
- **Third-Party AI Tools & Trademarks**: Soloyard does not bundle or redistribute any third-party AI CLI or service (such as Codex, GitHub Copilot, Gemini CLI, OpenCode, Aider, Doubao CLI, WorkBuddy, Grok Build, or community plugins). All third-party names, products, and trademarks belong to their respective owners and remain governed by their own licenses and terms of service; Soloyard is not affiliated with or endorsed by them.

License: [MIT](LICENSE)
