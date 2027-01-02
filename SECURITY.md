# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.2.x` / `main` | Yes |
| `0.1.x` | Upgrade to `0.2.x` |

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub issues.**

Use **GitHub Private Security Advisories** (Repository → **Security** → **Report a vulnerability**) and include:
- Affected component and commit SHA / version
- Reproduction steps or proof of concept (with secrets and personal identifiers redacted)
- Impact assessment (e.g., remote auth bypass, sandbox escape, secret exposure)

We aim to acknowledge reports within **72 hours** and share a remediation plan or patch timeline shortly after triage.

## Security Model & Honest Boundaries

1. **Zero-Trust Public Relay (`bell-relay`)**
   - The relay verifies GitHub Webhook HMAC signatures and broadcasts minimal `{repo, sha, seq}` notifications.
   - It stores **no source code, no GitHub tokens, and no inbound SSH credentials**.
   - Cross-node snapshots and control requests use **AES-256-GCM end-to-end encryption** (with gzip compression and decompression size guards).
2. **Process-Level Isolation**
   - **Linux / WSL2 + `bubblewrap`**: read-only rootfs, allowlisted `~/.config` and `~/.local/share`, masking `.ssh`, `.gnupg`, `.mozilla`, `.pki`, `.config/gh`, `keyrings`, `.agent-fleet`, and `.github-token`.
   - **Container backend (`container`)**: optional Docker/Podman isolation configured via Settings → Safety & Budgets.
   - **Native Windows / macOS (`env-only`)**: working-directory scoping and secret-stripping `sanitizeEnv` only — **no OS filesystem sandbox**. Use WSL2, container mode, or a dedicated low-privilege OS user for untrusted or sensitive repositories.
3. **Server-Side Merge Gate**
   - `templates/merge-task.yml` and `templates/merge-gate.mjs` enforce active Git CAS leases (`refs/claims/<task>`), matching `epoch`/`role`, and path policies.
   - GitHub runs the workflow files of the commit that was pushed, so the gate cannot stop a branch that changed them. Each computer therefore puts `.github/workflows` and `.github/actions` back before it pushes and marks the task blocked; the change stays on that computer as `workflow-edits.patch`. Anyone who can push to the repository by hand is outside this protection.
   - The gate does not judge the content of allowed files: emptied tests or a changed `package.json` are for the reviewer.
   - Configure `ENVELOPE_HMAC_SECRET` on both Worker and GitHub Actions for fail-closed signature verification.
4. **Local Secrets & Network Exposure**
   - Control UI binds to `127.0.0.1:4310` by default. Non-loopback requests require a Bearer `accessToken`.
   - A connection from this computer is not trusted by itself: API calls coming from other web pages (`Origin` / `Sec-Fetch-Site`) are refused, and requests with a non-local `Host` (DNS rebinding) or proxy headers (`X-Forwarded-For` …) need the `accessToken` too. When you put a reverse proxy in front, pass the original `Host` or `X-Forwarded-For` along (`proxy_set_header Host $host;`), otherwise its visitors look like you.
   - Never expose the write-capable Control UI directly to the public internet without a VPN (Tailscale/WireGuard) or HTTPS reverse proxy.
   - Local API keys (`.cli-env.json`) and the GitHub token (`.github-token`) are stored with `0600` permissions and never returned to the frontend.
5. **Third-Party Terms of Service & No-Claude Disclaimer**
   - Soloyard **intentionally excludes all Claude Code integration**: no execution adapter, no built-in plugin, no `~/.claude/.credentials.json` reads or `/api/oauth/usage` quota polling, and `soloyard setup-agent` never reads or modifies `~/.claude*`. On Linux/WSL2 with `bubblewrap`, `~/.claude`, `~/.claude.json`, `~/.config/claude`, and `~/.local/share/claude` are unconditionally masked.
   - Optional **multi-account** (`multiAccount: false`), **auto-failover** (`autoFailover: false`), **Codex quota-resume** (`quotaPolicy.resumeCodex: false`), and **Auto smart routing** (`autoRouting.enabled: false`) are disabled by default.
   - Users are solely responsible for complying with each AI provider's Terms of Service. Do not add custom plugins to automate consumer subscription accounts or circumvent quotas/rate limits; Soloyard and its authors assume no liability for account suspensions or losses.

## 安全说明（摘要）

请勿在公开 Issue 中提交安全漏洞，请通过 GitHub **Security → Report a vulnerability** 私密上报。公网中继仅转发最小变更通知与 AES-256-GCM 端到端加密密文；Linux/WSL2 推荐启用 `bubblewrap`，原生 Windows/macOS 为 `env-only`（建议配合 WSL2、容器或专用低权限账号）；本地凭据以 `0600` 权限保存且不回传前端。

为降低封号风险，本项目已**彻底移除全部 Claude Code 集成、额度探测与 `setup-agent` 自动写入**，且 Linux/WSL2 `bwrap` 永久遮蔽 `~/.claude*`。多账号与自动切号默认关闭；请遵守各平台服务条款，切勿通过自定义插件违规自动化消费级订阅账号，由此导致的封号或损失由使用者自行承担。
